import { describe, expect, it } from 'vitest';
import { collectDroppedFiles } from './dropFiles';

function makeFileEntry(file: File): FileSystemFileEntry {
  return {
    isFile: true,
    isDirectory: false,
    name: file.name,
    fullPath: `/${file.name}`,
    file: (success: FileCallback) => {
      // Simulate async OS read on the next tick (after drop event finishes)
      queueMicrotask(() => success(file));
    },
  } as unknown as FileSystemFileEntry;
}

function makeDirEntry(name: string, batches: FileSystemEntry[][]): FileSystemDirectoryEntry {
  return {
    isFile: false,
    isDirectory: true,
    name,
    fullPath: `/${name}`,
    createReader: () => {
      let idx = 0;
      return {
        readEntries: (success: FileSystemEntriesCallback) => {
          const next = idx < batches.length ? batches[idx++] : [];
          queueMicrotask(() => success(next));
        },
      } as unknown as FileSystemDirectoryReader;
    },
  } as unknown as FileSystemDirectoryEntry;
}

/**
 * Simulates Chromium's DataTransfer lifecycle where items/files and webkitGetAsEntry()
 * expire and return empty/null right after the synchronous drop handler yields on `await`.
 */
function makeExpiringDataTransfer(
  itemsSpec: Array<{ kind: string; entry?: FileSystemEntry | null; file?: File | null }>,
  fallbackFilesList: File[]
): DataTransfer {
  let expired = false;
  queueMicrotask(() => {
    expired = true;
  });

  const liveItems = itemsSpec.map((spec) => ({
    kind: spec.kind,
    webkitGetAsEntry: () => (expired ? null : (spec.entry ?? null)),
    getAsFile: () => (expired ? null : (spec.file ?? null)),
  }));

  return {
    get items() {
      return (expired ? [] : liveItems) as unknown as DataTransferItemList;
    },
    get files() {
      return (expired ? [] : fallbackFilesList) as unknown as FileList;
    },
  } as unknown as DataTransfer;
}

describe('collectDroppedFiles', () => {
  it('collects all dropped files even when DataTransfer expires after the first await', async () => {
    const f1 = new File(['a'], 'img1.png', { type: 'image/png' });
    const f2 = new File(['b'], 'img2.jpg', { type: 'image/jpeg' });
    const f3 = new File(['c'], 'doc.pdf', { type: 'application/pdf' });

    const dt = makeExpiringDataTransfer(
      [
        { kind: 'file', entry: makeFileEntry(f1), file: f1 },
        { kind: 'file', entry: makeFileEntry(f2), file: f2 },
        { kind: 'file', entry: makeFileEntry(f3), file: f3 },
      ],
      [f1, f2, f3]
    );

    const collected = await collectDroppedFiles(dt);
    expect(collected.map((f) => f.name)).toEqual(['img1.png', 'img2.jpg', 'doc.pdf']);
  });

  it('collects multiple folders with nested subfolders, batched readEntries, and loose files', async () => {
    const a1 = new File(['a1'], 'scan1.png', { type: 'image/png' });
    const a2 = new File(['a2'], 'scan2.jpg', { type: 'image/jpeg' });
    const nested = new File(['n'], 'nested.pdf', { type: 'application/pdf' });
    const b1 = new File(['b1'], 'photo.webp', { type: 'image/webp' });
    const loose = new File(['l'], 'loose.pdf', { type: 'application/pdf' });

    const subFolder = makeDirEntry('sub', [[makeFileEntry(nested)], []]);
    const folderA = makeDirEntry('folderA', [
      [makeFileEntry(a1)],
      [makeFileEntry(a2), subFolder],
      [],
    ]);
    const folderB = makeDirEntry('folderB', [[makeFileEntry(b1)]]);

    const dt = makeExpiringDataTransfer(
      [
        { kind: 'file', entry: folderA },
        { kind: 'file', entry: folderB },
        { kind: 'file', entry: makeFileEntry(loose), file: loose },
      ],
      [loose]
    );

    const collected = await collectDroppedFiles(dt);
    expect(collected.map((f) => f.name)).toEqual([
      'scan1.png',
      'scan2.jpg',
      'nested.pdf',
      'photo.webp',
      'loose.pdf',
    ]);
  });

  it('falls back to synchronously snapshotted dataTransfer.files when webkitGetAsEntry is unavailable', async () => {
    const f1 = new File(['1'], 'first.png', { type: 'image/png' });
    const f2 = new File(['2'], 'second.pdf', { type: 'application/pdf' });

    let expired = false;
    queueMicrotask(() => {
      expired = true;
    });

    const dt = {
      get items() {
        return (expired ? [] : [{ kind: 'file' }, { kind: 'file' }]) as unknown as DataTransferItemList;
      },
      get files() {
        return (expired ? [] : [f1, f2]) as unknown as FileList;
      },
    } as unknown as DataTransfer;

    const collected = await collectDroppedFiles(dt);
    expect(collected.map((f) => f.name)).toEqual(['first.png', 'second.pdf']);
  });

  it('ignores non-file DataTransfer items (e.g. kind="string")', async () => {
    const f1 = new File(['1'], 'only.png', { type: 'image/png' });

    const dt = makeExpiringDataTransfer(
      [
        { kind: 'string' },
        { kind: 'file', entry: makeFileEntry(f1), file: f1 },
      ],
      [f1]
    );

    const collected = await collectDroppedFiles(dt);
    expect(collected.map((f) => f.name)).toEqual(['only.png']);
  });
});
