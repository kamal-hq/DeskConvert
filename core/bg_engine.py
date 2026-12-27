from collections import deque
import os
import re
import sys
import threading
from typing import Literal, Optional, Tuple

import numpy as np
from PIL import Image, ImageFilter

from core.compression import CompressionEngine
from core.export import ExportEngine
from utils.validators import Validators

BgRemovalMode = Literal["ai", "solid_color"]

_HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{6})$")
_AI_INPUT_SIZE = 320
_IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

_SESSION_LOCK = threading.Lock()
_CACHED_SESSION = None
_CACHED_MODEL_PATH: Optional[str] = None


def parse_bg_color(bg_color: Optional[str]) -> Optional[Tuple[int, int, int]]:
    """
    Parses 'transparent' -> None or '#RRGGBB' -> (R, G, B).
    Raises ValueError for invalid color strings.
    """
    raw = str(bg_color or "transparent").strip()
    if raw.lower() in ("transparent", "none", ""):
        return None
    m = _HEX_COLOR_RE.match(raw)
    if not m:
        raise ValueError(f"Invalid background color '{raw}'. Expected 'transparent' or '#RRGGBB'.")
    hex_str = m.group(1)
    return (
        int(hex_str[0:2], 16),
        int(hex_str[2:4], 16),
        int(hex_str[4:6], 16),
    )


def find_u2netp_model_path() -> Optional[str]:
    """Resolves u2netp.onnx across frozen PyInstaller builds and local development."""
    candidates: list[str] = []
    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", os.path.dirname(sys.executable))
        candidates.append(os.path.join(meipass, "dist_web", "models", "u2netp.onnx"))
        candidates.append(
            os.path.join(os.path.dirname(sys.executable), "dist_web", "models", "u2netp.onnx")
        )
        candidates.append(os.path.join(meipass, "models", "u2netp.onnx"))

    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    candidates.append(os.path.join(repo_root, "dist_web", "models", "u2netp.onnx"))
    candidates.append(os.path.join(repo_root, "public", "models", "u2netp.onnx"))

    for path in candidates:
        if os.path.isfile(path):
            return path
    return None


def _get_onnx_session():
    global _CACHED_SESSION, _CACHED_MODEL_PATH
    model_path = find_u2netp_model_path()
    if not model_path:
        raise FileNotFoundError(
            "Local background removal model (u2netp.onnx) was not found. "
            "Reinstall DeskConvert or place u2netp.onnx in public/models/."
        )
    with _SESSION_LOCK:
        if _CACHED_SESSION is not None and _CACHED_MODEL_PATH == model_path:
            return _CACHED_SESSION
        try:
            import onnxruntime as ort
        except ImportError as exc:
            raise RuntimeError(
                "onnxruntime is required for AI background removal. "
                "Install it with 'pip install onnxruntime' or switch to Solid BG Swap mode."
            ) from exc

        session = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
        _CACHED_SESSION = session
        _CACHED_MODEL_PATH = model_path
        return session


def _sample_border_median_rgb(arr: np.ndarray) -> np.ndarray:
    """Computes median RGB across the outer 2px border ring of an HxWx3 uint8 array."""
    h, w, _ = arr.shape
    ring = min(2, h, w)
    parts = [
        arr[:ring, :, :].reshape(-1, 3),
        arr[h - ring :, :, :].reshape(-1, 3),
        arr[:, :ring, :].reshape(-1, 3),
        arr[:, w - ring :, :].reshape(-1, 3),
    ]
    border = np.concatenate(parts, axis=0)
    return np.median(border.astype(np.float32), axis=0)


def _predict_ai_alpha(rgb_img: Image.Image) -> np.ndarray:
    """Runs local U2-Netp ONNX saliency model and returns HxW uint8 alpha matte."""
    session = _get_onnx_session()
    orig_w, orig_h = rgb_img.size

    resized = rgb_img.resize((_AI_INPUT_SIZE, _AI_INPUT_SIZE), Image.Resampling.LANCZOS)
    arr = np.asarray(resized, dtype=np.float32) / 255.0
    arr = (arr - _IMAGENET_MEAN) / _IMAGENET_STD
    chw = np.transpose(arr, (2, 0, 1))[np.newaxis, :, :, :].astype(np.float32)

    input_name = session.get_inputs()[0].name
    outputs = session.run(None, {input_name: chw})
    pred = np.asarray(outputs[0], dtype=np.float32)
    while pred.ndim > 2:
        pred = pred[0]

    p_min = float(pred.min())
    p_max = float(pred.max())
    norm = (pred - p_min) / max(1e-6, p_max - p_min)
    stretched = np.clip((norm - 0.06) / 0.88, 0.0, 1.0)

    mask_small = Image.fromarray((stretched * 255.0).astype(np.uint8), mode="L")
    mask_full = mask_small.resize((orig_w, orig_h), Image.Resampling.LANCZOS)
    return np.asarray(mask_full, dtype=np.uint8)


