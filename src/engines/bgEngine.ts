import JSZip from 'jszip';
import type { BgRemovalMode, ImageOutputFormat, StoryboardItem } from '../types';
import { getFileStem, normalizeCropRect } from './adapter';
import {
  canvasToBlob,
  compressCanvasToTarget,
  drawCanvasWatermark,
  renderItemToCanvas,
} from './webEngine';

// Pinned exact CDN version matching package.json dependency onnxruntime-web@1.21.0
export const ORT_WASM_CDN_PREFIX = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/';
export const U2NETP_MODEL_URL = '/models/u2netp.onnx';

export interface BgColorPreset {
  id: string;
  label: string;
  shortLabel: string;
  value: string; // 'transparent' or '#RRGGBB'
}

export const BG_COLOR_PRESETS: BgColorPreset[] = [
  { id: 'transparent', label: 'Transparent', shortLabel: 'None', value: 'transparent' },
  { id: 'passport_blue', label: 'Passport Blue', shortLabel: 'Passport', value: '#1E62B5' },
  { id: 'royal_blue', label: 'ID Deep Blue', shortLabel: 'Deep Blue', value: '#005BBB' },
  { id: 'sky_blue', label: 'Sky Blue', shortLabel: 'Sky', value: '#D6EBFF' },
  { id: 'white', label: 'Pure White', shortLabel: 'White', value: '#FFFFFF' },
  { id: 'light_grey', label: 'Light Grey', shortLabel: 'Grey', value: '#E8ECEF' },
  { id: 'slate', label: 'Studio Slate', shortLabel: 'Slate', value: '#252C36' },
];

const AI_INPUT_SIZE = 320;
const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const;
const IMAGENET_STD = [0.229, 0.224, 0.225] as const;

type OrtModule = typeof import('onnxruntime-common');
type OrtSession = import('onnxruntime-common').InferenceSession;

let ortModulePromise: Promise<OrtModule> | null = null;
let ortSessionPromise: Promise<OrtSession> | null = null;

async function getOrtSession(onProgress?: (pct: number, msg: string) => void): Promise<{
  ort: OrtModule;
  session: OrtSession;
}> {
  if (!ortModulePromise) {
    ortModulePromise = import('onnxruntime-web/wasm').then((mod) => {
      mod.env.wasm.wasmPaths = ORT_WASM_CDN_PREFIX;
      // Single-threaded WASM avoids requiring COOP/COEP SharedArrayBuffer headers
      mod.env.wasm.numThreads = 1;
      return mod;
    });
  }
  const ort = await ortModulePromise;

  if (!ortSessionPromise) {
    onProgress?.(12, 'Loading local U2-Netp segmentation model…');
    ortSessionPromise = ort.InferenceSession.create(U2NETP_MODEL_URL, {
      executionProviders: ['wasm'],
    }).catch((err: unknown) => {
      ortSessionPromise = null;
      throw err;
    });
  }
  const session = await ortSessionPromise;
  return { ort, session };
}

