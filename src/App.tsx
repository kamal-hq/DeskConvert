import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppSettings,
  BgRemovalMode,
  CropRect,
  ExportArtifact,
  HistoryEntry,
  ImageOutputFormat,
  OcrOutputMode,
  PageRange,
  SplitOutputMode,
  StoryboardItem,
  ToastMessage,
  ToolMode,
} from './types';
import {
  analyzeCompressionTarget,
  formatBytes,
  getFileStem,
  normalizeCropRect,
} from './engines/adapter';
import {
  BG_COLOR_PRESETS,
  exportWebRemoveBg,
  previewWebRemoveBg,
  renderLiveWebBgPreview,
} from './engines/bgEngine';
import { getDesktopApi } from './engines/desktopEngine';
import {
  buildWorkingPdfBytes,
  clearWebSources,
  compressWebTarget,
  exportWebBatchImages,
  exportWebPdfToImages,
  exportWebSeparatePdfs,
  exportWebSplitPdf,
  getWebSource,
  ingestWebFiles,
  removeWebSource,
  renderCroppedDataUrlFromImage,
  renderUncroppedItemToCanvas,
  renderWebFullResPreview,
  runWebOcr,
  triggerBrowserDownload,
} from './engines/webEngine';
import { BrandMark, Icon, type IconName } from './components/Icons';
import { collectDroppedFiles } from './utils/dropFiles';
import { CropModal } from './components/CropModal';
import { LegalModal, type LegalTab } from './components/LegalModal';
import { DownloadDesktopModal, PreviewModal, SettingsModal } from './components/Modals';
import { ToastStack } from './components/Toast';

const SETTINGS_STORAGE_KEY = 'deskconvert_v2_settings';
const HISTORY_STORAGE_KEY = 'deskconvert_v2_history';

const DEFAULT_SETTINGS: AppSettings = {
  defaultOutputDirectory: '',
  quickSaveEnabled: false,
  watermarkEnabled: true,
  metadataAction: 'keep',
  dpi: 'print',
  customDpi: 300,
  theme: 'dark',
};

const ALL_IMAGE_FORMATS: ImageOutputFormat[] = ['JPG', 'PNG', 'WEBP', 'BMP', 'TIFF'];

const SIZE_PRESETS_KB = [20, 50, 100, 250] as const;

const TOOL_ITEMS: Array<{ id: ToolMode; label: string; icon: IconName; badge?: string }> = [
  { id: 'pdf_to_image', label: 'To image', icon: 'image' },
  { id: 'image_to_pdf', label: 'To PDF', icon: 'file' },
  { id: 'merge', label: 'Merge', icon: 'layers' },
  { id: 'split', label: 'Split', icon: 'scissors' },
  { id: 'batch_convert', label: 'Batch', icon: 'grid' },
  { id: 'ocr', label: 'OCR', icon: 'wand', badge: 'LOCAL' },
  { id: 'remove_bg', label: 'Remove BG', icon: 'cutout', badge: 'LOCAL' },
];

const QUICK_TOOL_CARDS: Array<{
  mode: ToolMode;
  title: string;
  desc: string;
  icon: IconName;
}> = [
  { mode: 'pdf_to_image', title: 'PDF / Files → Images', desc: 'Export unlimited pages as JPG, PNG, WebP, BMP, or TIFF', icon: 'image' },
  { mode: 'image_to_pdf', title: 'Files → PDF', desc: 'Convert any number of images or PDFs into combined or separate PDFs', icon: 'file' },
  { mode: 'merge', title: 'Merge & Reorder', desc: 'Combine unlimited mixed PDFs and images in visual card order', icon: 'layers' },
  { mode: 'split', title: 'Split & Extract', desc: 'Extract multi-page ranges, selected cards, or fixed N-page chunks', icon: 'scissors' },
  { mode: 'batch_convert', title: 'Universal Batch', desc: 'Bulk-convert entire folders of PDFs & images in one pass', icon: 'grid' },
  { mode: 'ocr', title: 'OCR Studio', desc: 'Turn scanned PDFs & images into searchable PDFs or plain text', icon: 'wand' },
  { mode: 'remove_bg', title: 'Remove BG · Fill & ID Size', desc: 'Cut out backgrounds locally, fill passport blue/white/custom colors, and cap under 20 KB in one pass', icon: 'cutout' },
];

function loadWebSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return DEFAULT_SETTINGS;
    }
    const dpi = parsed.dpi === 'screen' || parsed.dpi === 'custom' ? parsed.dpi : 'print';
    const customDpiNum = Number(parsed.customDpi);
    return {
      defaultOutputDirectory: typeof parsed.defaultOutputDirectory === 'string' ? parsed.defaultOutputDirectory : '',
      quickSaveEnabled: typeof parsed.quickSaveEnabled === 'boolean' ? parsed.quickSaveEnabled : DEFAULT_SETTINGS.quickSaveEnabled,
      watermarkEnabled: typeof parsed.watermarkEnabled === 'boolean' ? parsed.watermarkEnabled : DEFAULT_SETTINGS.watermarkEnabled,
      metadataAction: parsed.metadataAction === 'strip' ? 'strip' : 'keep',
      dpi,
      customDpi: Number.isFinite(customDpiNum) ? Math.max(72, Math.min(1200, Math.round(customDpiNum))) : DEFAULT_SETTINGS.customDpi,
      theme: parsed.theme === 'light' ? 'light' : 'dark',
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function loadWebHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && typeof entry.name === 'string')
      .slice(0, 100)
      .map((entry, idx) => ({
        id: typeof entry.id === 'string' ? entry.id : `h_${idx}`,
        name: String(entry.name).slice(0, 260),
        path: typeof entry.path === 'string' ? entry.path.slice(0, 1024) : undefined,
        kind: entry.kind === 'pdf' ? 'pdf' : 'image',
        pageCount: Number.isFinite(Number(entry.pageCount)) ? Math.max(1, Math.floor(Number(entry.pageCount))) : 1,
        sizeBytes: Number.isFinite(Number(entry.sizeBytes)) ? Math.max(0, Math.floor(Number(entry.sizeBytes))) : 0,
        timestamp: Number.isFinite(Number(entry.timestamp)) ? Number(entry.timestamp) : Date.now(),
        exists: typeof entry.exists === 'boolean' ? entry.exists : true,
      }));
  } catch {
    return [];
  }
}