def _predict_solid_bg_alpha(rgb_img: Image.Image, tolerance: int = 32) -> np.ndarray:
    """
    Border-seeded flood-fill background matting for plain/white/solid studio photos.
    Preserves enclosed interior regions matching the background color (e.g. white shirt/eyes).
    """
    tol = max(5, min(100, int(tolerance)))
    lo = tol * 0.55
    hi = tol * 1.45

    orig_w, orig_h = rgb_img.size
    full_arr = np.asarray(rgb_img, dtype=np.float32)
    bg_rgb = _sample_border_median_rgb(full_arr)

    # Run connected-component BFS on a capped grid for sub-100ms speed on large photos
    max_work_dim = 480
    scale = min(1.0, max_work_dim / float(max(orig_w, orig_h)))
    work_w = max(1, int(round(orig_w * scale)))
    work_h = max(1, int(round(orig_h * scale)))

    if scale < 1.0:
        work_img = rgb_img.resize((work_w, work_h), Image.Resampling.BILINEAR)
        work_arr = np.asarray(work_img, dtype=np.float32)
    else:
        work_arr = full_arr

    work_dist = np.sqrt(np.sum((work_arr - bg_rgb) ** 2, axis=2))
    eligible = (work_dist <= hi).tolist()
    visited = [[False] * work_w for _ in range(work_h)]
    queue: deque[Tuple[int, int]] = deque()

    for x in range(work_w):
        if eligible[0][x]:
            visited[0][x] = True
            queue.append((0, x))
        if work_h > 1 and eligible[work_h - 1][x] and not visited[work_h - 1][x]:
            visited[work_h - 1][x] = True
            queue.append((work_h - 1, x))
    for y in range(work_h):
        if eligible[y][0] and not visited[y][0]:
            visited[y][0] = True
            queue.append((y, 0))
        if work_w > 1 and eligible[y][work_w - 1] and not visited[y][work_w - 1]:
            visited[y][work_w - 1] = True
            queue.append((y, work_w - 1))

    while queue:
        cy, cx = queue.popleft()
        if cy > 0 and not visited[cy - 1][cx] and eligible[cy - 1][cx]:
            visited[cy - 1][cx] = True
            queue.append((cy - 1, cx))
        if cy + 1 < work_h and not visited[cy + 1][cx] and eligible[cy + 1][cx]:
            visited[cy + 1][cx] = True
            queue.append((cy + 1, cx))
        if cx > 0 and not visited[cy][cx - 1] and eligible[cy][cx - 1]:
            visited[cy][cx - 1] = True
            queue.append((cy, cx - 1))
        if cx + 1 < work_w and not visited[cy][cx + 1] and eligible[cy][cx + 1]:
            visited[cy][cx + 1] = True
            queue.append((cy, cx + 1))

    bg_mask_small = Image.fromarray(np.asarray(visited, dtype=np.uint8) * 255, mode="L")
    # Dilate slightly so anti-aliased edge pixels transition smoothly
    bg_zone_small = bg_mask_small.filter(ImageFilter.MaxFilter(size=5))
    if scale < 1.0:
        bg_zone_img = bg_zone_small.resize((orig_w, orig_h), Image.Resampling.BILINEAR)
    else:
        bg_zone_img = bg_zone_small
    edge_zone = np.asarray(bg_zone_img, dtype=np.uint8) > 32

    full_dist = np.sqrt(np.sum((full_arr - bg_rgb) ** 2, axis=2))
    alpha = np.full((orig_h, orig_w), 255.0, dtype=np.float32)
    ramp = np.clip((full_dist - lo) / max(1.0, hi - lo), 0.0, 1.0) * 255.0
    alpha[edge_zone] = ramp[edge_zone]

    return np.clip(alpha, 0, 255).astype(np.uint8)


def _decontaminate_edges(rgb_arr: np.ndarray, alpha_u8: np.ndarray) -> np.ndarray:
    """
    Removes color spill/halos from semi-transparent edge pixels using the estimated
    original background color before compositing onto a new solid backdrop.
    """
    out = rgb_arr.astype(np.float32).copy()
    bg_pixels = alpha_u8 < 20
    if int(bg_pixels.sum()) >= 16:
        old_bg = np.median(out[bg_pixels], axis=0)
    else:
        old_bg = _sample_border_median_rgb(out)

    edge_mask = (alpha_u8 > 12) & (alpha_u8 < 242)
    if np.any(edge_mask):
        a = (alpha_u8[edge_mask].astype(np.float32) / 255.0)[:, np.newaxis]
        denom = np.maximum(a, 0.25)
        obs = out[edge_mask]
        fg = (obs - (1.0 - a) * old_bg) / denom
        out[edge_mask] = np.clip(fg, 0.0, 255.0)
    return out