export function parseBgColorHex(bgColor: string): [number, number, number] | null {
  const raw = String(bgColor || 'transparent').trim();
  if (!raw || raw.toLowerCase() === 'transparent' || raw.toLowerCase() === 'none') {
    return null;
  }
  const match = raw.match(/^#?([0-9a-fA-F]{6})$/);
  if (!match) {
    throw new Error(`Invalid background color "${raw}". Expected "transparent" or "#RRGGBB".`);
  }
  const hex = match[1];
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

function medianOfSorted(vals: number[]): number {
  if (vals.length === 0) return 255;
  vals.sort((a, b) => a - b);
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 === 0 ? (vals[mid - 1] + vals[mid]) / 2 : vals[mid];
}

function sampleBorderMedianRgb(data: Uint8ClampedArray, width: number, height: number): [number, number, number] {
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const ring = Math.min(2, width, height);

  const pushPx = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    rs.push(data[idx]);
    gs.push(data[idx + 1]);
    bs.push(data[idx + 2]);
  };

  for (let y = 0; y < ring; y++) {
    for (let x = 0; x < width; x++) pushPx(x, y);
  }
  for (let y = Math.max(ring, height - ring); y < height; y++) {
    for (let x = 0; x < width; x++) pushPx(x, y);
  }
  for (let y = ring; y < height - ring; y++) {
    for (let x = 0; x < ring; x++) pushPx(x, y);
    for (let x = Math.max(ring, width - ring); x < width; x++) pushPx(x, y);
  }

  return [medianOfSorted(rs), medianOfSorted(gs), medianOfSorted(bs)];
}

/**
 * Computes a border-seeded flood-fill alpha matte for plain/white/solid backgrounds.
 * Exported for pure unit testing without requiring a WebGL/ONNX runtime.
 */
export function computeSolidBgAlphaMask(
  rgbaData: Uint8ClampedArray,
  width: number,
  height: number,
  tolerance = 32
): Uint8Array {
  const total = width * height;
  const alpha = new Uint8Array(total);
  alpha.fill(255);
  if (total === 0) return alpha;

  const tol = Math.max(5, Math.min(100, Math.round(tolerance)));
  const lo = tol * 0.55;
  const hi = tol * 1.45;
  const invSpan = 1 / Math.max(1, hi - lo);

  const [bgR, bgG, bgB] = sampleBorderMedianRgb(rgbaData, width, height);
  const dists = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const p = i * 4;
    const dr = rgbaData[p] - bgR;
    const dg = rgbaData[p + 1] - bgG;
    const db = rgbaData[p + 2] - bgB;
    dists[i] = Math.sqrt(dr * dr + dg * dg + db * db);
  }

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const enqueueIfBg = (x: number, y: number) => {
    const idx = y * width + x;
    if (visited[idx] === 0 && dists[idx] <= hi) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueueIfBg(x, 0);
    if (height > 1) enqueueIfBg(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueueIfBg(0, y);
    if (width > 1) enqueueIfBg(width - 1, y);
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % width;
    const y = (idx - x) / width;
    if (y > 0) {
      const n = idx - width;
      if (visited[n] === 0 && dists[n] <= hi) {
        visited[n] = 1;
        queue[tail++] = n;
      }
    }
    if (y + 1 < height) {
      const n = idx + width;
      if (visited[n] === 0 && dists[n] <= hi) {
        visited[n] = 1;
        queue[tail++] = n;
      }
    }
    if (x > 0) {
      const n = idx - 1;
      if (visited[n] === 0 && dists[n] <= hi) {
        visited[n] = 1;
        queue[tail++] = n;
      }
    }
    if (x + 1 < width) {
      const n = idx + 1;
      if (visited[n] === 0 && dists[n] <= hi) {
        visited[n] = 1;
        queue[tail++] = n;
      }
    }
  }

  // Dilate connected background mask by 1px to soften the outer foreground boundary
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      let inZone = visited[idx] === 1;
      if (!inZone) {
        if (y > 0 && visited[idx - width] === 1) inZone = true;
        else if (y + 1 < height && visited[idx + width] === 1) inZone = true;
        else if (x > 0 && visited[idx - 1] === 1) inZone = true;
        else if (x + 1 < width && visited[idx + 1] === 1) inZone = true;
      }
      if (inZone) {
        const t = Math.max(0, Math.min(1, (dists[idx] - lo) * invSpan));
        alpha[idx] = Math.round(t * 255);
      }
    }
  }

  return alpha;
}

/**
 * Decontaminates edge color spill and composites an RGBA pixel buffer onto transparent or #RRGGBB.
 */
