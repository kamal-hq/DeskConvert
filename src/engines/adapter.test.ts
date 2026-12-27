import { describe, expect, it } from 'vitest';
import {
  WEB_MAX_CANVAS_PIXELS,
  WEB_MAX_FILE_BYTES,
  WEB_MAX_SESSION_BYTES,
  analyzeCompressionTarget,
  computeCenteredAspectCrop,
  cropPixelBounds,
  expandRangesToZeroBasedIndices,
  formatBytes,
  getFileStem,
  isImageName,
  isPdfName,
  isSupportedFileName,
  normalizeCropRect,
  normalizePageRanges,
  validateCanvasDimensions,
  validateWebFileLimits,
} from './adapter';

import {
  computeSolidBgAlphaMask,
  compositeCutoutBuffer,
  parseBgColorHex,
} from './bgEngine';

describe('background removal engine helpers', () => {
  it('parses transparent and hex background colors safely', () => {
    expect(parseBgColorHex('transparent')).toBeNull();
    expect(parseBgColorHex('#1E62B5')).toEqual([30, 98, 181]);
    expect(parseBgColorHex('FFFFFF')).toEqual([255, 255, 255]);
    expect(() => parseBgColorHex('not-a-color')).toThrow(/invalid background color/i);
  });

  it('replaces outer white background with passport blue while preserving enclosed white interior', () => {
    const w = 12;
    const h = 12;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      src[p] = 255;
      src[p + 1] = 255;
      src[p + 2] = 255;
      src[p + 3] = 255;
    }
    // Draw dark frame (subject jacket) from (3,3) to (8,8) with enclosed white pixel at (5,5)-(6,6)
    for (let y = 3; y <= 8; y++) {
      for (let x = 3; x <= 8; x++) {
        const isInterior = x >= 5 && x <= 6 && y >= 5 && y <= 6;
        const p = (y * w + x) * 4;
        if (!isInterior) {
          src[p] = 35;
          src[p + 1] = 45;
          src[p + 2] = 65;
        }
      }
    }

    const alpha = computeSolidBgAlphaMask(src, w, h, 32);
    expect(alpha[0]).toBe(0); // outer corner removed
    expect(alpha[3 * w + 3]).toBe(255); // dark border preserved
    expect(alpha[5 * w + 5]).toBe(255); // enclosed white protected

    const blue = compositeCutoutBuffer(src, alpha, w, h, '#1E62B5');
    expect(blue[0]).toBe(30);
    expect(blue[1]).toBe(98);
    expect(blue[2]).toBe(181);
    expect(blue[3]).toBe(255);
    const innerP = (5 * w + 5) * 4;
    expect(blue[innerP]).toBe(255);
    expect(blue[innerP + 1]).toBe(255);
    expect(blue[innerP + 2]).toBe(255);
  });
});

describe('adapter helpers', () => {
  it('normalizes crops and computes accurate pixel aspect ratios', () => {
    expect(normalizeCropRect(null)).toBeNull();
    expect(normalizeCropRect({ x: 0, y: 0, width: 1, height: 1 })).toBeNull();

    const clamped = normalizeCropRect({ x: -0.2, y: 0.1, width: 0.6, height: 1.5 });
    expect(clamped).toEqual({ x: 0, y: 0.1, width: 0.6, height: 0.9 });

    const px = cropPixelBounds(400, 300, { x: 0.1, y: 0.1, width: 0.5, height: 0.6 });
    expect(px).toEqual({ left: 40, top: 30, width: 200, height: 180 });

    // Square 1:1 crop on a 1600x800 landscape image -> 800x800 centered
    const sq = computeCenteredAspectCrop(1600, 800, 1, '1:1');
    const sqPx = cropPixelBounds(1600, 800, sq);
    expect(sqPx.width).toBe(800);
    expect(sqPx.height).toBe(800);
    expect(sqPx.left).toBe(400);

    // Passport 35:45 crop on a 900x900 square image -> exact 35:45 pixel ratio
    const pass = computeCenteredAspectCrop(900, 900, 35 / 45, 'passport');
    const passPx = cropPixelBounds(900, 900, pass);
    expect(passPx.height).toBe(900);
    expect(passPx.width).toBe(700);
  });

  it('validates supported PDF and image filenames', () => {
    expect(isPdfName('report.PDF')).toBe(true);
    expect(isImageName('photo.webp')).toBe(true);
    expect(isSupportedFileName('scan.tiff')).toBe(true);
    expect(isSupportedFileName('malware.exe')).toBe(false);
    expect(getFileStem('C:\\Docs\\final.report.pdf')).toBe('final.report');
  });

  it('normalizes and expands split page ranges accurately', () => {
    const normalized = normalizePageRanges(
      [
        { id: '1', from: 2, to: 4 },
        { id: '2', from: 10, to: 12 }, // out of bounds for 5-page doc
      ],
      5
    );
    expect(normalized).toEqual([
      [2, 4],
      [5, 5],
    ]);
    expect(
      expandRangesToZeroBasedIndices(
        [
          { id: '1', from: 1, to: 2 },
          { id: '2', from: 2, to: 3 },
        ],
        4
      )
    ).toEqual([0, 1, 2]);
  });

  it('enforces 10% minimum reduction rule on compression estimates', () => {
    expect(analyzeCompressionTarget(100_000, 95_000)).toBeNull();
    const est = analyzeCompressionTarget(100_000, 50_000);
    expect(est).not.toBeNull();
    expect(est?.reductionPercent).toBe(50);
    expect(formatBytes(1536)).toBe('1.5 KB');
  });

  it('enforces browser file-size, session-size, and canvas-pixel safety caps cleanly', () => {
    // Normal files and high-DPI A4 canvases pass
    expect(() => validateWebFileLimits('report.pdf', 25 * 1024 * 1024, 0)).not.toThrow();
    expect(() => validateCanvasDimensions(4960, 7016, 'A4 @ 600 DPI')).not.toThrow(); // ~34.8 MP

    // Oversized single file rejected clearly
    expect(() =>
      validateWebFileLimits('huge.pdf', WEB_MAX_FILE_BYTES + 1, 0)
    ).toThrow(/browser safety limit/i);

    // Session RAM cap rejected clearly
    expect(() =>
      validateWebFileLimits('batch.pdf', 100 * 1024 * 1024, WEB_MAX_SESSION_BYTES - 10)
    ).toThrow(/session memory cap/i);

    // Decompression bomb canvas rejected clearly
    const bombDim = Math.ceil(Math.sqrt(WEB_MAX_CANVAS_PIXELS)) + 100;
    expect(() => validateCanvasDimensions(bombDim, bombDim, 'Bomb image')).toThrow(
      /canvas safety cap/i
    );
  });
});