function readLegalTabFromLocation(): LegalTab | null {
  if (typeof window === 'undefined') return null;
  const path = window.location.pathname.replace(/\/+$/, '').toLowerCase();
  const hash = window.location.hash.replace(/^#\/?/, '').toLowerCase();
  for (const candidate of [path.slice(1), hash]) {
    if (candidate === 'privacy' || candidate === 'terms' || candidate === 'licenses') {
      return candidate;
    }
  }
  return null;
}

export default function App() {
  const [desktopApi, setDesktopApi] = useState(() => getDesktopApi());
  const isDesktop = desktopApi !== null;

  const [settings, setSettings] = useState<AppSettings>(loadWebSettings);
  const [history, setHistory] = useState<HistoryEntry[]>(loadWebHistory);
  const [historySearch, setHistorySearch] = useState('');
  const [historyOpen, setHistoryOpen] = useState(true);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);

  const [items, setItems] = useState<StoryboardItem[]>([]);
  const [undoItem, setUndoItem] = useState<{ index: number; item: StoryboardItem } | null>(null);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [dragOverCanvas, setDragOverCanvas] = useState(false);
  const [draggedCardId, setDraggedCardId] = useState<string | null>(null);
  const [dropTargetCardId, setDropTargetCardId] = useState<string | null>(null);

  const [toolMode, setToolMode] = useState<ToolMode>('pdf_to_image');
  const [imageFormat, setImageFormat] = useState<ImageOutputFormat>('JPG');
  const [dpiOption, setDpiOption] = useState<string>('300');
  const [pdfExportMode, setPdfExportMode] = useState<'combined' | 'separate'>('combined');
  const [splitMode, setSplitMode] = useState<SplitOutputMode>('single');
  const [splitRanges, setSplitRanges] = useState<PageRange[]>([{ id: 'r1', from: 1, to: 1 }]);
  const [ocrMode, setOcrMode] = useState<OcrOutputMode>('searchable_pdf');
  const [bgRemovalMode, setBgRemovalMode] = useState<BgRemovalMode>('ai');
  const [bgColor, setBgColor] = useState<string>('#1E62B5');
  const [bgTolerance, setBgTolerance] = useState<number>(32);
  const [showOriginalPreview, setShowOriginalPreview] = useState(false);
  const [liveBgPreview, setLiveBgPreview] = useState<{
    key: string;
    url: string;
    outWidth?: number;
    outHeight?: number;
    estimatedBytes?: number;
    formatLabel?: string;
    error?: string;
  } | null>(null);
  const [liveBgLoading, setLiveBgLoading] = useState(false);
  const [cropState, setCropState] = useState<{
    index: number;
    itemId: string;
    title: string;
    imageUrl: string;
    initialCrop?: CropRect;
  } | null>(null);
  const requestedToolRef = useRef<ToolMode | null>(null);

  const [compressionEnabled, setCompressionEnabled] = useState(false);
  const [targetSizeValue, setTargetSizeValue] = useState('500');
  const [targetSizeUnit, setTargetSizeUnit] = useState<'KB' | 'MB'>('KB');

  const [processing, setProcessing] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressLabel, setProgressLabel] = useState('');

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [legalTab, setLegalTab] = useState<LegalTab | null>(readLegalTabFromLocation);
  const [mobileInspector, setMobileInspector] = useState(false);
  const [previewState, setPreviewState] = useState<{
    index: number;
    title: string;
    imageUrl: string;
  } | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const pushToast = useCallback(
    (kind: ToastMessage['kind'], title: string, detail?: string, extra?: Partial<ToastMessage>) => {
      const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-3), { id, kind, title, detail, ...extra }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 6500);
    },
    []
  );

  useEffect(() => {
    const syncDesktop = async () => {
      const api = getDesktopApi();
      if (!api) return;
      setDesktopApi(api);
      try {
        const [loadedSettings, loadedHistory] = await Promise.all([
          api.get_settings(),
          api.get_history(),
        ]);
        setSettings(loadedSettings);
        setHistory(loadedHistory);
        setDpiOption(
          loadedSettings.dpi === 'screen'
            ? '72'
            : loadedSettings.dpi === 'custom'
              ? String(loadedSettings.customDpi)
              : '300'
        );
      } catch {
        // ignore bridge init error
      }
    };

    if (getDesktopApi()) {
      void syncDesktop();
    } else {
      window.addEventListener('pywebviewready', syncDesktop);
      return () => window.removeEventListener('pywebviewready', syncDesktop);
    }
  }, []);

  const openLegalModal = useCallback(
    (tab: LegalTab) => {
      setLegalTab(tab);
      if (typeof window === 'undefined') return;
      try {
        if (isDesktop) {
          window.location.hash = tab;
        } else if (window.location.pathname !== `/${tab}`) {
          window.history.pushState(null, '', `/${tab}`);
        }
      } catch {
        // ignore history errors
      }
    },
    [isDesktop]
  );

  const closeLegalModal = useCallback(() => {
    setLegalTab(null);
    if (typeof window === 'undefined') return;
    try {
      if (isDesktop) {
        if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
      } else if (['/privacy', '/terms', '/licenses'].includes(window.location.pathname.toLowerCase())) {
        window.history.pushState(null, '', '/');
      }
    } catch {
      // ignore
    }
  }, [isDesktop]);

  useEffect(() => {
    const syncLegalFromUrl = () => setLegalTab(readLegalTabFromLocation());
    window.addEventListener('popstate', syncLegalFromUrl);
    window.addEventListener('hashchange', syncLegalFromUrl);
    return () => {
      window.removeEventListener('popstate', syncLegalFromUrl);
      window.removeEventListener('hashchange', syncLegalFromUrl);
    };
  }, []);

  const handleClearAllLocalData = useCallback(async () => {
    if (desktopApi) {
      try {
        await desktopApi.clear_history();
        const reset = await desktopApi.save_settings(DEFAULT_SETTINGS);
        setSettings(reset);
      } catch {
        setSettings(DEFAULT_SETTINGS);
      }
    } else {
      try {
        localStorage.removeItem(HISTORY_STORAGE_KEY);
        localStorage.removeItem(SETTINGS_STORAGE_KEY);
      } catch {
        // ignore
      }
      setSettings(DEFAULT_SETTINGS);
    }
    setHistory([]);
    pushToast('success', 'Local data cleared', 'Recent history and saved preferences have been reset on this device.');
  }, [desktopApi, pushToast]);

  const persistSettings = useCallback(
    async (next: AppSettings) => {
      setSettings(next);
      if (desktopApi) {
        try {
          const updated = await desktopApi.save_settings(next);
          setSettings(updated);
        } catch {
          // fallback
        }
      } else {
        try {
          localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
      }
    },
    [desktopApi]
  );

  const recordHistoryBatch = useCallback(
    (newEntries: Array<{ fileName: string; kind: 'pdf' | 'image'; pageCount: number; sizeBytes: number; path?: string }>) => {
      if (desktopApi) {
        void desktopApi.get_history().then(setHistory).catch(() => {});
        return;
      }
      setHistory((prev) => {
        const incomingNames = new Set(newEntries.map((e) => e.fileName));
        const filtered = prev.filter((h) => !incomingNames.has(h.name));
        const mapped: HistoryEntry[] = newEntries.map((e, idx) => ({
          id: `${Date.now()}_${idx}_${e.fileName}`,
          name: e.fileName,
          path: e.path,
          kind: e.kind,
          pageCount: e.pageCount,
          sizeBytes: e.sizeBytes,
          timestamp: Date.now(),
          exists: true,
        }));
        const next = [...mapped, ...filtered].slice(0, 100);
        try {
          localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [desktopApi]
  );

  const stagedFilesSummary = useMemo(() => {
    const map = new Map<
      string,
      { sourceId: string; fileName: string; kind: 'pdf' | 'image'; cardCount: number; sizeBytes: number }
    >();
    for (const item of items) {
      const existing = map.get(item.sourceId);
      if (existing) {
        existing.cardCount += 1;
      } else {
        map.set(item.sourceId, {
          sourceId: item.sourceId,
          fileName: item.fileName,
          kind: item.kind,
          cardCount: 1,
          sizeBytes: item.sizeBytes,
        });
      }
    }
    return Array.from(map.values());
  }, [items]);

  const totalUniqueFiles = stagedFilesSummary.length;
  const hasPdf = useMemo(() => items.some((i) => i.kind === 'pdf'), [items]);
  const selectedItems = useMemo(() => items.filter((i) => i.selected), [items]);
  const activeTargets = selectedItems.length > 0 ? selectedItems : items;

  const totalEstimatedInputBytes = useMemo(
    () => stagedFilesSummary.reduce((acc, f) => acc + f.sizeBytes, 0),
    [stagedFilesSummary]
  );

  const targetCompressionBytes = useMemo(() => {
    const num = Number.parseFloat(targetSizeValue.replace(',', '.'));
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.round(num * (targetSizeUnit === 'MB' ? 1024 * 1024 : 1024));
  }, [targetSizeUnit, targetSizeValue]);

  const compressionEstimate = useMemo(() => {
    if (!compressionEnabled || items.length === 0) return null;
    const baseBytes = totalEstimatedInputBytes || items[0]?.sizeBytes || 0;
    return analyzeCompressionTarget(baseBytes, targetCompressionBytes);
  }, [compressionEnabled, items, targetCompressionBytes, totalEstimatedInputBytes]);

  useEffect(() => {
    if (items.length > 0) {
      setSplitRanges([{ id: 'r1', from: 1, to: items.length }]);
      const baseBytes = totalEstimatedInputBytes || items[0].sizeBytes;
      if (baseBytes > 0) {
        const defaultTarget = Math.max(1024, Math.round(baseBytes * 0.65));
        if (defaultTarget >= 1024 * 1024) {
          setTargetSizeUnit('MB');
          setTargetSizeValue((defaultTarget / (1024 * 1024)).toFixed(2));
        } else {
          setTargetSizeUnit('KB');
          setTargetSizeValue(String(Math.round(defaultTarget / 1024)));
        }
      }
    }
  }, [items.length, totalEstimatedInputBytes]);

  const applySmartToolSelection = useCallback((loaded: StoryboardItem[]) => {
    const anyPdf = loaded.some((i) => i.kind === 'pdf');
    const uniqueSources = new Set(loaded.map((i) => i.sourceId)).size;
    if (uniqueSources > 1) {
      setToolMode('merge');
    } else if (anyPdf) {
      setToolMode('pdf_to_image');
    } else {
      setToolMode('image_to_pdf');
    }
  }, []);

  const ingestDesktopPaths = useCallback(
    async (paths: string[]) => {
      if (!desktopApi || paths.length === 0) return;
      try {
        setProcessing(true);
        setProgressPct(25);
        setProgressLabel('Staging files locally…');
        const res = await desktopApi.stage_paths(paths);
        if (res.rejected.length > 0) {
          pushToast('error', 'Unsupported files skipped', res.rejected.join(', '));
        }
        if (res.encrypted.length > 0) {
          pushToast('error', 'Password-protected PDF skipped', res.encrypted.join(', '));
        }
        if (res.items.length > 0) {
          setItems((prev) => {
            const combined = [...prev, ...res.items];
            if (prev.length === 0) {
              if (requestedToolRef.current) {
                setToolMode(requestedToolRef.current);
                requestedToolRef.current = null;
              } else {
                applySmartToolSelection(combined);
              }
            }
            return combined;
          });
          const refreshedHistory = await desktopApi.get_history();
          setHistory(refreshedHistory);
        }
      } catch (err) {
        pushToast('error', 'Failed to load files', err instanceof Error ? err.message : String(err));
      } finally {
        setProcessing(false);
        setProgressPct(0);
        setProgressLabel('');
      }
    },
    [applySmartToolSelection, desktopApi, pushToast]
  );

  const handleBrowserFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      try {
        setProcessing(true);
        setProgressPct(20);
        setProgressLabel(`Loading ${files.length} file${files.length === 1 ? '' : 's'} locally…`);

        if (desktopApi) {
          const encoded = await Promise.all(
            files.map(async (f) => {
              const buf = new Uint8Array(await f.arrayBuffer());
              let binary = '';
              const chunk = 0x8000;
              for (let i = 0; i < buf.length; i += chunk) {
                binary += String.fromCharCode(...buf.subarray(i, i + chunk));
              }
              return { name: f.name, base64: btoa(binary) };
            })
          );
          const res = await desktopApi.stage_uploaded_files(encoded);
          if (res.rejected.length > 0) {
            pushToast('error', 'Unsupported files skipped', res.rejected.join(', '));
          }
          if (res.encrypted.length > 0) {
            pushToast('error', 'Password-protected PDF skipped', res.encrypted.join(', '));
          }
          if (res.items.length > 0) {
            setItems((prev) => {
              const combined = [...prev, ...res.items];
              if (prev.length === 0) {
                if (requestedToolRef.current) {
                  setToolMode(requestedToolRef.current);
                  requestedToolRef.current = null;
                } else {
                  applySmartToolSelection(combined);
                }
              }
              return combined;
            });
          }
          return;
        }

        const res = await ingestWebFiles(files);
        if (res.rejected.length > 0) {
          pushToast('error', 'Unsupported files skipped', res.rejected.join(', '));
        }
        if (res.encrypted.length > 0) {
          pushToast('error', 'Password-protected PDF skipped', res.encrypted.join(', '));
        }
        if (res.items.length > 0) {
          setItems((prev) => {
            const combined = [...prev, ...res.items];
            if (prev.length === 0) {
              if (requestedToolRef.current) {
                setToolMode(requestedToolRef.current);
                requestedToolRef.current = null;
              } else {
                applySmartToolSelection(combined);
              }
            }
            return combined;
          });
          // Record every newly loaded unique source in local history
          const seenSrc = new Set<string>();
          const histEntries: Array<{ fileName: string; kind: 'pdf' | 'image'; pageCount: number; sizeBytes: number }> = [];
          for (const it of res.items) {
            if (!seenSrc.has(it.sourceId)) {
              seenSrc.add(it.sourceId);
              const src = getWebSource(it.sourceId);
              histEntries.push({
                fileName: it.fileName,
                kind: it.kind,
                pageCount: src?.pageCount ?? 1,
                sizeBytes: src?.sizeBytes ?? it.sizeBytes,
              });
            }
          }
          recordHistoryBatch(histEntries);
        }
      } catch (err) {
        pushToast('error', 'Failed to read file', err instanceof Error ? err.message : String(err));
      } finally {
        setProcessing(false);
        setProgressPct(0);
        setProgressLabel('');
      }
    },
    [applySmartToolSelection, desktopApi, pushToast, recordHistoryBatch]
  );

  const handleBrowseClick = async (mode: 'files' | 'folder' = 'files') => {
    if (desktopApi) {
      const paths = mode === 'folder' ? await desktopApi.pick_folder() : await desktopApi.pick_files();
      if (paths && paths.length > 0) {
        await ingestDesktopPaths(paths);
      }
      return;
    }
    if (mode === 'folder') {
      folderInputRef.current?.click();
    } else {
      fileInputRef.current?.click();
    }
  };

  const removeSourceFile = (sourceId: string) => {
    setItems((prev) => prev.filter((i) => i.sourceId !== sourceId));
    removeWebSource(sourceId);
  };

  const selectSourceFilePages = (sourceId: string) => {
    setItems((prev) => prev.map((i) => (i.sourceId === sourceId ? { ...i, selected: true } : i)));
  };

  const deleteCard = useCallback((cardId: string) => {
    setItems((prev) => {
      const idx = prev.findIndex((i) => i.id === cardId);
      if (idx < 0) return prev;
      const copy = [...prev];
      const [removed] = copy.splice(idx, 1);
      setUndoItem({ index: idx, item: removed });
      return copy;
    });
  }, []);

  const handleUndoDelete = useCallback(() => {
    if (!undoItem) return;
    setItems((prev) => {
      const copy = [...prev];
      const safeIdx = Math.max(0, Math.min(undoItem.index, copy.length));
      copy.splice(safeIdx, 0, undoItem.item);
      return copy;
    });
    setUndoItem(null);
  }, [undoItem]);

  const toggleSelectCard = (cardId: string) => {
    setItems((prev) => prev.map((i) => (i.id === cardId ? { ...i, selected: !i.selected } : i)));
  };

  const applySelectedCardsToSplitRanges = () => {
    const selectedIndices = items
      .map((item, idx) => (item.selected ? idx + 1 : -1))
      .filter((n) => n > 0);
    if (selectedIndices.length === 0) {
      pushToast('info', 'No cards checked', 'Check one or more page cards on the canvas first.');
      return;
    }
    const ranges: PageRange[] = [];
    let start = selectedIndices[0];
    let prev = selectedIndices[0];
    for (let i = 1; i < selectedIndices.length; i++) {
      const curr = selectedIndices[i];
      if (curr === prev + 1) {
        prev = curr;
      } else {
        ranges.push({ id: `sel_${start}_${prev}`, from: start, to: prev });
        start = curr;
        prev = curr;
      }
    }
    ranges.push({ id: `sel_${start}_${prev}`, from: start, to: prev });
    setSplitRanges(ranges);
  };

  const applyChunkSplitRanges = (chunkSize: number) => {
    const total = Math.max(1, items.length);
    const step = Math.max(1, chunkSize);
    const ranges: PageRange[] = [];
    for (let start = 1; start <= total; start += step) {
      const end = Math.min(total, start + step - 1);
      ranges.push({ id: `chunk_${start}_${end}`, from: start, to: end });
    }
    setSplitRanges(ranges);
    if (ranges.length > 1) {
      setSplitMode('individual');
    }
  };

  const openPreviewAt = useCallback(
    async (index: number) => {
      if (index < 0 || index >= items.length) return;
      const item = items[index];
      try {
        const imageUrl = desktopApi
          ? await desktopApi.get_full_res_preview(item.sourceId, item.pageIndex)
          : await renderWebFullResPreview(item);
        setPreviewState({
          index,
          title: `${item.fileName} · ${item.pageLabel}`,
          imageUrl,
        });
      } catch {
        setPreviewState({
          index,
          title: `${item.fileName} · ${item.pageLabel}`,
          imageUrl: item.thumbnailUrl,
        });
      }
    },
    [desktopApi, items]
  );

  const handleDropZone = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOverCanvas(false);
    if (e.dataTransfer.types.includes('application/x-deskconvert-card')) return;
    const files = await collectDroppedFiles(e.dataTransfer);
    if (files.length > 0) {
      await handleBrowserFiles(files);
    }
  };

  const handleCardDrop = (targetId: string) => {
    if (!draggedCardId || draggedCardId === targetId) {
      setDraggedCardId(null);
      setDropTargetCardId(null);
      return;
    }
    setItems((prev) => {
      const fromIdx = prev.findIndex((i) => i.id === draggedCardId);
      const toIdx = prev.findIndex((i) => i.id === targetId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      return copy;
    });
    setDraggedCardId(null);
    setDropTargetCardId(null);
  };

  const handleSelectBgColor = (nextColor: string) => {
    setBgColor(nextColor);
    if (nextColor === 'transparent' && (imageFormat === 'JPG' || imageFormat === 'BMP')) {
      setImageFormat('PNG');
    }
  };

  const handleSelectSizePreset = (kb: number) => {
    const alreadyExact = compressionEnabled && targetSizeUnit === 'KB' && Number(targetSizeValue) === kb;
    if (alreadyExact) {
      setCompressionEnabled(false);
      return;
    }
    setCompressionEnabled(true);
    setTargetSizeUnit('KB');
    setTargetSizeValue(String(kb));
    if (toolMode === 'remove_bg' && bgColor !== 'transparent' && imageFormat === 'PNG') {
      setImageFormat('JPG');
    }
  };

  const applyIdPhotoPreset = (preset: 'passport_blue' | 'white_id' | 'transparent_png') => {
    if (preset === 'passport_blue') {
      setBgColor('#1E62B5');
      setImageFormat('JPG');
      setCompressionEnabled(true);
      setTargetSizeUnit('KB');
      setTargetSizeValue('20');
    } else if (preset === 'white_id') {
      setBgColor('#FFFFFF');
      setImageFormat('JPG');
      setCompressionEnabled(true);
      setTargetSizeUnit('KB');
      setTargetSizeValue('20');
    } else {
      setBgColor('transparent');
      setImageFormat('PNG');
      setCompressionEnabled(false);
    }
    setShowOriginalPreview(false);
  };

  const openCropAt = useCallback(
    async (index: number) => {
      if (index < 0 || index >= items.length) return;
      const item = items[index];
      try {
        let imageUrl: string;
        if (desktopApi) {
          imageUrl = await desktopApi.get_full_res_preview(item.sourceId, item.pageIndex);
        } else {
          const rawCanvas = await renderUncroppedItemToCanvas(item, 180);
          imageUrl = rawCanvas.toDataURL('image/png');
        }
        setCropState({
          index,
          itemId: item.id,
          title: item.kind === 'pdf' ? `${item.fileName} · ${item.pageLabel}` : item.fileName,
          imageUrl,
          initialCrop: item.crop,
        });
      } catch {
        setCropState({
          index,
          itemId: item.id,
          title: item.fileName,
          imageUrl: item.originalThumbnailUrl || item.thumbnailUrl,
          initialCrop: item.crop,
        });
      }
    },
    [desktopApi, items]
  );

  const handleApplyCrop = useCallback(
    async (crop: CropRect | undefined, applyToAll: boolean) => {
      if (!cropState) return;
      const norm = normalizeCropRect(crop) ?? undefined;
      const targetIds = applyToAll
        ? new Set(activeTargets.map((t) => t.id))
        : new Set([cropState.itemId]);

      setCropState(null);
      const updatedThumbs = new Map<string, string>();
      await Promise.all(
        items
          .filter((it) => targetIds.has(it.id))
          .map(async (it) => {
            const baseThumb = it.originalThumbnailUrl || it.thumbnailUrl;
            if (!norm) {
              updatedThumbs.set(it.id, baseThumb);
            } else {
              try {
                updatedThumbs.set(it.id, await renderCroppedDataUrlFromImage(baseThumb, norm, 280));
              } catch {
                updatedThumbs.set(it.id, baseThumb);
              }
            }
          })
      );

      setItems((prev) =>
        prev.map((it) =>
          targetIds.has(it.id)
            ? {
                ...it,
                crop: norm,
                originalThumbnailUrl: it.originalThumbnailUrl || it.thumbnailUrl,
                thumbnailUrl: updatedThumbs.get(it.id) || it.thumbnailUrl,
              }
            : it
        )
      );
      pushToast(
        'success',
        norm ? 'Crop applied' : 'Crop reset',
        applyToAll
          ? `Updated ${targetIds.size} card${targetIds.size === 1 ? '' : 's'}.`
          : 'Preview and downloads will use the updated frame.'
      );
    },
    [activeTargets, cropState, items, pushToast]
  );

  const handleResetPrimaryCrop = useCallback(async () => {
    const primary = activeTargets[0] ?? items[0];
    if (!primary || !primary.crop) return;
    const baseThumb = primary.originalThumbnailUrl || primary.thumbnailUrl;
    setItems((prev) =>
      prev.map((it) =>
        it.id === primary.id
          ? { ...it, crop: undefined, thumbnailUrl: baseThumb }
          : it
      )
    );
  }, [activeTargets, items]);

  const primaryBgItem = toolMode === 'remove_bg' ? activeTargets[0] ?? items[0] ?? null : null;
  const activeCompressionCap = compressionEnabled && targetCompressionBytes > 0 ? targetCompressionBytes : null;

  useEffect(() => {
    if (toolMode !== 'remove_bg' || !primaryBgItem) return;
    const normCrop = normalizeCropRect(primaryBgItem.crop);
    const cropKey = normCrop
      ? `${normCrop.x.toFixed(3)}_${normCrop.y.toFixed(3)}_${normCrop.width.toFixed(3)}_${normCrop.height.toFixed(3)}`
      : 'full';
    const previewKey = `${primaryBgItem.id}:${cropKey}:${bgRemovalMode}:${bgRemovalMode === 'solid_color' ? bgTolerance : 'ai'}:${bgColor}:${imageFormat}:${activeCompressionCap ?? 0}`;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLiveBgLoading(true);
      try {
        if (desktopApi) {
          const url = await desktopApi.preview_remove_bg({
            sourceId: primaryBgItem.sourceId,
            pageIndex: primaryBgItem.pageIndex,
            removalMode: bgRemovalMode,
            bgColor,
            tolerance: bgTolerance,
            crop: primaryBgItem.crop,
          });
          if (!cancelled) {
            setLiveBgPreview({
              key: previewKey,
              url,
              formatLabel: imageFormat,
            });
          }
        } else {
          const res = await renderLiveWebBgPreview(primaryBgItem, {
            removalMode: bgRemovalMode,
            bgColor,
            tolerance: bgTolerance,
            format: imageFormat,
            compressionBytes: activeCompressionCap,
          });
          if (!cancelled) {
            setLiveBgPreview({
              key: previewKey,
              url: res.previewUrl,
              outWidth: res.outWidth,
              outHeight: res.outHeight,
              estimatedBytes: res.estimatedBytes,
              formatLabel: res.formatLabel,
            });
          }
        }
      } catch (err) {
        if (!cancelled) {
          setLiveBgPreview({
            key: previewKey,
            url: '',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (!cancelled) setLiveBgLoading(false);
      }
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeCompressionCap,
    bgColor,
    bgRemovalMode,
    bgTolerance,
    desktopApi,
    imageFormat,
    primaryBgItem,
    toolMode,
  ]);

  const handlePreviewRemoveBg = async () => {
    if (items.length === 0 || processing) return;
    const targetItem = activeTargets[0] ?? items[0];
    const targetIdx = Math.max(0, items.findIndex((i) => i.id === targetItem.id));
    setProcessing(true);
    setProgressPct(20);
    setProgressLabel(
      bgRemovalMode === 'ai'
        ? 'Generating local AI cutout preview…'
        : 'Generating solid BG preview…'
    );
    try {
      const imageUrl = desktopApi
        ? await desktopApi.preview_remove_bg({
            sourceId: targetItem.sourceId,
            pageIndex: targetItem.pageIndex,
            removalMode: bgRemovalMode,
            bgColor,
            tolerance: bgTolerance,
            crop: targetItem.crop,
          })
        : await previewWebRemoveBg(
            targetItem,
            bgRemovalMode,
            bgColor,
            bgTolerance,
            (pct, msg) => {
              setProgressPct(pct);
              setProgressLabel(msg);
            }
          );
      const colorTag = bgColor === 'transparent' ? 'Transparent' : bgColor.toUpperCase();
      setPreviewState({
        index: targetIdx,
        title: `${targetItem.fileName} · Cutout Preview (${colorTag})`,
        imageUrl,
      });
    } catch (err) {
      pushToast('error', 'Cutout preview failed', err instanceof Error ? err.message : String(err));
    } finally {
      setProcessing(false);
      setProgressPct(0);
      setProgressLabel('');
    }
  };

  const handleExecuteExport = useCallback(async () => {
    if (items.length === 0 || processing) return;
    const dpiVal = Math.max(72, Math.min(1200, Number(dpiOption) || 300));
    const compressionTarget = compressionEnabled && targetCompressionBytes > 0 ? targetCompressionBytes : null;

    setProcessing(true);
    setProgressPct(8);
    setProgressLabel('Preparing local export…');

    try {
      if (desktopApi) {
        const payloadItems = activeTargets.map((i) => ({
          sourceId: i.sourceId,
          pageIndex: i.pageIndex,
          crop: i.crop,
        }));
        let result = null;
        if (toolMode === 'pdf_to_image') {
          result = await desktopApi.export_pdf_to_images({
            items: payloadItems,
            format: imageFormat,
            dpi: dpiVal,
            watermarkEnabled: settings.watermarkEnabled,
            metadataAction: settings.metadataAction,
            compressionBytes: compressionTarget,
          });
        } else if (toolMode === 'image_to_pdf') {
          result = await desktopApi.export_images_to_pdf({
            items: payloadItems,
            watermarkEnabled: settings.watermarkEnabled,
            metadataAction: settings.metadataAction,
            compressionBytes: compressionTarget,
            separateFiles: pdfExportMode === 'separate',
          });
        } else if (toolMode === 'merge') {
          result = await desktopApi.merge_files({
            items: payloadItems,
            watermarkEnabled: settings.watermarkEnabled,
            metadataAction: settings.metadataAction,
            compressionBytes: compressionTarget,
          });
        } else if (toolMode === 'split') {
          result = await desktopApi.split_pdf({
            items: items.map((i) => ({ sourceId: i.sourceId, pageIndex: i.pageIndex, crop: i.crop })),
            ranges: splitRanges,
            mode: splitMode,
            watermarkEnabled: settings.watermarkEnabled,
            metadataAction: settings.metadataAction,
          });
        } else if (toolMode === 'batch_convert') {
          result = await desktopApi.batch_convert_images({
            items: payloadItems,
            format: imageFormat,
            dpi: dpiVal,
            watermarkEnabled: settings.watermarkEnabled,
            metadataAction: settings.metadataAction,
            compressionBytes: compressionTarget,
          });
        } else if (toolMode === 'ocr') {
          result = await desktopApi.run_ocr({
            items: payloadItems,
            mode: ocrMode,
          });
        } else if (toolMode === 'remove_bg') {
          result = await desktopApi.export_remove_bg({
            items: payloadItems,
            removalMode: bgRemovalMode,
            bgColor,
            tolerance: bgTolerance,
            format: imageFormat,
            dpi: dpiVal,
            watermarkEnabled: false,
            metadataAction: settings.metadataAction,
            compressionBytes: compressionTarget,
          });
        }
        if (result) {
          pushToast('success', 'Export completed', result.summary, {
            outputDir: result.outputDir,
          });
          const refreshed = await desktopApi.get_history();
          setHistory(refreshed);
        }
        return;
      }

      // Browser WASM execution (supports unlimited files, mixed PDFs & images)
      const onProg = (pct: number, msg: string) => {
        setProgressPct(pct);
        setProgressLabel(msg);
      };

      let out: { fileName: string; blob: Blob; mimeType: string };
      if (toolMode === 'pdf_to_image') {
        out = await exportWebPdfToImages(
          items,
          imageFormat,
          dpiVal,
          settings.watermarkEnabled,
          compressionTarget,
          onProg
        );
      } else if (toolMode === 'image_to_pdf') {
        if (pdfExportMode === 'separate') {
          out = await exportWebSeparatePdfs(
            items,
            settings.watermarkEnabled,
            settings.metadataAction,
            compressionTarget,
            onProg
          );
        } else if (compressionTarget) {
          out = await compressWebTarget(
            activeTargets,
            compressionTarget,
            settings.watermarkEnabled,
            settings.metadataAction,
            onProg
          );
        } else {
          const pdfBytes = await buildWorkingPdfBytes(
            activeTargets,
            settings.watermarkEnabled,
            settings.metadataAction,
            onProg
          );
          const stem = getFileStem(activeTargets[0].fileName);
          out = {
            fileName: `${stem}_converted.pdf`,
            blob: new Blob([pdfBytes.slice()], { type: 'application/pdf' }),
            mimeType: 'application/pdf',
          };
        }
      } else if (toolMode === 'merge') {
        if (compressionTarget) {
          out = await compressWebTarget(
            activeTargets,
            compressionTarget,
            settings.watermarkEnabled,
            settings.metadataAction,
            onProg
          );
        } else {
          const pdfBytes = await buildWorkingPdfBytes(
            activeTargets,
            settings.watermarkEnabled,
            settings.metadataAction,
            onProg
          );
          const stem = getFileStem(activeTargets[0].fileName);
          out = {
            fileName: `${stem}_merged.pdf`,
            blob: new Blob([pdfBytes.slice()], { type: 'application/pdf' }),
            mimeType: 'application/pdf',
          };
        }
      } else if (toolMode === 'split') {
        out = await exportWebSplitPdf(
          items,
          splitRanges,
          splitMode,
          settings.watermarkEnabled,
          settings.metadataAction,
          onProg
        );
      } else if (toolMode === 'batch_convert') {
        out = await exportWebBatchImages(
          items,
          imageFormat,
          dpiVal,
          settings.watermarkEnabled,
          compressionTarget,
          onProg
        );
      } else if (toolMode === 'ocr') {
        out = await runWebOcr(items, ocrMode, onProg);
      } else {
        out = await exportWebRemoveBg(
          items,
          {
            removalMode: bgRemovalMode,
            bgColor,
            tolerance: bgTolerance,
            format: imageFormat,
            dpi: dpiVal,
            compressionBytes: compressionTarget,
            watermarkEnabled: false,
          },
          onProg
        );
      }

      triggerBrowserDownload(out.blob, out.fileName);
      const artifact: ExportArtifact = {
        fileName: out.fileName,
        mimeType: out.mimeType,
        blob: out.blob,
        sizeBytes: out.blob.size,
      };
      pushToast('success', 'Export ready', `${out.fileName} (${formatBytes(out.blob.size)})`, {
        artifact,
      });
    } catch (err) {
      pushToast('error', 'Export failed', err instanceof Error ? err.message : String(err));
    } finally {
      setProcessing(false);
      setProgressPct(0);
      setProgressLabel('');
    }
  }, [
    activeTargets,
    bgColor,
    bgRemovalMode,
    bgTolerance,
    compressionEnabled,
    desktopApi,
    dpiOption,
    imageFormat,
    items,
    ocrMode,
    pdfExportMode,
    processing,
    pushToast,
    settings.metadataAction,
    settings.watermarkEnabled,
    splitMode,
    splitRanges,
    targetCompressionBytes,
    toolMode,
  ]);

  const handleDirectCompress = async () => {
    if (items.length === 0 || processing || targetCompressionBytes <= 0) return;
    setProcessing(true);
    setProgressPct(15);
    setProgressLabel('Compressing locally…');
    try {
      if (desktopApi) {
        const payloadItems = activeTargets.map((i) => ({
          sourceId: i.sourceId,
          pageIndex: i.pageIndex,
          crop: i.crop,
        }));
        const res = hasPdf
          ? await desktopApi.merge_files({
              items: payloadItems,
              watermarkEnabled: settings.watermarkEnabled,
              metadataAction: settings.metadataAction,
              compressionBytes: targetCompressionBytes,
            })
          : await desktopApi.batch_convert_images({
              items: payloadItems,
              format: imageFormat,
              watermarkEnabled: settings.watermarkEnabled,
              metadataAction: settings.metadataAction,
              compressionBytes: targetCompressionBytes,
            });
        if (res) {
          pushToast('success', 'Compression complete', res.summary, { outputDir: res.outputDir });
        }
        return;
      }

      const out = await compressWebTarget(
        items,
        targetCompressionBytes,
        settings.watermarkEnabled,
        settings.metadataAction,
        (p, msg) => {
          setProgressPct(p);
          setProgressLabel(msg);
        },
        imageFormat
      );
      triggerBrowserDownload(out.blob, out.fileName);
      pushToast('success', 'Compressed output ready', `${out.fileName} (${formatBytes(out.blob.size)})`, {
        artifact: { fileName: out.fileName, mimeType: out.mimeType, blob: out.blob, sizeBytes: out.blob.size },
      });
    } catch (err) {
      pushToast('error', 'Compression failed', err instanceof Error ? err.message : String(err));
    } finally {
      setProcessing(false);
      setProgressPct(0);
      setProgressLabel('');
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndoDelete();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleExecuteExport();
      } else if (e.key === 'Delete' && selectedItems.length > 0) {
        e.preventDefault();
        deleteCard(selectedItems[0].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [deleteCard, handleExecuteExport, handleUndoDelete, selectedItems]);

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return history;
    return history.filter((h) => h.name.toLowerCase().includes(q));
  }, [history, historySearch]);

  const activeSessionName =
    items.length === 0
      ? 'No active files'
      : totalUniqueFiles === 1
        ? items[0].fileName
        : `${totalUniqueFiles} files · ${items.length} cards`;

  const exportButtonLabel = useMemo(() => {
    const count = activeTargets.length;
    if (toolMode === 'pdf_to_image') return `Export ${count} image${count === 1 ? '' : 's'}`;
    if (toolMode === 'image_to_pdf') {
      return pdfExportMode === 'separate' && count > 1
        ? `Export ${count} separate PDFs`
        : `Convert ${count} item${count === 1 ? '' : 's'} to PDF`;
    }
    if (toolMode === 'merge') return `Merge ${count} page${count === 1 ? '' : 's'}`;
    if (toolMode === 'split') return splitMode === 'single' ? 'Export split PDF' : 'Export split pages';
    if (toolMode === 'batch_convert') return `Batch convert ${count} item${count === 1 ? '' : 's'}`;
    if (toolMode === 'remove_bg') {
      const action = isDesktop ? 'Save' : 'Download';
      if (count === 1) {
        const cap =
          compressionEnabled && targetCompressionBytes > 0
            ? ` (< ${targetSizeValue} ${targetSizeUnit})`
            : '';
        return `${action} ${imageFormat}${cap}`;
      }
      return `${action} ${count} ${imageFormat} cutouts`;
    }
    return ocrMode === 'searchable_pdf' ? `OCR ${count} page${count === 1 ? '' : 's'} → PDF` : `OCR ${count} page${count === 1 ? '' : 's'} → .txt`;
  }, [
    activeTargets.length,
    compressionEnabled,
    imageFormat,
    isDesktop,
    ocrMode,
    pdfExportMode,
    splitMode,
    targetCompressionBytes,
    targetSizeUnit,
    targetSizeValue,
    toolMode,
  ]);

  return (
    <main className={`app-shell ${settings.theme === 'light' ? 'light' : 'dark'}`}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,.jpg,.jpeg,.png,.webp,.bmp,.tiff,.tif"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files) void handleBrowserFiles(Array.from(e.target.files));
          e.target.value = '';
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files) void handleBrowserFiles(Array.from(e.target.files));
          e.target.value = '';
        }}
      />

      <header className="topbar">
        <div className="brand-cluster">
          <button
            type="button"
            className="mobile-menu icon-button"
            aria-label="Toggle history drawer"
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <Icon name="menu" />
          </button>
          <a
            className="brand"
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setHistoryOpen((v) => !v);
            }}
          >
            <BrandMark size={28} />
            <strong>DeskConvert</strong>
          </a>
          <span className="divider" />

          <div className="session-cluster">
            <button
              type="button"
              className="icon-button"
              aria-label="Toggle recent files panel"
              title={historyOpen ? 'Hide recent files panel' : 'Show recent files panel'}
              style={{
                borderColor: historyOpen ? 'var(--accent)' : undefined,
                color: historyOpen ? 'var(--text)' : undefined,
              }}
              onClick={() => setHistoryOpen((v) => !v)}
            >
              <Icon name="history" size={16} />
            </button>

            <button
              type="button"
              className="session-pill"
              onClick={() => {
                if (items.length === 0) {
                  void handleBrowseClick('files');
                } else {
                  setSessionMenuOpen((v) => !v);
                }
              }}
              title={items.length > 0 ? 'Manage loaded files' : 'Load PDF or image files'}
            >
              <span className={`pdf-dot ${hasPdf ? '' : 'img-dot'}`}>
                {items.length === 0 ? 'NEW' : totalUniqueFiles > 1 ? 'MIX' : hasPdf ? 'PDF' : 'IMG'}
              </span>
              <span>{activeSessionName}</span>
              {items.length > 0 && <small>{formatBytes(totalEstimatedInputBytes)}</small>}
              <Icon name="chevron" size={14} />
            </button>

            {sessionMenuOpen && items.length > 0 && (
              <div className="session-popover">
                <div className="session-popover-head">
                  <span>LOADED FILES ({stagedFilesSummary.length})</span>
                  <button
                    type="button"
                    className="icon-button small"
                    aria-label="Close loaded files menu"
                    onClick={() => setSessionMenuOpen(false)}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
                {stagedFilesSummary.map((file) => (
                  <div className="session-file-row" key={file.sourceId}>
                    <div>
                      <b>{file.fileName}</b>
                      <small>
                        {file.cardCount} card{file.cardCount === 1 ? '' : 's'} · {formatBytes(file.sizeBytes)}
                      </small>
                    </div>
                    <div className="session-file-actions">
                      <button
                        type="button"
                        className="icon-button small"
                        title="Select pages from this file"
                        onClick={() => selectSourceFilePages(file.sourceId)}
                      >
                        <Icon name="check" size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-button small"
                        title="Remove file from session"
                        onClick={() => removeSourceFile(file.sourceId)}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  </div>
                ))}
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                  <button
                    type="button"
                    className="soft-button"
                    style={{ flex: 1, justifyContent: 'center' }}
                    onClick={() => {
                      setSessionMenuOpen(false);
                      void handleBrowseClick('files');
                    }}
                  >
                    <Icon name="plus" size={13} /> Add files
                  </button>
                  <button
                    type="button"
                    className="soft-button"
                    style={{ flex: 1, justifyContent: 'center' }}
                    onClick={() => {
                      setSessionMenuOpen(false);
                      void handleBrowseClick('folder');
                    }}
                  >
                    <Icon name="folder" size={13} /> Add folder
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="privacy">
          <span />
          <Icon name="lock" size={13} />
          <b>100% Local</b>
          <em>{isDesktop ? 'Native offline desktop engine' : 'Files never leave your device'}</em>
        </div>

        <div className="header-actions">
          <button
            type="button"
            className="icon-button"
            aria-label="Toggle dark or light theme"
            onClick={() =>
              void persistSettings({
                ...settings,
                theme: settings.theme === 'dark' ? 'light' : 'dark',
              })
            }
          >
            <Icon name={settings.theme === 'dark' ? 'sun' : 'moon'} />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Open settings"
            onClick={() => setSettingsOpen(true)}
          >
            <Icon name="settings" />
          </button>
          {isDesktop ? (
            <span className="desktop-active-pill">
              <Icon name="check" size={13} />
              <span>Desktop App</span>
              <small>v2.1.0</small>
            </span>
          ) : (
            <button
              type="button"
              className="download-button"
              onClick={() => setDownloadOpen(true)}
            >
              <Icon name="download" size={16} />
              <span>Desktop app</span>
              <small>v2.1.0</small>
            </button>
          )}
        </div>
      </header>

      <section className={`workspace ${historyOpen ? 'history-open' : 'history-closed'}`}>
        <aside className={`history-panel ${historyOpen ? 'open' : 'closed'}`}>
          <div className="panel-heading">
            <div>
              <p>LIBRARY</p>
              <h2>Recent files</h2>
            </div>
            <button
              type="button"
              className="icon-button small"
              aria-label="Close history"
              onClick={() => setHistoryOpen(false)}
            >
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="history-search">
            <Icon name="search" size={15} />
            <input
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              placeholder="Search recent files"
            />
          </div>

          <p className="date-label">RECENT SESSIONS ({filteredHistory.length})</p>
          <div className="history-list">
            {filteredHistory.length === 0 ? (
              <div className="history-empty">
                <Icon name="clock" size={18} />
                <p>Files you open or export appear here locally.</p>
              </div>
            ) : (
              filteredHistory.map((entry) => (
                <button
                  type="button"
                  key={entry.id || entry.path || entry.name}
                  className={`history-item ${entry.exists === false ? 'missing' : ''}`}
                  title={entry.path || entry.name}
                  onClick={() => {
                    if (desktopApi && entry.path) {
                      if (entry.exists === false) {
                        pushToast('error', 'File not found', `${entry.name} may have been moved or deleted.`);
                        return;
                      }
                      void ingestDesktopPaths([entry.path]);
                    } else {
                      pushToast('info', 'Reopen local file', 'Select or drop the file to load it into the current session.');
                      void handleBrowseClick('files');
                    }
                  }}
                >
                  <span className={`file-icon ${entry.kind === 'pdf' ? 'pdf' : 'img'}`}>
                    {entry.kind === 'pdf' ? 'PDF' : <Icon name="image" size={15} />}
                  </span>
                  <span>
                    <b>{entry.name}</b>
                    <small>
                      {entry.exists === false
                        ? 'File moved or deleted'
                        : `${entry.pageCount} page${entry.pageCount === 1 ? '' : 's'} · ${formatBytes(entry.sizeBytes)}`}
                    </small>
                  </span>
                  {entry.exists === false ? <i>!</i> : <Icon name="chevron" size={14} />}
                </button>
              ))
            )}
          </div>

          <div className="history-bottom">
            <button
              type="button"
              onClick={() => {
                if (desktopApi) void desktopApi.clear_history();
                setHistory([]);
                try {
                  localStorage.removeItem(HISTORY_STORAGE_KEY);
                } catch {
                  // ignore
                }
              }}
            >
              <Icon name="trash" size={15} /> Clear history
            </button>
            <p>
              <Icon name="lock" size={12} /> Stored on this device only
            </p>
            <nav className="legal-footer-links" aria-label="Legal and compliance">
              <a
                href="/privacy"
                onClick={(e) => {
                  e.preventDefault();
                  openLegalModal('privacy');
                }}
              >
                Privacy
              </a>
              <span aria-hidden="true">·</span>
              <a
                href="/terms"
                onClick={(e) => {
                  e.preventDefault();
                  openLegalModal('terms');
                }}
              >
                Terms
              </a>
              <span aria-hidden="true">·</span>
              <a
                href="/licenses"
                onClick={(e) => {
                  e.preventDefault();
                  openLegalModal('licenses');
                }}
              >
                Licenses
              </a>
            </nav>
          </div>
        </aside>

        <section
          className={`canvas ${dragOverCanvas ? 'drag-active' : ''}`}
          onClick={() => {
            if (sessionMenuOpen) setSessionMenuOpen(false);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!e.dataTransfer.types.includes('application/x-deskconvert-card')) {
              setDragOverCanvas(true);
            }
          }}
          onDragLeave={() => setDragOverCanvas(false)}
          onDrop={(e) => void handleDropZone(e)}
        >
          {items.length === 0 ? (
            <div className="empty-studio">
              <div className="drop-hero">
                <div className="drop-icon-ring">
                  <Icon name="upload" size={24} />
                </div>
                <h1>Drop Unlimited PDFs, Images, or Folders</h1>
                <p>
                  No file-count limits and no single-PDF lockouts—load as many PDFs and images together
                  as your machine can handle. Reorder pages, convert formats, compress, split, and run OCR.
                </p>
                <div className="format-pills-row">
                  {['PDF', 'JPG', 'PNG', 'WebP', 'BMP', 'TIFF'].map((f) => (
                    <span key={f}>{f}</span>
                  ))}
                </div>
                <div className="hero-actions">
                  <button
                    type="button"
                    className="export-button hero-primary-btn"
                    onClick={() => void handleBrowseClick('files')}
                  >
                    <Icon name="plus" size={16} /> Browse Files
                  </button>
                  <button
                    type="button"
                    className="soft-button hero-secondary-btn"
                    onClick={() => void handleBrowseClick('folder')}
                  >
                    <Icon name="folder" size={15} /> Browse Folder
                  </button>
                </div>
              </div>

              <div className="quick-tools-grid">
                {QUICK_TOOL_CARDS.map((card) => (
                  <button
                    type="button"
                    key={card.mode}
                    className="quick-tool-card"
                    onClick={() => {
                      requestedToolRef.current = card.mode;
                      setToolMode(card.mode);
                      void handleBrowseClick('files');
                    }}
                  >
                    <span className="quick-tool-icon">
                      <Icon name={card.icon} size={17} />
                    </span>
                    <div>
                      <b>{card.title}</b>
                      <small>{card.desc}</small>
                    </div>
                  </button>
                ))}
              </div>

              {!isDesktop && (
                <div className="desktop-promo-bar">
                  <div>
                    <Icon name="spark" size={15} />
                    <span>
                      Need native multi-GB batch speed &amp; bundled Tesseract + Poppler offline?
                    </span>
                  </div>
                  <button type="button" onClick={() => setDownloadOpen(true)}>
                    Download Windows Installer (.exe)
                  </button>
                </div>
              )}

              <footer className="studio-footer">
                <span>DeskConvert v2.1.0 · 100% Local Processing</span>
                <nav aria-label="Footer legal links">
                  <a
                    href="/privacy"
                    onClick={(e) => {
                      e.preventDefault();
                      openLegalModal('privacy');
                    }}
                  >
                    Privacy Policy
                  </a>
                  <span aria-hidden="true">·</span>
                  <a
                    href="/terms"
                    onClick={(e) => {
                      e.preventDefault();
                      openLegalModal('terms');
                    }}
                  >
                    Terms of Service
                  </a>
                  <span aria-hidden="true">·</span>
                  <a
                    href="/licenses"
                    onClick={(e) => {
                      e.preventDefault();
                      openLegalModal('licenses');
                    }}
                  >
                    Licenses
                  </a>
                </nav>
              </footer>
            </div>
          ) : (
            <>
              <div className="canvas-toolbar">
                <div>
                  <h1>{activeSessionName}</h1>
                  <span>
                    {items.length} card{items.length === 1 ? '' : 's'} <i>·</i>{' '}
                    {totalUniqueFiles} source file{totalUniqueFiles === 1 ? '' : 's'} <i>·</i>{' '}
                    Drag cards to reorder · All tools unlocked
                  </span>
                </div>
                <div className="view-actions">
                  <button
                    type="button"
                    className="soft-button"
                    onClick={() => void handleBrowseClick('files')}
                  >
                    <Icon name="plus" size={16} /> Add files
                  </button>
                  <button
                    type="button"
                    className="soft-button"
                    onClick={() => void handleBrowseClick('folder')}
                  >
                    <Icon name="folder" size={15} /> Add folder
                  </button>
                  <div className="view-toggle">
                    <button
                      type="button"
                      className={viewMode === 'grid' ? 'active' : ''}
                      aria-label="Grid view"
                      onClick={() => setViewMode('grid')}
                    >
                      <Icon name="grid" size={16} />
                    </button>
                    <button
                      type="button"
                      className={viewMode === 'list' ? 'active' : ''}
                      aria-label="List view"
                      onClick={() => setViewMode('list')}
                    >
                      <Icon name="menu" size={16} />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="soft-button"
                    title="Clear workspace"
                    onClick={() => {
                      setItems([]);
                      setUndoItem(null);
                      setSessionMenuOpen(false);
                      clearWebSources();
                    }}
                  >
                    <Icon name="trash" size={14} /> Clear
                  </button>
                </div>
              </div>

              <div className={viewMode === 'grid' ? 'page-grid' : 'page-list'}>
                {items.map((item, idx) => (
                  <article
                    key={item.id}
                    draggable
                    onDragStart={(e) => {
                      setDraggedCardId(item.id);
                      e.dataTransfer.setData('application/x-deskconvert-card', item.id);
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragOver={(e) => {
                      if (draggedCardId && draggedCardId !== item.id) {
                        e.preventDefault();
                        setDropTargetCardId(item.id);
                      }
                    }}
                    onDragLeave={() => {
                      if (dropTargetCardId === item.id) setDropTargetCardId(null);
                    }}
                    onDrop={(e) => {
                      if (!e.dataTransfer.types.includes('application/x-deskconvert-card')) return;
                      e.preventDefault();
                      e.stopPropagation();
                      handleCardDrop(item.id);
                    }}
                    onDragEnd={() => {
                      setDraggedCardId(null);
                      setDropTargetCardId(null);
                    }}
                    className={`page-card ${item.selected ? 'selected' : ''} ${
                      dropTargetCardId === item.id ? 'drop-target' : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="check-button"
                      aria-label={`Select ${item.pageLabel}`}
                      onClick={() => toggleSelectCard(item.id)}
                    >
                      {item.selected && <Icon name="check" size={13} />}
                    </button>
                    <div className="page-actions">
                      <button
                        type="button"
                        title="Crop & frame"
                        aria-label="Crop page or image"
                        onClick={() => void openCropAt(idx)}
                      >
                        <Icon name="crop" size={14} />
                      </button>
                      <button
                        type="button"
                        title="Preview full resolution"
                        aria-label="Preview full resolution"
                        onClick={() => void openPreviewAt(idx)}
                      >
                        <Icon name="eye" size={15} />
                      </button>
                      <button
                        type="button"
                        title="Delete"
                        aria-label="Delete page"
                        onClick={() => deleteCard(item.id)}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                    <div className="paper" onClick={() => void openPreviewAt(idx)}>
                      <img src={item.thumbnailUrl} alt={item.pageLabel} loading="lazy" />
                      {Boolean(normalizeCropRect(item.crop)) && (
                        <button
                          type="button"
                          className="cropped-badge"
                          title="Edit crop"
                          onClick={(e) => {
                            e.stopPropagation();
                            void openCropAt(idx);
                          }}
                        >
                          CROPPED
                        </button>
                      )}
                    </div>
                    <div className="page-meta">
                      <span title={`${item.fileName} (${item.pageLabel})`}>
                        <b>{(idx + 1).toString().padStart(2, '0')}</b>
                        {totalUniqueFiles > 1 && item.kind === 'pdf'
                          ? `${getFileStem(item.fileName)} · P${item.pageIndex + 1}`
                          : item.pageLabel}
                      </span>
                      <span className="kind-mini">{item.kind.toUpperCase()}</span>
                    </div>
                  </article>
                ))}
              </div>

              <div className="selection-bar">
                <span className="selection-count">
                  <b>{selectedItems.length}</b> selected
                </span>
                <i />
                <button
                  type="button"
                  onClick={() =>
                    setItems((prev) => {
                      const allSelected = prev.every((p) => p.selected);
                      return prev.map((p) => ({ ...p, selected: !allSelected }));
                    })
                  }
                >
                  <Icon name="check" size={14} />{' '}
                  {selectedItems.length === items.length ? 'Deselect all' : 'Select all'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const target = activeTargets[0] ?? items[0];
                    const idx = items.findIndex((i) => i.id === target?.id);
                    if (idx >= 0) void openCropAt(idx);
                  }}
                >
                  <Icon name="crop" size={14} /> Crop
                </button>
                {items.some((i) => i.kind === 'image') && toolMode !== 'remove_bg' && (
                  <button type="button" onClick={() => setToolMode('remove_bg')}>
                    <Icon name="cutout" size={14} /> Remove BG
                  </button>
                )}
                <button type="button" disabled={!undoItem} onClick={handleUndoDelete}>
                  <Icon name="undo" size={14} /> Undo delete
                </button>
                <button type="button" onClick={() => void handleBrowseClick('files')}>
                  <Icon name="plus" size={14} /> Add more
                </button>
                {selectedItems.length > 0 && (
                  <button
                    type="button"
                    className="clear-selection"
                    aria-label="Clear selection"
                    onClick={() => setItems((prev) => prev.map((p) => ({ ...p, selected: false })))}
                  >
                    <Icon name="close" size={15} />
                  </button>
                )}
              </div>

              <button
                type="button"
                className="mobile-action-button"
                onClick={() => setMobileInspector(true)}
              >
                <Icon name="wand" size={17} /> {exportButtonLabel} <Icon name="chevron" size={16} />
              </button>
            </>
          )}
        </section>

        <aside className={`inspector ${mobileInspector ? 'mobile-open' : ''}`}>
          <div className="mobile-handle" />
          <div className="inspector-title">
            <div>
              <p>EXPORT STUDIO</p>
              <h2>{TOOL_ITEMS.find((t) => t.id === toolMode)?.label ?? 'Export'}</h2>
            </div>
            <button
              type="button"
              className="mobile-close icon-button"
              aria-label="Close inspector"
              onClick={() => setMobileInspector(false)}
            >
              <Icon name="close" size={17} />
            </button>
          </div>

          <div className="tools six-tools">
            {TOOL_ITEMS.map((t) => (
              <button
                type="button"
                key={t.id}
                className={toolMode === t.id ? 'active' : ''}
                onClick={() => {
                  if (items.length === 0) requestedToolRef.current = t.id;
                  setToolMode(t.id);
                }}
              >
                <Icon name={t.icon} size={17} />
                <span>{t.id === 'remove_bg' ? 'Remove BG · Color & ID Photo' : t.label}</span>
                {t.badge && <small>{t.badge}</small>}
              </button>
            ))}
          </div>

          {(toolMode === 'pdf_to_image' || toolMode === 'batch_convert') && (
            <>
              <div className="form-section">
                <label>
                  Image format <span>All 5 formats</span>
                </label>
                <div
                  className="format-options"
                  style={{ gridTemplateColumns: 'repeat(5, 1fr)' }}
                >
                  {ALL_IMAGE_FORMATS.map((fmt) => (
                    <button
                      type="button"
                      key={fmt}
                      className={imageFormat === fmt ? 'active' : ''}
                      onClick={() => setImageFormat(fmt)}
                    >
                      {fmt}
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-section">
                <label>
                  Resolution <span>{dpiOption === '300' ? 'Best for print' : 'Custom / Web'}</span>
                </label>
                <div className="select-control">
                  <div>
                    <b>{dpiOption} DPI</b>
                    <small>
                      {dpiOption === '72'
                        ? 'Fast screen preview'
                        : dpiOption === '300'
                          ? 'High quality · Print ready'
                          : 'Crisp archival render'}
                    </small>
                  </div>
                  <select value={dpiOption} onChange={(e) => setDpiOption(e.target.value)}>
                    <option value="72">72 DPI (Screen)</option>
                    <option value="150">150 DPI (Balanced)</option>
                    <option value="300">300 DPI (Print)</option>
                    <option value="600">600 DPI (Ultra)</option>
                  </select>
                  <Icon name="chevron" size={15} />
                </div>
              </div>
            </>
          )}

          {toolMode === 'image_to_pdf' && (
            <div className="form-section">
              <label>
                PDF output mode <span>{activeTargets.length} item{activeTargets.length === 1 ? '' : 's'}</span>
              </label>
              <div className="split-mode-toggle" style={{ marginBottom: 0 }}>
                <button
                  type="button"
                  className={pdfExportMode === 'combined' ? 'active' : ''}
                  onClick={() => setPdfExportMode('combined')}
                >
                  Single Combined PDF
                </button>
                <button
                  type="button"
                  className={pdfExportMode === 'separate' ? 'active' : ''}
                  onClick={() => setPdfExportMode('separate')}
                >
                  Separate PDFs
                </button>
              </div>
            </div>
          )}

          {toolMode === 'split' && (
            <div className="form-section">
              <label>
                Page ranges <span>{items.length || 1} total</span>
              </label>
              <div className="split-mode-toggle">
                <button
                  type="button"
                  className={splitMode === 'single' ? 'active' : ''}
                  onClick={() => setSplitMode('single')}
                >
                  Single PDF
                </button>
                <button
                  type="button"
                  className={splitMode === 'individual' ? 'active' : ''}
                  onClick={() => setSplitMode('individual')}
                >
                  Individual files
                </button>
              </div>

              <div className="split-quick-row">
                <button type="button" onClick={applySelectedCardsToSplitRanges}>
                  Use Selected ({selectedItems.length})
                </button>
                <button type="button" onClick={() => applyChunkSplitRanges(1)}>
                  Every 1p
                </button>
                <button type="button" onClick={() => applyChunkSplitRanges(2)}>
                  Every 2p
                </button>
                <button type="button" onClick={() => applyChunkSplitRanges(5)}>
                  Every 5p
                </button>
              </div>

              <div className="range-list">
                {splitRanges.map((row, idx) => (
                  <div className="range-row" key={row.id}>
                    <span>From</span>
                    <input
                      type="number"
                      min={1}
                      max={Math.max(1, items.length)}
                      value={row.from}
                      onChange={(e) =>
                        setSplitRanges((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, from: Number(e.target.value) || 1 } : r))
                        )
                      }
                    />
                    <span>To</span>
                    <input
                      type="number"
                      min={1}
                      max={Math.max(1, items.length)}
                      value={row.to}
                      onChange={(e) =>
                        setSplitRanges((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, to: Number(e.target.value) || 1 } : r))
                        )
                      }
                    />
                    {idx > 0 && (
                      <button
                        type="button"
                        className="icon-button small"
                        aria-label="Remove range"
                        onClick={() =>
                          setSplitRanges((prev) => prev.filter((r) => r.id !== row.id))
                        }
                      >
                        <Icon name="close" size={13} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="soft-button"
                style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}
                onClick={() =>
                  setSplitRanges((prev) => [
                    ...prev,
                    { id: `r_${Date.now()}`, from: 1, to: Math.max(1, items.length) },
                  ])
                }
              >
                <Icon name="plus" size={14} /> Add page range
              </button>
            </div>
          )}

          {toolMode !== 'remove_bg' && items.length > 0 && (
            <div className="form-section compact-crop-row">
              <button
                type="button"
                className="soft-button"
                style={{ width: '100%', justifyContent: 'center' }}
                onClick={() => {
                  const target = activeTargets[0] ?? items[0];
                  const idx = items.findIndex((i) => i.id === target?.id);
                  if (idx >= 0) void openCropAt(idx);
                }}
              >
                <Icon name="crop" size={14} />{' '}
                {normalizeCropRect((activeTargets[0] ?? items[0])?.crop)
                  ? 'Edit Crop & Frame'
                  : 'Crop & Frame'}
              </button>
            </div>
          )}

          {toolMode === 'remove_bg' && (
            <>
              <div className="form-section bg-presets-section">
                <label>
                  Quick presets <span>1-click setup</span>
                </label>
                <div className="bg-quick-presets">
                  <button
                    type="button"
                    className={
                      bgColor.toUpperCase() === '#1E62B5' &&
                      imageFormat === 'JPG' &&
                      compressionEnabled &&
                      targetSizeUnit === 'KB' &&
                      Number(targetSizeValue) === 20
                        ? 'active'
                        : ''
                    }
                    onClick={() => applyIdPhotoPreset('passport_blue')}
                  >
                    Passport Blue · &lt;20 KB
                  </button>
                  <button
                    type="button"
                    className={
                      bgColor.toUpperCase() === '#FFFFFF' &&
                      imageFormat === 'JPG' &&
                      compressionEnabled &&
                      targetSizeUnit === 'KB' &&
                      Number(targetSizeValue) === 20
                        ? 'active'
                        : ''
                    }
                    onClick={() => applyIdPhotoPreset('white_id')}
                  >
                    White ID · &lt;20 KB
                  </button>
                  <button
                    type="button"
                    className={bgColor === 'transparent' && imageFormat === 'PNG' ? 'active' : ''}
                    onClick={() => applyIdPhotoPreset('transparent_png')}
                  >
                    Transparent PNG
                  </button>
                </div>
              </div>

              <div className="form-section bg-live-section">
                <div className="bg-live-header">
                  <label>Live output preview</label>
                  {primaryBgItem && (
                    <div className="bg-toggle-pills">
                      <button
                        type="button"
                        className={!showOriginalPreview ? 'active' : ''}
                        onClick={() => setShowOriginalPreview(false)}
                      >
                        Result
                      </button>
                      <button
                        type="button"
                        className={showOriginalPreview ? 'active' : ''}
                        onClick={() => setShowOriginalPreview(true)}
                      >
                        Original
                      </button>
                    </div>
                  )}
                </div>

                {primaryBgItem ? (
                  <>
                    <div
                      className={`bg-live-stage ${
                        bgColor === 'transparent' && !showOriginalPreview ? 'checker' : ''
                      }`}
                    >
                      {showOriginalPreview ? (
                        <img
                          src={primaryBgItem.thumbnailUrl}
                          alt="Original preview"
                        />
                      ) : liveBgPreview?.url ? (
                        <img
                          src={liveBgPreview.url}
                          alt="Background removal output preview"
                        />
                      ) : (
                        <span className="bg-live-placeholder">
                          {liveBgPreview?.error
                            ? liveBgPreview.error
                            : 'Preparing live cutout…'}
                        </span>
                      )}
                      {liveBgLoading && !showOriginalPreview && (
                        <div className="bg-live-busy">
                          <span className="spinner" /> Updating…
                        </div>
                      )}
                    </div>
                    <div className="bg-live-stats">
                      <span>
                        {liveBgPreview?.formatLabel || imageFormat}
                        {liveBgPreview?.outWidth && liveBgPreview?.outHeight
                          ? ` · ${liveBgPreview.outWidth}×${liveBgPreview.outHeight} px`
                          : ''}
                        {liveBgPreview?.estimatedBytes
                          ? ` · ~${formatBytes(liveBgPreview.estimatedBytes)}`
                          : activeCompressionCap
                            ? ` · Cap ${formatBytes(activeCompressionCap)}`
                            : ''}
                      </span>
                      {activeTargets.length > 1 && <small>Card 1 of {activeTargets.length}</small>}
                    </div>
                    <div className="bg-live-actions">
                      <button
                        type="button"
                        className="soft-button"
                        onClick={() => {
                          const idx = items.findIndex((i) => i.id === primaryBgItem.id);
                          if (idx >= 0) void openCropAt(idx);
                        }}
                      >
                        <Icon name="crop" size={13} />{' '}
                        {normalizeCropRect(primaryBgItem.crop) ? 'Edit Crop' : 'Crop Photo'}
                      </button>
                      {normalizeCropRect(primaryBgItem.crop) && (
                        <button
                          type="button"
                          className="soft-button"
                          title="Reset crop to full image"
                          onClick={() => void handleResetPrimaryCrop()}
                        >
                          <Icon name="undo" size={13} /> Reset
                        </button>
                      )}
                      <button
                        type="button"
                        className="soft-button"
                        disabled={processing}
                        onClick={() => void handlePreviewRemoveBg()}
                      >
                        <Icon name="eye" size={13} /> Expand
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="bg-hint">
                    Load a photo to see a live preview of your cutout, background color, and size before downloading.
                  </p>
                )}
              </div>

              <div className="form-section">
                <label>
                  1. Original background <span>Watermark off</span>
                </label>
                <div className="split-mode-toggle" style={{ marginBottom: bgRemovalMode === 'solid_color' ? 10 : 0 }}>
                  <button
                    type="button"
                    className={bgRemovalMode === 'ai' ? 'active' : ''}
                    onClick={() => setBgRemovalMode('ai')}
                  >
                    Any Photo (Auto AI)
                  </button>
                  <button
                    type="button"
                    className={bgRemovalMode === 'solid_color' ? 'active' : ''}
                    onClick={() => setBgRemovalMode('solid_color')}
                  >
                    Plain / White BG (Fast)
                  </button>
                </div>
                {bgRemovalMode === 'solid_color' ? (
                  <div className="tolerance-row">
                    <div>
                      <span>Edge cleanup</span>
                      <b>{bgTolerance}</b>
                    </div>
                    <input
                      type="range"
                      min={10}
                      max={80}
                      value={bgTolerance}
                      aria-label="Solid background edge cleanup"
                      onChange={(e) => setBgTolerance(Number(e.target.value))}
                    />
                  </div>
                ) : (
                  <p className="bg-hint">
                    Cuts out rooms, outdoor scenes, or plain walls locally using U2-Netp. Zero uploads.
                  </p>
                )}
              </div>

              <div className="form-section">
                <label>
                  2. New background color{' '}
                  <span>{bgColor === 'transparent' ? 'None (Alpha)' : bgColor.toUpperCase()}</span>
                </label>
                <div className="bg-named-grid">
                  {BG_COLOR_PRESETS.map((preset) => {
                    const isActive = bgColor.toLowerCase() === preset.value.toLowerCase();
                    return (
                      <button
                        type="button"
                        key={preset.id}
                        className={`bg-named-tile ${isActive ? 'active' : ''}`}
                        title={preset.label}
                        onClick={() => {
                          handleSelectBgColor(preset.value);
                          setShowOriginalPreview(false);
                        }}
                      >
                        <span
                          className={`bg-chip ${preset.value === 'transparent' ? 'checker' : ''}`}
                          style={preset.value === 'transparent' ? undefined : { background: preset.value }}
                        />
                        <small>{preset.shortLabel}</small>
                      </button>
                    );
                  })}
                  <label className="bg-named-tile custom-picker-tile" title="Pick custom color">
                    <input
                      type="color"
                      value={bgColor === 'transparent' ? '#1E62B5' : bgColor}
                      aria-label="Custom background color"
                      onChange={(e) => {
                        handleSelectBgColor(e.target.value.toUpperCase());
                        setShowOriginalPreview(false);
                      }}
                    />
                    <span
                      className="bg-chip"
                      style={{
                        background:
                          bgColor === 'transparent'
                            ? 'conic-gradient(#e65c5c, #e6c65c, #5cc48c, #5c8de6, #c65ce6, #e65c5c)'
                            : bgColor,
                      }}
                    />
                    <small>Custom</small>
                  </label>
                </div>
              </div>

              <div className="form-section">
                <label>
                  3. Format{' '}
                  <span>
                    {bgColor === 'transparent' && (imageFormat === 'JPG' || imageFormat === 'BMP')
                      ? 'White fill used'
                      : 'All 5 formats'}
                  </span>
                </label>
                <div
                  className="format-options"
                  style={{ gridTemplateColumns: 'repeat(5, 1fr)' }}
                >
                  {ALL_IMAGE_FORMATS.map((fmt) => (
                    <button
                      type="button"
                      key={fmt}
                      className={imageFormat === fmt ? 'active' : ''}
                      onClick={() => {
                        setImageFormat(fmt);
                        if ((fmt === 'JPG' || fmt === 'BMP') && bgColor === 'transparent') {
                          setBgColor('#FFFFFF');
                        }
                      }}
                    >
                      {fmt}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {toolMode === 'ocr' && (
            <div className="form-section">
              <label>
                OCR output <span>Watermark excluded</span>
              </label>
              <div className="split-mode-toggle" style={{ marginBottom: 0 }}>
                <button
                  type="button"
                  className={ocrMode === 'searchable_pdf' ? 'active' : ''}
                  onClick={() => setOcrMode('searchable_pdf')}
                >
                  Searchable PDF
                </button>
                <button
                  type="button"
                  className={ocrMode === 'text_file' ? 'active' : ''}
                  onClick={() => setOcrMode('text_file')}
                >
                  Plain Text (.txt)
                </button>
              </div>
            </div>
          )}

          <div className="form-section compression-card">
            <div className="section-row">
              <div>
                <label>File size limit</label>
                <p>One-click cap · auto-resizes to stay sharp</p>
              </div>
              <button
                type="button"
                className={`switch ${compressionEnabled ? 'on' : ''}`}
                aria-label="Toggle file size limit"
                onClick={() => setCompressionEnabled((v) => !v)}
              >
                <span />
              </button>
            </div>
            <div className="size-preset-row" role="group" aria-label="Target size presets">
              {SIZE_PRESETS_KB.map((kb) => {
                const isActive =
                  compressionEnabled && targetSizeUnit === 'KB' && Number(targetSizeValue) === kb;
                return (
                  <button
                    type="button"
                    key={kb}
                    className={isActive ? 'active' : ''}
                    onClick={() => handleSelectSizePreset(kb)}
                  >
                    &lt; {kb} KB
                  </button>
                );
              })}
            </div>
            {compressionEnabled && (
              <>
                <div className="target-input-row">
                  <input
                    type="number"
                    min="1"
                    step="any"
                    value={targetSizeValue}
                    onChange={(e) => setTargetSizeValue(e.target.value)}
                    aria-label="Target file size"
                  />
                  <select
                    value={targetSizeUnit}
                    onChange={(e) => setTargetSizeUnit(e.target.value as 'KB' | 'MB')}
                  >
                    <option value="KB">KB</option>
                    <option value="MB">MB</option>
                  </select>
                </div>
                {compressionEstimate ? (
                  <>
                    <div className="size-row">
                      <span>Estimated output</span>
                      <b>
                        {formatBytes(compressionEstimate.estimatedBytes)}{' '}
                        <small>−{compressionEstimate.reductionPercent}%</small>
                      </b>
                    </div>
                    <div className="reduction-bar">
                      <i
                        style={{
                          width: `${Math.max(12, Math.min(95, 100 - compressionEstimate.reductionPercent))}%`,
                        }}
                      />
                    </div>
                    <div className="quality">
                      <Icon name="spark" size={14} />
                      <span>Suggested quality ~{compressionEstimate.suggestedQuality}%</span>
                      <small>{formatBytes(totalEstimatedInputBytes)} now</small>
                    </div>
                  </>
                ) : toolMode === 'remove_bg' && targetCompressionBytes > 0 ? (
                  <p className="bg-hint" style={{ marginTop: 8 }}>
                    Size cap active · export will stay under {formatBytes(targetCompressionBytes)}.
                  </p>
                ) : (
                  <p className="compression-warn">
                    Set target at least 10% smaller than {formatBytes(totalEstimatedInputBytes || 1024)}.
                  </p>
                )}
                {toolMode !== 'remove_bg' && (
                  <button
                    type="button"
                    className="soft-button"
                    disabled={items.length === 0 || processing || !compressionEstimate}
                    style={{ width: '100%', justifyContent: 'center', marginTop: 10 }}
                    onClick={() => void handleDirectCompress()}
                  >
                    <Icon name="compress" size={14} /> Compress &amp; Save ({activeTargets.length})
                  </button>
                )}
              </>
            )}
          </div>

          <div className="form-section compact">
            <button
              type="button"
              className="setting-row"
              onClick={() =>
                void persistSettings({
                  ...settings,
                  watermarkEnabled: !settings.watermarkEnabled,
                })
              }
            >
              <span>
                <Icon name="wand" size={16} />
                <b>Watermark</b>
              </span>
              <small className={toolMode === 'remove_bg' || toolMode === 'ocr' ? '' : settings.watermarkEnabled ? 'safe' : ''}>
                {toolMode === 'remove_bg' || toolMode === 'ocr'
                  ? 'Excluded'
                  : settings.watermarkEnabled
                    ? 'On'
                    : 'Off'}
              </small>
              <Icon name="chevron" size={14} />
            </button>
            <button
              type="button"
              className="setting-row"
              onClick={() =>
                void persistSettings({
                  ...settings,
                  metadataAction: settings.metadataAction === 'keep' ? 'strip' : 'keep',
                })
              }
            >
              <span>
                <Icon name="file" size={16} />
                <b>Metadata</b>
              </span>
              <small className="safe">
                <Icon name="check" size={11} /> {settings.metadataAction === 'strip' ? 'Strip' : 'Keep'}
              </small>
              <Icon name="chevron" size={14} />
            </button>
          </div>

          <div className="export-area">
            <div className="export-summary">
              <span>
                {activeTargets.length} of {items.length} card{items.length === 1 ? '' : 's'} ·{' '}
                {toolMode === 'pdf_to_image' || toolMode === 'batch_convert' || toolMode === 'remove_bg'
                  ? imageFormat
                  : toolMode === 'ocr' && ocrMode === 'text_file'
                    ? 'TXT'
                    : 'PDF'}
              </span>
              <b>{items.length > 0 ? formatBytes(totalEstimatedInputBytes) : 'Ready'}</b>
            </div>
            {processing && (
              <div className="progress-track">
                <div style={{ width: `${Math.max(8, progressPct)}%` }} />
              </div>
            )}
            <button
              type="button"
              disabled={items.length === 0 || processing}
              className={`export-button ${processing ? 'loading' : ''}`}
              onClick={() => void handleExecuteExport()}
            >
              {processing ? (
                <>
                  <span className="spinner" /> {progressLabel || 'Processing locally…'}
                </>
              ) : (
                <>
                  <span>{exportButtonLabel}</span>
                  <Icon name="arrow" size={17} />
                </>
              )}
            </button>
            <p>
              <Icon name="lock" size={11} />{' '}
              {isDesktop ? 'Processed offline on your PC' : 'Processed privately in your browser'}
            </p>
          </div>
        </aside>
      </section>

      {cropState && (
        <CropModal
          title={cropState.title}
          imageUrl={cropState.imageUrl}
          initialCrop={cropState.initialCrop}
          totalTargetCount={activeTargets.length}
          onApply={(crop, applyToAll) => void handleApplyCrop(crop, applyToAll)}
          onClose={() => setCropState(null)}
        />
      )}

      {previewState && (
        <PreviewModal
          title={previewState.title}
          imageUrl={previewState.imageUrl}
          pageNumber={previewState.index + 1}
          totalPages={items.length}
          onClose={() => setPreviewState(null)}
          onPrev={() =>
            void openPreviewAt((previewState.index - 1 + items.length) % items.length)
          }
          onNext={() => void openPreviewAt((previewState.index + 1) % items.length)}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          settings={settings}
          isDesktop={isDesktop}
          onPickDirectory={desktopApi ? () => desktopApi.pick_output_directory() : undefined}
          onSave={(next) => {
            void persistSettings(next);
            setDpiOption(
              next.dpi === 'screen' ? '72' : next.dpi === 'custom' ? String(next.customDpi) : '300'
            );
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {downloadOpen && (
        <DownloadDesktopModal
          onClose={() => setDownloadOpen(false)}
          onOpenExternal={desktopApi ? (url) => void desktopApi.open_external_url(url) : undefined}
        />
      )}

      {legalTab && (
        <LegalModal
          activeTab={legalTab}
          isDesktop={isDesktop}
          onSelectTab={openLegalModal}
          onClearAllLocalData={() => void handleClearAllLocalData()}
          onOpenExternal={desktopApi ? (url) => void desktopApi.open_external_url(url) : undefined}
          onClose={closeLegalModal}
        />
      )}

      <ToastStack
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
        onOpenFolder={desktopApi ? (p) => void desktopApi.open_path(p) : undefined}
      />
    </main>
  );
}
