/**
 * Collects all files from a browser drop DataTransfer, including recursive folder contents.
 *
 * All DataTransfer items, entries, and file handles MUST be snapshotted synchronously before
 * any `await`: Chromium/Edge/Firefox clear `DataTransfer.items` and `DataTransfer.files`
 * as soon as the synchronous `drop` event handler yields.
 */
export async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const fallbackFiles = Array.from(dataTransfer.files || []);
  const rawItems = Array.from(dataTransfer.items || []);

  const entries: FileSystemEntry[] = [];
  const directFiles: File[] = [];

  for (const item of rawItems) {
    if (item.kind && item.kind !== 'file') continue;

    if (typeof item.webkitGetAsEntry === 'function') {
      const entry = item.webkitGetAsEntry();
      if (entry) {
        entries.push(entry);
        continue;
      }
    }

    if (typeof item.getAsFile === 'function') {
      const file = item.getAsFile();
      if (file) directFiles.push(file);
    }
  }

  const files: File[] = [];

  const readEntry = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      try {
        const file = await new Promise<File>((resolve, reject) => {
          (entry as FileSystemFileEntry).file(resolve, reject);
        });
        files.push(file);
      } catch {
        // Skip unreadable entry without aborting the rest of the drop batch.
      }
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const readAll = async (): Promise<FileSystemEntry[]> => {
        const all: FileSystemEntry[] = [];
        while (true) {
          const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
            reader.readEntries(resolve, reject);
          });
          if (batch.length === 0) break;
          all.push(...batch);
        }
        return all;
      };
      try {
        const children = await readAll();
        for (const child of children) {
          await readEntry(child);
        }
      } catch {
        // Skip unreadable directory without aborting the rest of the drop batch.
      }
    }
  };

  for (const entry of entries) {
    await readEntry(entry);
  }

  files.push(...directFiles);
  return files.length > 0 ? files : fallbackFiles;
}
