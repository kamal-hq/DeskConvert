import { useEffect, useRef, useState } from 'react';
import type { CropRect } from '../types';
import { computeCenteredAspectCrop, normalizeCropRect } from '../engines/adapter';
import { Icon } from './Icons';

interface AspectPreset {
  id: string;
  label: string;
  ratio: number | null; // pixel width / height
}

const ASPECT_PRESETS: AspectPreset[] = [
  { id: 'free', label: 'Free', ratio: null },
  { id: 'passport', label: 'Passport 35x45', ratio: 35 / 45 },
  { id: '1:1', label: 'Square 1:1', ratio: 1 },
  { id: '4:5', label: 'Portrait 4:5', ratio: 4 / 5 },
  { id: '3:4', label: 'Photo 3:4', ratio: 3 / 4 },
  { id: '16:9', label: 'Wide 16:9', ratio: 16 / 9 },
];

type DragHandle = 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface DragState {
  handle: DragHandle;
  startX: number;
  startY: number;
  startRect: CropRect;
  boxW: number;
  boxH: number;
}

const FULL_CROP: CropRect = { x: 0, y: 0, width: 1, height: 1, aspectId: 'free' };

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function CropModal({
  title,
  imageUrl,
  initialCrop,
  totalTargetCount,
  onApply,
  onClose,
}: {
  title: string;
  imageUrl: string;
  initialCrop?: CropRect;
  totalTargetCount: number;
  onApply: (crop: CropRect | undefined, applyToAll: boolean) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<CropRect>(() => normalizeCropRect(initialCrop) ?? FULL_CROP);
  const [activeAspect, setActiveAspect] = useState<string>(initialCrop?.aspectId ?? 'free');
  const [natSize, setNatSize] = useState<{ w: number; h: number }>({ w: 1000, h: 1000 });
  const [applyToAll, setApplyToAll] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const activeRatio = ASPECT_PRESETS.find((p) => p.id === activeAspect)?.ratio ?? null;

  const handleSelectAspect = (preset: AspectPreset) => {
    setActiveAspect(preset.id);
    if (preset.ratio === null) {
      setDraft((prev) => ({ ...prev, aspectId: 'free' }));
      return;
    }
    setDraft(computeCenteredAspectCrop(natSize.w, natSize.h, preset.ratio, preset.id));
  };

  const beginDrag = (e: React.PointerEvent, handle: DragHandle) => {
    e.preventDefault();
    e.stopPropagation();
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = {
      handle,
      startX: e.clientX,
      startY: e.clientY,
      startRect: draft,
      boxW: rect.width,
      boxH: rect.height,
    };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const st = dragRef.current;
    if (!st) return;
    const dx = (e.clientX - st.startX) / st.boxW;
    const dy = (e.clientY - st.startY) / st.boxH;
    const sr = st.startRect;
    const minSize = 0.08;

    if (st.handle === 'move') {
      const nx = clamp(sr.x + dx, 0, 1 - sr.width);
      const ny = clamp(sr.y + dy, 0, 1 - sr.height);
      setDraft({ ...sr, x: nx, y: ny });
      return;
    }

    let left = sr.x;
    let top = sr.y;
    let right = sr.x + sr.width;
    let bottom = sr.y + sr.height;

    if (st.handle.includes('w')) left = clamp(sr.x + dx, 0, right - minSize);
    if (st.handle.includes('e')) right = clamp(sr.x + sr.width + dx, left + minSize, 1);
    if (st.handle.includes('n')) top = clamp(sr.y + dy, 0, bottom - minSize);
    if (st.handle.includes('s')) bottom = clamp(sr.y + sr.height + dy, top + minSize, 1);

    let nw = right - left;
    let nh = bottom - top;

    // Lock real pixel aspect ratio when a preset is active
    if (activeRatio !== null && natSize.w > 0 && natSize.h > 0) {
      const normRatio = activeRatio * (natSize.h / natSize.w);
      if (st.handle === 'n' || st.handle === 's') {
        nw = nh * normRatio;
        const cx = (left + right) / 2;
        left = clamp(cx - nw / 2, 0, 1 - nw);
        if (nw > 1) {
          nw = 1;
          left = 0;
          nh = nw / normRatio;
          if (st.handle === 'n') top = bottom - nh;
          else bottom = top + nh;
        }
        right = left + nw;
      } else {
        nh = nw / normRatio;
        if (st.handle.includes('n')) {
          top = bottom - nh;
          if (top < 0) {
            top = 0;
            nh = bottom;
            nw = nh * normRatio;
            if (st.handle.includes('w')) left = right - nw;
            else right = left + nw;
          }
        } else if (st.handle.includes('s')) {
          bottom = top + nh;
          if (bottom > 1) {
            bottom = 1;
            nh = 1 - top;
            nw = nh * normRatio;
            if (st.handle.includes('w')) left = right - nw;
            else right = left + nw;
          }
        } else {
          // east or west handle
          const cy = (top + bottom) / 2;
          if (nh > 1) {
            nh = 1;
            top = 0;
            nw = nh * normRatio;
            if (st.handle === 'w') left = right - nw;
            else right = left + nw;
          } else {
            top = clamp(cy - nh / 2, 0, 1 - nh);
          }
          bottom = top + nh;
        }
      }
      left = clamp(left, 0, 1 - minSize);
      top = clamp(top, 0, 1 - minSize);
      right = clamp(right, left + minSize, 1);
      bottom = clamp(bottom, top + minSize, 1);
      nw = right - left;
      nh = bottom - top;
    }

    setDraft({ x: left, y: top, width: nw, height: nh, aspectId: activeAspect });
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  const cropPxW = Math.max(1, Math.round(draft.width * natSize.w));
  const cropPxH = Math.max(1, Math.round(draft.height * natSize.h));

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <section
        className="crop-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="crop-modal-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-icon">
            <Icon name="crop" />
          </div>
          <div>
            <p>CROP &amp; FRAME</p>
            <h2 id="crop-modal-title">{title}</h2>
          </div>
          <span className="crop-dim-badge">
            {cropPxW} × {cropPxH} px
          </span>
          <button
            type="button"
            className="icon-button small"
            aria-label="Close crop dialog"
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="crop-aspect-row" role="group" aria-label="Crop aspect ratios">
          {ASPECT_PRESETS.map((preset) => (
            <button
              type="button"
              key={preset.id}
              className={activeAspect === preset.id ? 'active' : ''}
              onClick={() => handleSelectAspect(preset)}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="crop-stage-outer" onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}>
          <div className="crop-stage-inner" ref={stageRef}>
            <img
              src={imageUrl}
              alt={title}
              draggable={false}
              onLoad={(e) => {
                const el = e.currentTarget;
                if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                  setNatSize({ w: el.naturalWidth, h: el.naturalHeight });
                }
              }}
            />
            <div
              className="crop-dim top"
              style={{ height: `${draft.y * 100}%` }}
            />
            <div
              className="crop-dim bottom"
              style={{ height: `${(1 - draft.y - draft.height) * 100}%` }}
            />
            <div
              className="crop-dim left"
              style={{
                top: `${draft.y * 100}%`,
                height: `${draft.height * 100}%`,
                width: `${draft.x * 100}%`,
              }}
            />
            <div
              className="crop-dim right"
              style={{
                top: `${draft.y * 100}%`,
                height: `${draft.height * 100}%`,
                width: `${(1 - draft.x - draft.width) * 100}%`,
              }}
            />

            <div
              className="crop-box"
              style={{
                left: `${draft.x * 100}%`,
                top: `${draft.y * 100}%`,
                width: `${draft.width * 100}%`,
                height: `${draft.height * 100}%`,
              }}
              onPointerDown={(e) => beginDrag(e, 'move')}
            >
              <span className="crop-grid-v1" />
              <span className="crop-grid-v2" />
              <span className="crop-grid-h1" />
              <span className="crop-grid-h2" />

              {(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const).map((h) => (
                <span
                  key={h}
                  className={`crop-handle ${h}`}
                  onPointerDown={(e) => beginDrag(e, h)}
                />
              ))}
            </div>
          </div>
        </div>

        <div className="crop-footer">
          <div className="crop-footer-left">
            <button
              type="button"
              className="soft-button"
              onClick={() => {
                setActiveAspect('free');
                setDraft(FULL_CROP);
              }}
            >
              <Icon name="undo" size={14} /> Reset Full Image
            </button>
            {totalTargetCount > 1 && (
              <label className="crop-apply-all">
                <input
                  type="checkbox"
                  checked={applyToAll}
                  onChange={(e) => setApplyToAll(e.target.checked)}
                />
                <span>Apply to all {totalTargetCount} target cards</span>
              </label>
            )}
          </div>
          <div className="crop-footer-right">
            <button type="button" className="soft-button" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="export-button crop-apply-btn"
              onClick={() => onApply(normalizeCropRect(draft) ?? undefined, applyToAll)}
            >
              <Icon name="check" size={15} /> Apply Crop
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