export function compositeCutoutBuffer(
  srcRgba: Uint8ClampedArray,
  alphaMask: Uint8Array,
  width: number,
  height: number,
  bgColor: string
): Uint8ClampedArray {
  const total = width * height;
  const out = new Uint8ClampedArray(total * 4);
  const fillRgb = parseBgColorHex(bgColor);

  // Estimate original background RGB from fully transparent pixels (or border fallback)
  const bgRs: number[] = [];
  const bgGs: number[] = [];
  const bgBs: number[] = [];
  const step = Math.max(1, Math.floor(total / 4000));
  for (let i = 0; i < total; i += step) {
    if (alphaMask[i] < 20) {
      const p = i * 4;
      bgRs.push(srcRgba[p]);
      bgGs.push(srcRgba[p + 1]);
      bgBs.push(srcRgba[p + 2]);
    }
  }
  const [oldBgR, oldBgG, oldBgB] =
    bgRs.length >= 16
      ? [medianOfSorted(bgRs), medianOfSorted(bgGs), medianOfSorted(bgBs)]
      : sampleBorderMedianRgb(srcRgba, width, height);

  for (let i = 0; i < total; i++) {
    const p = i * 4;
    const aU8 = alphaMask[i];
    const a = aU8 / 255;

    let fgR = srcRgba[p];
    let fgG = srcRgba[p + 1];
    let fgB = srcRgba[p + 2];

    // Spill decontamination along semi-transparent edges
    if (aU8 > 12 && aU8 < 242) {
      const denom = Math.max(a, 0.25);
      fgR = Math.max(0, Math.min(255, (fgR - (1 - a) * oldBgR) / denom));
      fgG = Math.max(0, Math.min(255, (fgG - (1 - a) * oldBgG) / denom));
      fgB = Math.max(0, Math.min(255, (fgB - (1 - a) * oldBgB) / denom));
    }

    if (fillRgb === null) {
      out[p] = Math.round(fgR);
      out[p + 1] = Math.round(fgG);
      out[p + 2] = Math.round(fgB);
      out[p + 3] = aU8;
    } else {
      out[p] = Math.round(fgR * a + fillRgb[0] * (1 - a));
      out[p + 1] = Math.round(fgG * a + fillRgb[1] * (1 - a));
      out[p + 2] = Math.round(fgB * a + fillRgb[2] * (1 - a));
      out[p + 3] = 255;
    }
  }

  return out;
}

