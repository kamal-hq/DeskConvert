import io
import os
import pymupdf as fitz
from PIL import Image

from core.metadata import keep_metadata, strip_metadata
from core.watermark import WatermarkEngine, apply_watermark
from utils.validators import MAX_IMAGE_PIXELS, Validators

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS


class CompressionEngine:
    """Core engine for compressing PDFs and images with target-size control."""

    @staticmethod
    def analyze(cached_file_path: str, target_bytes: int) -> dict:
        """Analyzes size difference and estimates quality heuristics."""
        current_size = os.path.getsize(cached_file_path)
        if target_bytes >= current_size:
            raise ValueError("Target size must be less than current file size.")

        reduction_percent = ((current_size - target_bytes) / current_size) * 100.0
        suggested_quality = max(10, int(100 - reduction_percent))
        estimated_output = int(current_size * (suggested_quality / 100.0))

        return {
            "current_size_bytes": current_size,
            "target_size_bytes": target_bytes,
            "suggested_quality": suggested_quality,
            "estimated_output_bytes": estimated_output,
            "reduction_percent": round(reduction_percent, 2),
        }

    @staticmethod
    def _flatten_to_rgb(img: Image.Image) -> Image.Image:
        if img.mode == "RGB":
            return img
        if img.mode == "CMYK":
            return img.convert("RGB")
        if img.mode == "P":
            img = img.convert("RGBA")
        if img.mode in ("RGBA", "LA"):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            bg.paste(img, mask=img.split()[-1])
            return bg
        return img.convert("RGB")

    @staticmethod
    def _encode_image_bytes(
        img: Image.Image,
        save_format: str,
        quality: int | None = None,
        exif_bytes: bytes | None = None,
    ) -> bytes:
        buf = io.BytesIO()
        kwargs: dict = {"format": save_format}
        if save_format in ("JPEG", "WEBP") and quality is not None:
            kwargs["quality"] = quality
        if save_format == "JPEG":
            kwargs["optimize"] = True
        elif save_format == "PNG":
            kwargs["optimize"] = True
        if exif_bytes and save_format in ("JPEG", "PNG", "WEBP", "TIFF"):
            kwargs["exif"] = exif_bytes
        img.save(buf, **kwargs)
        return buf.getvalue()

    @staticmethod
    def compress_image(
        cached_source_path: str,
        output_path: str,
        target_bytes: int,
        watermark_enabled: bool = False,
        metadata_action: str = "keep",
        allow_under_target: bool = False,
    ) -> str:
        """
        Uses progressive dimension + quality binary search (JPEG/WEBP) or palette/scale
        optimization (PNG) to hit target_bytes cleanly without blowing the cap on re-save.
        """
        current_size = os.path.getsize(cached_source_path)
        if not allow_under_target and target_bytes >= current_size:
            raise ValueError("Target size must be less than current file size.")
        if target_bytes <= 0:
            raise ValueError("Target size must be greater than zero.")

        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        _, ext = os.path.splitext(output_path)
        ext = ext.lower()

        save_format = "JPEG"
        if ext == ".webp":
            save_format = "WEBP"
        elif ext in (".png", ".bmp", ".tiff", ".tif"):
            save_format = "TIFF" if ext in (".tif", ".tiff") else ext.lstrip(".").upper()

        effective_target = min(target_bytes, max(1024, int(target_bytes * 0.98)))

        Validators.validate_image_safety(cached_source_path)
        with Image.open(cached_source_path) as raw_img:
            exif_bytes = raw_img.info.get("exif") if metadata_action == "keep" else None
            img = raw_img.copy()

        # Apply watermark BEFORE encoding so trial bytes reflect final output size
        if watermark_enabled:
            img = WatermarkEngine.render_onto_pil_image(img)

        # Strip metadata cleanly in memory by dropping image info dicts (EXIF, ICC, etc.)
        if metadata_action == "strip":
            clean_mode = img.mode if img.mode in ("RGB", "RGBA", "L", "LA") else "RGBA"
            if clean_mode != img.mode:
                img = img.convert(clean_mode)
            clean_img = Image.new(img.mode, img.size)
            clean_img.paste(img)
            img = clean_img
            exif_bytes = None

        if save_format in ("JPEG", "BMP"):
            img = CompressionEngine._flatten_to_rgb(img)
        elif img.mode == "P" and save_format not in ("PNG", "GIF"):
            img = img.convert("RGB")

        if save_format in ("JPEG", "WEBP"):
            scales = (1.0, 0.85, 0.72, 0.60, 0.50, 0.40, 0.32, 0.25, 0.20, 0.15)
            chosen_bytes: bytes | None = None
            smallest_valid_img = img

            for scale in scales:
                if scale == 1.0:
                    cand_img = img
                else:
                    nw = max(1, int(round(img.width * scale)))
                    nh = max(1, int(round(img.height * scale)))
                    if min(nw, nh) < 80:
                        continue
                    cand_img = img.resize((nw, nh), Image.Resampling.LANCZOS)
                smallest_valid_img = cand_img

                low, high = 38, 92
                scale_best: bytes | None = None
                while low <= high:
                    mid = (low + high) // 2
                    encoded = CompressionEngine._encode_image_bytes(
                        cand_img, save_format, quality=mid, exif_bytes=exif_bytes
                    )
                    if len(encoded) <= effective_target:
                        scale_best = encoded
                        low = mid + 1
                    else:
                        high = mid - 1

                if scale_best is not None:
                    chosen_bytes = scale_best
                    break

            if chosen_bytes is None:
                # Fallback: pick a smallest canvas with min_side >= 64 (when original allows)
                if min(img.width, img.height) >= 64 and min(smallest_valid_img.width, smallest_valid_img.height) > 64:
                    ratio = 64.0 / min(img.width, img.height)
                    fb_w = max(64, int(round(img.width * ratio)))
                    fb_h = max(64, int(round(img.height * ratio)))
                    if fb_w * fb_h < smallest_valid_img.width * smallest_valid_img.height:
                        smallest_valid_img = img.resize((fb_w, fb_h), Image.Resampling.LANCZOS)

                low, high = 8, 37
                fb_best: bytes | None = None
                while low <= high:
                    mid = (low + high) // 2
                    encoded = CompressionEngine._encode_image_bytes(
                        smallest_valid_img, save_format, quality=mid, exif_bytes=exif_bytes
                    )
                    if len(encoded) <= target_bytes:
                        fb_best = encoded
                        low = mid + 1
                    else:
                        high = mid - 1

                if fb_best is not None:
                    chosen_bytes = fb_best
                else:
                    chosen_bytes = CompressionEngine._encode_image_bytes(
                        smallest_valid_img, save_format, quality=8, exif_bytes=None
                    )

            with open(output_path, "wb") as f:
                f.write(chosen_bytes)

        elif save_format == "PNG":
            best_bytes = CompressionEngine._encode_image_bytes(img, "PNG", exif_bytes=exif_bytes)
            if len(best_bytes) > effective_target:
                is_rgba = img.mode == "RGBA"
                candidates = []
                if not is_rgba:
                    rgb = CompressionEngine._flatten_to_rgb(img)
                    candidates = [
                        rgb.quantize(colors=256),
                        rgb.quantize(colors=128),
                        rgb.quantize(colors=64),
                    ]
                else:
                    candidates = [
                        img.quantize(colors=256, method=Image.Quantize.FASTOCTREE),
                        img.quantize(colors=128, method=Image.Quantize.FASTOCTREE),
                        img.quantize(colors=64, method=Image.Quantize.FASTOCTREE),
                    ]
                for cand in candidates:
                    encoded = CompressionEngine._encode_image_bytes(cand, "PNG", exif_bytes=exif_bytes)
                    if len(encoded) < len(best_bytes):
                        best_bytes = encoded
                    if len(encoded) <= effective_target:
                        best_bytes = encoded
                        break

            if len(best_bytes) > effective_target:
                for scale in (0.85, 0.70, 0.55, 0.40, 0.30, 0.22):
                    nw = max(32, int(round(img.width * scale)))
                    nh = max(32, int(round(img.height * scale)))
                    scaled = img.resize((nw, nh), Image.Resampling.LANCZOS)
                    for colors in (128, 64):
                        q_img = (
                            scaled.quantize(colors=colors, method=Image.Quantize.FASTOCTREE)
                            if scaled.mode == "RGBA"
                            else CompressionEngine._flatten_to_rgb(scaled).quantize(colors=colors)
                        )
                        encoded = CompressionEngine._encode_image_bytes(q_img, "PNG", exif_bytes=exif_bytes)
                        if len(encoded) < len(best_bytes):
                            best_bytes = encoded
                        if len(encoded) <= effective_target:
                            best_bytes = encoded
                            break
                    if len(best_bytes) <= effective_target:
                        break

            with open(output_path, "wb") as f:
                f.write(best_bytes)
        else:
            kwargs: dict = {"format": save_format}
            if exif_bytes and save_format in ("TIFF",):
                kwargs["exif"] = exif_bytes
            img.save(output_path, **kwargs)

        return output_path

    @staticmethod
    def compress_pdf(
        cached_source_path: str,
        output_path: str,
        target_bytes: int,
        watermark_enabled: bool = False,
        metadata_action: str = "keep",
    ) -> str:
        """
        Compresses PDF first via lossless object/stream cleanup, and if still over target_bytes,
        adaptively downsamples/JPEG-recompresses pages inside PyMuPDF to hit the target size.
        """
        current_size = os.path.getsize(cached_source_path)
        if target_bytes >= current_size:
            raise ValueError("Target size must be less than current file size.")

        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        with fitz.open(cached_source_path) as doc:
            doc.save(output_path, garbage=4, deflate=True, clean=True)

        if os.path.getsize(output_path) > target_bytes:
            best_pdf_bytes = open(output_path, "rb").read()
            # Adaptive fallback ladder from crisp (150 DPI q=78) down to aggressive (72 DPI q=28)
            attempts = [
                (150, 78),
                (120, 68),
                (96, 55),
                (72, 45),
                (72, 30),
            ]
            with fitz.open(cached_source_path) as src_doc:
                for dpi, quality in attempts:
                    with fitz.open() as re_doc:
                        for page in src_doc:
                            pix = page.get_pixmap(dpi=dpi, alpha=False)
                            pil_img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
                            jpg_buf = io.BytesIO()
                            pil_img.save(jpg_buf, format="JPEG", quality=quality, optimize=True)
                            new_page = re_doc.new_page(
                                width=page.rect.width, height=page.rect.height
                            )
                            new_page.insert_image(new_page.rect, stream=jpg_buf.getvalue())
                        cand_bytes = re_doc.tobytes(garbage=4, deflate=True, clean=True)
                    if len(cand_bytes) < len(best_pdf_bytes):
                        best_pdf_bytes = cand_bytes
                    if len(cand_bytes) <= target_bytes:
                        best_pdf_bytes = cand_bytes
                        break

            with open(output_path, "wb") as f:
                f.write(best_pdf_bytes)

        if watermark_enabled:
            apply_watermark(output_path)
        if metadata_action == "strip":
            strip_metadata(output_path)
        elif metadata_action == "keep":
            keep_metadata(cached_source_path, output_path)

        return output_path

    @staticmethod
    def compress(
        cached_source_path: str,
        output_path: str,
        target_bytes: int,
        watermark_enabled: bool = False,
        metadata_action: str = "keep",
    ) -> str:
        """Detects file type and routes to the matching compression method."""
        _, ext = os.path.splitext(cached_source_path)
        if ext.lower() == ".pdf":
            return CompressionEngine.compress_pdf(
                cached_source_path,
                output_path,
                target_bytes,
                watermark_enabled=watermark_enabled,
                metadata_action=metadata_action,
            )
        return CompressionEngine.compress_image(
            cached_source_path,
            output_path,
            target_bytes,
            watermark_enabled=watermark_enabled,
            metadata_action=metadata_action,
        )