def remove_background_pil(
    raw_img: Image.Image,
    mode: BgRemovalMode = "ai",
    bg_color: Optional[str] = "transparent",
    tolerance: int = 32,
) -> Image.Image:
    """
    Removes background from a PIL image using local AI ('ai') or solid-color flood fill
    ('solid_color'), applies edge decontamination, and composites onto bg_color.
    """
    rgb_img = raw_img.convert("RGB")
    rgb_arr = np.asarray(rgb_img, dtype=np.uint8)

    if mode == "solid_color":
        alpha_u8 = _predict_solid_bg_alpha(rgb_img, tolerance=tolerance)
    else:
        alpha_u8 = _predict_ai_alpha(rgb_img)

    fg_rgb = _decontaminate_edges(rgb_arr, alpha_u8)
    fill_rgb = parse_bg_color(bg_color)

    if fill_rgb is None:
        rgba = np.dstack([np.clip(fg_rgb, 0, 255).astype(np.uint8), alpha_u8])
        return Image.fromarray(rgba, mode="RGBA")

    a = (alpha_u8.astype(np.float32) / 255.0)[:, :, np.newaxis]
    bg_vec = np.array(fill_rgb, dtype=np.float32)[np.newaxis, np.newaxis, :]
    composited = fg_rgb * a + bg_vec * (1.0 - a)
    return Image.fromarray(np.clip(composited, 0, 255).astype(np.uint8), mode="RGB")


class BgEngine:
    """Core UI-independent engine for local background removal, color fill, and size-capped export."""

    @staticmethod
    def preview_image(
        source_path: str,
        mode: BgRemovalMode = "ai",
        bg_color: Optional[str] = "transparent",
        tolerance: int = 32,
        max_dim: int = 1000,
    ) -> Image.Image:
        Validators.validate_image_safety(source_path)
        with Image.open(source_path) as raw_img:
            img = raw_img.convert("RGB")
            if max(img.width, img.height) > max_dim:
                ratio = max_dim / float(max(img.width, img.height))
                img = img.resize(
                    (max(1, int(round(img.width * ratio))), max(1, int(round(img.height * ratio)))),
                    Image.Resampling.LANCZOS,
                )
        return remove_background_pil(img, mode=mode, bg_color=bg_color, tolerance=tolerance)

    @staticmethod
    def process_image(
        source_path: str,
        output_path: Optional[str] = None,
        output_folder: Optional[str] = None,
        target_format: str = "PNG",
        mode: BgRemovalMode = "ai",
        bg_color: Optional[str] = "transparent",
        tolerance: int = 32,
        target_bytes: Optional[int] = None,
        metadata_action: str = "strip",
        watermark_enabled: bool = False,
        stem_override: Optional[str] = None,
    ) -> str:
        """
        Processes a single image in one atomic pass:
        BG removal -> edge decontamination -> solid/transparent fill -> format & optional byte cap.
        """
        ext = "".join(ch for ch in target_format.lower().lstrip(".") if ch.isalnum())[:8]
        if ext in ("jpg", "jpeg"):
            ext = "jpg"
            pil_format = "JPEG"
        elif ext in ("tif", "tiff"):
            ext = "tiff"
            pil_format = "TIFF"
        else:
            pil_format = ext.upper() or "PNG"
            ext = ext or "png"

        if output_path is None:
            if not output_folder:
                raise ValueError("Either output_path or output_folder must be provided.")
            safe_folder = Validators.validate_local_path(output_folder)
            os.makedirs(safe_folder, exist_ok=True)
            base_stem = stem_override or os.path.splitext(os.path.basename(source_path))[0]
            output_path = ExportEngine.safe_output_path(safe_folder, f"{base_stem}_nobg", f".{ext}")
        else:
            os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)

        Validators.validate_image_safety(source_path)
        with Image.open(source_path) as raw_img:
            exif_bytes = raw_img.info.get("exif") if metadata_action == "keep" else None
            work_img = raw_img.copy()

        # JPEG/BMP cannot store alpha transparency; fall back to crisp white
        effective_bg = bg_color
        if pil_format in ("JPEG", "BMP") and parse_bg_color(bg_color) is None:
            effective_bg = "#FFFFFF"

        result_img = remove_background_pil(
            work_img,
            mode=mode,
            bg_color=effective_bg,
            tolerance=tolerance,
        )

        # Write intermediate or final image
        save_kwargs: dict = {"format": pil_format}
        if pil_format == "JPEG":
            save_kwargs["quality"] = 92
            save_kwargs["optimize"] = True
        elif pil_format == "WEBP":
            save_kwargs["quality"] = 92
        elif pil_format == "PNG":
            save_kwargs["optimize"] = True
        if exif_bytes and pil_format in ("JPEG", "PNG", "WEBP", "TIFF"):
            save_kwargs["exif"] = exif_bytes

        result_img.save(output_path, **save_kwargs)

        if target_bytes and int(target_bytes) > 0:
            CompressionEngine.compress_image(
                output_path,
                output_path,
                int(target_bytes),
                watermark_enabled=watermark_enabled,
                metadata_action=metadata_action,
                allow_under_target=True,
            )
        elif watermark_enabled:
            from core.watermark import apply_watermark

            apply_watermark(output_path)

        return output_path
