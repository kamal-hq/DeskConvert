import os
from typing import List, Optional, Tuple
from PIL import Image

from core.export import ExportEngine
from core.metadata import keep_metadata, strip_metadata
from core.watermark import apply_watermark
from utils.validators import Validators


class ImageEngine:
    """Core engine for converting and processing images via Pillow."""

    @staticmethod
    def apply_normalized_crop(img: Image.Image, crop: Optional[dict]) -> Image.Image:
        """Applies a normalized {x, y, width, height} (0..1) crop rectangle to a PIL Image."""
        if not crop or not isinstance(crop, dict):
            return img
        try:
            raw_x = float(crop.get("x", 0.0))
            raw_y = float(crop.get("y", 0.0))
            raw_w = float(crop.get("width", 1.0))
            raw_h = float(crop.get("height", 1.0))
        except (TypeError, ValueError):
            return img

        if not all(v == v and abs(v) != float("inf") for v in (raw_x, raw_y, raw_w, raw_h)):
            return img

        x = max(0.0, min(0.95, raw_x))
        y = max(0.0, min(0.95, raw_y))
        w = max(0.05, min(1.0 - x, raw_w))
        h = max(0.05, min(1.0 - y, raw_h))

        if x <= 0.001 and y <= 0.001 and w >= 0.999 and h >= 0.999:
            return img

        img_w, img_h = img.size
        left = max(0, min(img_w - 1, int(round(x * img_w))))
        top = max(0, min(img_h - 1, int(round(y * img_h))))
        cw = max(1, min(img_w - left, int(round(w * img_w))))
        ch = max(1, min(img_h - top, int(round(h * img_h))))
        return img.crop((left, top, left + cw, top + ch))

    @staticmethod
    def convert_image(
        cached_source_path: str,
        output_folder: str,
        target_format: str,
        watermark_enabled: bool = False,
        metadata_action: str = "keep",
        safe_naming: bool = True,
        stem_override: Optional[str] = None,
    ) -> str:
        """
        Converts single image to target_format into output_folder.
        Preserves or strips metadata and applies watermark cleanly without overwriting outputs.
        """
        safe_folder = Validators.validate_local_path(output_folder)
        os.makedirs(safe_folder, exist_ok=True)
        filename = os.path.basename(cached_source_path)
        base, _ = os.path.splitext(filename)
        stem = Validators.sanitize_filename_stem(stem_override or base, fallback="image")

        ext = "".join(ch for ch in target_format.lower().lstrip(".") if ch.isalnum())[:8]
        pil_format = ext.upper()
        if ext in ("jpg", "jpeg"):
            ext = "jpg"
            pil_format = "JPEG"
        elif ext in ("tif", "tiff"):
            ext = "tiff"
            pil_format = "TIFF"

        if safe_naming:
            out_path = ExportEngine.safe_output_path(safe_folder, stem, f".{ext}")
        else:
            out_path = os.path.join(safe_folder, f"{stem}.{ext}")
            if not Validators.is_path_within(out_path, safe_folder):
                raise ValueError("Refused to write image outside target directory.")

        Validators.validate_image_safety(cached_source_path)
        with Image.open(cached_source_path) as img:
            exif_bytes = img.info.get("exif") if metadata_action == "keep" else None

            if pil_format in ("JPEG", "BMP") and img.mode in ("RGBA", "LA", "P", "CMYK"):
                if img.mode == "CMYK":
                    img = img.convert("RGB")
                else:
                    if img.mode == "P":
                        img = img.convert("RGBA")
                    background = Image.new("RGB", img.size, (255, 255, 255))
                    if img.mode in ("RGBA", "LA"):
                        background.paste(img, mask=img.split()[-1])
                    else:
                        background.paste(img)
                    img = background
            elif img.mode == "P" and pil_format not in ("PNG", "GIF"):
                img = img.convert("RGB")

            save_kwargs = {"format": pil_format}
            if exif_bytes and pil_format in ("JPEG", "PNG", "WEBP", "TIFF"):
                save_kwargs["exif"] = exif_bytes
            img.save(out_path, **save_kwargs)

        if watermark_enabled:
            apply_watermark(out_path)
        if metadata_action == "strip":
            strip_metadata(out_path)
        elif metadata_action == "keep":
            keep_metadata(cached_source_path, out_path)

        return out_path

    @staticmethod
    def batch_convert(
        cached_source_paths: List[str],
        output_folder: str,
        target_format: str,
        watermark_enabled: bool = False,
        metadata_action: str = "keep",
    ) -> List[str]:
        """Converts multiple images safely without filename collisions."""
        return [
            ImageEngine.convert_image(
                p,
                output_folder,
                target_format,
                watermark_enabled=watermark_enabled,
                metadata_action=metadata_action,
                safe_naming=True,
            )
            for p in cached_source_paths
        ]

    @staticmethod
    def get_image_size_bytes(filepath: str) -> int:
        return os.path.getsize(filepath)

    @staticmethod
    def get_image_dimensions(filepath: str) -> Tuple[int, int]:
        with Image.open(filepath) as img:
            return img.size