async function predictAiAlphaMask(
  srcCanvas: HTMLCanvasElement,
  onProgress?: (pct: number, msg: string) => void
): Promise<Uint8Array> {
  const { ort, session } = await getOrtSession(onProgress);
  onProgress?.(40, 'Running local AI cutout…');

  const inputCanvas = document.createElement('canvas');
  inputCanvas.width = AI_INPUT_SIZE;
  inputCanvas.height = AI_INPUT_SIZE;
  const ictx = inputCanvas.getContext('2d');
  if (!ictx) throw new Error('Canvas 2D context unavailable.');
  ictx.imageSmoothingEnabled = true;
  ictx.imageSmoothingQuality = 'high';
  ictx.drawImage(srcCanvas, 0, 0, AI_INPUT_SIZE, AI_INPUT_SIZE);
  const { data } = ictx.getImageData(0, 0, AI_INPUT_SIZE, AI_INPUT_SIZE);

  const hw = AI_INPUT_SIZE * AI_INPUT_SIZE;
  const tensorData = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i++) {
    const p = i * 4;
    tensorData[i] = (data[p] / 255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
    tensorData[hw + i] = (data[p + 1] / 255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
    tensorData[2 * hw + i] = (data[p + 2] / 255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
  }

  const inputTensor = new ort.Tensor('float32', tensorData, [1, 3, AI_INPUT_SIZE, AI_INPUT_SIZE]);
  const inputName = session.inputNames[0];
  const outputs = await session.run({ [inputName]: inputTensor });
  const outputTensor = outputs[session.outputNames[0]];
  const rawPred = outputTensor.data as Float32Array;

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < hw; i++) {
    const v = rawPred[i];
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const range = Math.max(1e-6, maxVal - minVal);

  const smallMaskCanvas = document.createElement('canvas');
  smallMaskCanvas.width = AI_INPUT_SIZE;
  smallMaskCanvas.height = AI_INPUT_SIZE;
  const sctx = smallMaskCanvas.getContext('2d');
  if (!sctx) throw new Error('Canvas 2D context unavailable.');
  const smallMaskImg = sctx.createImageData(AI_INPUT_SIZE, AI_INPUT_SIZE);
  for (let i = 0; i < hw; i++) {
    const norm = (rawPred[i] - minVal) / range;
    const stretched = Math.max(0, Math.min(1, (norm - 0.06) / 0.88));
    const v = Math.round(stretched * 255);
    const p = i * 4;
    smallMaskImg.data[p] = v;
    smallMaskImg.data[p + 1] = v;
    smallMaskImg.data[p + 2] = v;
    smallMaskImg.data[p + 3] = 255;
  }
  sctx.putImageData(smallMaskImg, 0, 0);

  const fullMaskCanvas = document.createElement('canvas');
  fullMaskCanvas.width = srcCanvas.width;
  fullMaskCanvas.height = srcCanvas.height;
  const fctx = fullMaskCanvas.getContext('2d');
  if (!fctx) throw new Error('Canvas 2D context unavailable.');
  fctx.imageSmoothingEnabled = true;
  fctx.imageSmoothingQuality = 'high';
  fctx.drawImage(smallMaskCanvas, 0, 0, srcCanvas.width, srcCanvas.height);

  const fullData = fctx.getImageData(0, 0, srcCanvas.width, srcCanvas.height).data;
  const alpha = new Uint8Array(srcCanvas.width * srcCanvas.height);
  for (let i = 0; i < alpha.length; i++) {
    alpha[i] = fullData[i * 4];
  }
  return alpha;
}

async function processCanvasBackground(
  srcCanvas: HTMLCanvasElement,
  removalMode: BgRemovalMode,
  bgColor: string,
  tolerance: number,
  onProgress?: (pct: number, msg: string) => void
): Promise<HTMLCanvasElement> {
  const ctx = srcCanvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  const srcImg = ctx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);

  const alphaMask =
    removalMode === 'solid_color'
      ? computeSolidBgAlphaMask(srcImg.data, srcCanvas.width, srcCanvas.height, tolerance)
      : await predictAiAlphaMask(srcCanvas, onProgress);

  const outData = compositeCutoutBuffer(
    srcImg.data,
    alphaMask,
    srcCanvas.width,
    srcCanvas.height,
    bgColor
  );

  const outCanvas = document.createElement('canvas');
  outCanvas.width = srcCanvas.width;
  outCanvas.height = srcCanvas.height;
  const octx = outCanvas.getContext('2d');
  if (!octx) throw new Error('Canvas 2D context unavailable.');
  octx.putImageData(new ImageData(new Uint8ClampedArray(outData), srcCanvas.width, srcCanvas.height), 0, 0);
  return outCanvas;
}

interface CachedCutoutMatte {
  key: string;
  width: number;
  height: number;
  srcRgba: Uint8ClampedArray;
  alphaMask: Uint8Array;
}

let cachedPreviewMatte: CachedCutoutMatte | null = null;

function buildPreviewCacheKey(
  item: StoryboardItem,
  removalMode: BgRemovalMode,
  tolerance: number
): string {
  const norm = normalizeCropRect(item.crop);
  const cropKey = norm
    ? `${norm.x.toFixed(4)}_${norm.y.toFixed(4)}_${norm.width.toFixed(4)}_${norm.height.toFixed(4)}`
    : 'full';
  return `${item.id}:${cropKey}:${removalMode}:${removalMode === 'solid_color' ? tolerance : 'ai'}`;
}

export async function renderLiveWebBgPreview(
  item: StoryboardItem,
  options: {
    removalMode: BgRemovalMode;
    bgColor: string;
    tolerance: number;
    format: ImageOutputFormat;
    compressionBytes: number | null;
  },
  onProgress?: (pct: number, msg: string) => void
): Promise<{
  previewUrl: string;
  outWidth: number;
  outHeight: number;
  estimatedBytes: number;
  formatLabel: string;
}> {
  const key = buildPreviewCacheKey(item, options.removalMode, options.tolerance);
  if (!cachedPreviewMatte || cachedPreviewMatte.key !== key) {
    const rawCanvas = await renderItemToCanvas(item, 200);
    const maxDim = 960;
    let workCanvas = rawCanvas;
    if (Math.max(rawCanvas.width, rawCanvas.height) > maxDim) {
      const ratio = maxDim / Math.max(rawCanvas.width, rawCanvas.height);
      workCanvas = document.createElement('canvas');
      workCanvas.width = Math.max(1, Math.round(rawCanvas.width * ratio));
      workCanvas.height = Math.max(1, Math.round(rawCanvas.height * ratio));
      const wctx = workCanvas.getContext('2d');
      if (wctx) {
        wctx.imageSmoothingEnabled = true;
        wctx.imageSmoothingQuality = 'high';
        wctx.drawImage(rawCanvas, 0, 0, workCanvas.width, workCanvas.height);
      }
    }
    const ctx = workCanvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    const srcImg = ctx.getImageData(0, 0, workCanvas.width, workCanvas.height);
    const alphaMask =
      options.removalMode === 'solid_color'
        ? computeSolidBgAlphaMask(srcImg.data, workCanvas.width, workCanvas.height, options.tolerance)
        : await predictAiAlphaMask(workCanvas, onProgress);
    cachedPreviewMatte = {
      key,
      width: workCanvas.width,
      height: workCanvas.height,
      srcRgba: new Uint8ClampedArray(srcImg.data),
      alphaMask,
    };
  }

  const isTransparent = parseBgColorHex(options.bgColor) === null;
  const effectiveBg =
    isTransparent && (options.format === 'JPG' || options.format === 'BMP')
      ? '#FFFFFF'
      : options.bgColor;

  const outData = compositeCutoutBuffer(
    cachedPreviewMatte.srcRgba,
    cachedPreviewMatte.alphaMask,
    cachedPreviewMatte.width,
    cachedPreviewMatte.height,
    effectiveBg
  );
  const outCanvas = document.createElement('canvas');
  outCanvas.width = cachedPreviewMatte.width;
  outCanvas.height = cachedPreviewMatte.height;
  const octx = outCanvas.getContext('2d');
  if (!octx) throw new Error('Canvas 2D context unavailable.');
  octx.putImageData(
    new ImageData(new Uint8ClampedArray(outData), outCanvas.width, outCanvas.height),
    0,
    0
  );

  // Measure real final output size & dimensions after format + size-cap compression
  const encoded =
    options.compressionBytes && options.compressionBytes > 0
      ? await compressCanvasToTarget(outCanvas, options.format, options.compressionBytes)
      : await canvasToBlob(outCanvas, options.format, 0.92);

  // Decode exact final pixel size when compressed (may have scaled down for < 20 KB)
  let outWidth = outCanvas.width;
  let outHeight = outCanvas.height;
  try {
    const bmp = await createImageBitmap(encoded.blob);
    outWidth = bmp.width;
    outHeight = bmp.height;
    bmp.close();
  } catch {
    // fallback to canvas dimensions for BMP/TIFF if browser cannot decode
  }

  return {
    previewUrl: outCanvas.toDataURL('image/png'),
    outWidth,
    outHeight,
    estimatedBytes: encoded.blob.size,
    formatLabel: encoded.ext.toUpperCase(),
  };
}

export async function previewWebRemoveBg(
  item: StoryboardItem,
  removalMode: BgRemovalMode,
  bgColor: string,
  tolerance = 32,
  onProgress?: (pct: number, msg: string) => void
): Promise<string> {
  const rawCanvas = await renderItemToCanvas(item, 150);
  const maxDim = 960;
  let workCanvas = rawCanvas;
  if (Math.max(rawCanvas.width, rawCanvas.height) > maxDim) {
    const ratio = maxDim / Math.max(rawCanvas.width, rawCanvas.height);
    workCanvas = document.createElement('canvas');
    workCanvas.width = Math.max(1, Math.round(rawCanvas.width * ratio));
    workCanvas.height = Math.max(1, Math.round(rawCanvas.height * ratio));
    const wctx = workCanvas.getContext('2d');
    if (wctx) {
      wctx.imageSmoothingEnabled = true;
      wctx.imageSmoothingQuality = 'high';
      wctx.drawImage(rawCanvas, 0, 0, workCanvas.width, workCanvas.height);
    }
  }
  const resultCanvas = await processCanvasBackground(
    workCanvas,
    removalMode,
    bgColor,
    tolerance,
    onProgress
  );
  return resultCanvas.toDataURL('image/png');
}

export async function exportWebRemoveBg(
  items: StoryboardItem[],
  options: {
    removalMode: BgRemovalMode;
    bgColor: string;
    tolerance?: number;
    format: ImageOutputFormat;
    dpi?: number;
    compressionBytes: number | null;
    watermarkEnabled?: boolean;
  },
  onProgress?: (pct: number, msg: string) => void
): Promise<{ fileName: string; blob: Blob; mimeType: string }> {
  if (items.length === 0) throw new Error('Load an image or PDF page to remove its background.');

  const selected = items.filter((i) => i.selected);
  const targets = selected.length > 0 ? selected : items;
  const tol = options.tolerance ?? 32;
  const dpi = options.dpi ?? 300;
  const watermarkEnabled = options.watermarkEnabled ?? false;

  // JPEG / BMP cannot preserve alpha transparency; fall back to solid white cleanly
  const isTransparent = parseBgColorHex(options.bgColor) === null;
  const effectiveBg =
    isTransparent && (options.format === 'JPG' || options.format === 'BMP')
      ? '#FFFFFF'
      : options.bgColor;

  const outputs: Array<{ name: string; blob: Blob; mime: string }> = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < targets.length; i++) {
    const item = targets[i];
    onProgress?.(
      Math.round(5 + (i / targets.length) * 80),
      `Removing background (${i + 1} of ${targets.length})…`
    );
    const srcCanvas = await renderItemToCanvas(item, dpi);
    const outCanvas = await processCanvasBackground(
      srcCanvas,
      options.removalMode,
      effectiveBg,
      tol,
      onProgress
    );
    if (watermarkEnabled) drawCanvasWatermark(outCanvas);

    const { blob, ext, mime } =
      options.compressionBytes && options.compressionBytes > 0
        ? await compressCanvasToTarget(outCanvas, options.format, options.compressionBytes)
        : await canvasToBlob(outCanvas, options.format, 0.92);

    const stem = getFileStem(item.fileName);
    const base = item.kind === 'pdf' ? `${stem}_page${item.pageIndex + 1}_nobg` : `${stem}_nobg`;
    let candidate = `${base}.${ext}`;
    let c = 1;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${c++}.${ext}`;
    }
    usedNames.add(candidate);
    outputs.push({ name: candidate, blob, mime });
  }

  if (outputs.length === 1) {
    return { fileName: outputs[0].name, blob: outputs[0].blob, mimeType: outputs[0].mime };
  }

  onProgress?.(95, 'Packaging ZIP archive…');
  const zip = new JSZip();
  outputs.forEach((o) => zip.file(o.name, o.blob));
  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const firstStem = getFileStem(targets[0].fileName);
  return {
    fileName: `${firstStem}_nobg_${outputs.length}_files.zip`,
    blob: zipBlob,
    mimeType: 'application/zip',
  };
}
