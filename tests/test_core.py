import os
import pytest
import pymupdf as fitz
from PIL import Image

from core.cache_manager import CacheManager
from core.compression import CompressionEngine
from core.export import ExportEngine
from core.image_engine import ImageEngine
from core.metadata import MetadataEngine
from core.pdf_engine import PdfEngine
from core.watermark import WatermarkEngine
from utils.history import HistoryManager
from utils.settings import SettingsManager
from utils.validators import Validators


def _make_sample_pdf(path: str, pages: int = 3) -> None:
    with fitz.open() as doc:
        for i in range(pages):
            page = doc.new_page(width=400, height=500)
            page.insert_text((50, 80), f"DeskConvert Test Page {i + 1}", fontsize=18)
        doc.set_metadata({"title": "Secret Title", "author": "Test Author"})
        doc.save(path)


def _make_sample_image(path: str, color=(45, 95, 145), size=(320, 240)) -> None:
    img = Image.new("RGB", size, color)
    img.save(path)


def test_cache_manager_stage_render_and_cleanup(tmp_path):
    pdf_path = str(tmp_path / "sample.pdf")
    _make_sample_pdf(pdf_path, pages=2)

    cm = CacheManager()
    cached = cm.stage_file(pdf_path)
    assert os.path.isfile(cached)
    assert cached != pdf_path
    assert cm.get_page_count(cached) == 2

    thumb = cm.generate_thumbnail_bytes(cached, page_number=0)
    assert thumb.startswith(b"\x89PNG")
    full = cm.get_full_res_page_bytes(cached, page_number=1, dpi=100)
    assert full.startswith(b"\x89PNG")

    temp_dir = cm.temp_dir
    cm.clear_cache()
    assert not os.path.exists(temp_dir)


def test_pdf_engine_storyboard_merge_split_and_images(tmp_path):
    pdf_path = str(tmp_path / "doc.pdf")
    img_path = str(tmp_path / "pic.png")
    _make_sample_pdf(pdf_path, pages=3)
    _make_sample_image(img_path)

    # Reordered storyboard: page 2, image, page 0 (page 1 deleted)
    working_pdf = str(tmp_path / "working.pdf")
    PdfEngine.build_working_pdf([(pdf_path, 2), (img_path, 0), (pdf_path, 0)], working_pdf)
    assert PdfEngine.get_page_count(working_pdf) == 3

    # Split individual pages
    split_dir = str(tmp_path / "split_out")
    split_files = PdfEngine.split_pdf(
        working_pdf, [(1, 2)], "individual", split_dir, "doc", watermark_enabled=True, metadata_action="strip"
    )
    assert len(split_files) == 2
    with fitz.open(split_files[0]) as d:
        assert d.metadata.get("author", "") == ""

    # PDF to images
    img_dir = str(tmp_path / "img_out")
    img_files = PdfEngine.pdf_to_images(working_pdf, img_dir, "doc", dpi=72, fmt="png", page_indices=[0, 2])
    assert len(img_files) == 2
    assert all(os.path.isfile(p) for p in img_files)

    # Image to PDF
    out_pdf = str(tmp_path / "from_img.pdf")
    PdfEngine.image_to_pdf([img_path], out_pdf, watermark_enabled=True, metadata_action="strip")
    assert PdfEngine.get_page_count(out_pdf) == 1


def test_image_engine_safe_naming_and_batch(tmp_path):
    img1 = str(tmp_path / "a.png")
    img2 = str(tmp_path / "b.png")
    _make_sample_image(img1, color=(200, 80, 60))
    _make_sample_image(img2, color=(60, 180, 120))

    out_dir = str(tmp_path / "converted")
    first = ImageEngine.batch_convert([img1, img2], out_dir, "jpg", watermark_enabled=True, metadata_action="strip")
    second = ImageEngine.batch_convert([img1], out_dir, "jpg", watermark_enabled=False, metadata_action="keep")
    assert len(first) == 2
    assert all(os.path.isfile(p) for p in first)
    assert first[0] != second[0]  # Non-destructive safe naming prevents overwrite


def test_compression_image_and_pdf_target_bytes(tmp_path):
    # Textured image so JPEG compression drops cleanly below target
    noisy = Image.effect_noise((400, 400), 50).convert("RGB")
    jpg_in = str(tmp_path / "noisy.jpg")
    noisy.save(jpg_in, quality=95)
    orig_size = os.path.getsize(jpg_in)

    jpg_out = str(tmp_path / "noisy_small.jpg")
    CompressionEngine.compress(jpg_in, jpg_out, int(orig_size * 0.45))
    assert os.path.getsize(jpg_out) <= int(orig_size * 0.55)

    # PDF containing high-res image so adaptive PDF compression reduces size
    pdf_in = str(tmp_path / "heavy.pdf")
    with fitz.open() as doc:
        page = doc.new_page(width=400, height=400)
        page.insert_image(page.rect, filename=jpg_in)
        doc.save(pdf_in)
    pdf_orig = os.path.getsize(pdf_in)

    pdf_out = str(tmp_path / "light.pdf")
    CompressionEngine.compress(pdf_in, pdf_out, int(pdf_orig * 0.4))
    assert os.path.getsize(pdf_out) < pdf_orig


def test_settings_history_and_validators(tmp_path):
    cfg = str(tmp_path / "settings.json")
    s = SettingsManager(config_path=cfg)
    s.set_watermark_enabled(False)
    s.set_metadata_action("strip")
    s.set_theme("light")

    s2 = SettingsManager(config_path=cfg)
    assert s2.get_watermark_enabled() is False
    assert s2.get_metadata_action() == "strip"
    assert s2.get_theme() == "light"

    sample = str(tmp_path / "test.pdf")
    _make_sample_pdf(sample, pages=1)
    hm = HistoryManager(settings=s2)
    hm.add_entry(sample)
    detailed = hm.get_detailed_entries()
    assert len(detailed) == 1
    assert detailed[0]["exists"] is True
    assert detailed[0]["pageCount"] == 1

    assert Validators.is_supported_file(sample) is True
    assert Validators.compression_target_valid(80, 100) is True
    assert Validators.compression_target_valid(95, 100) is False
    assert os.path.basename(ExportEngine.safe_output_path(str(tmp_path), "doc", ".pdf")).startswith("doc_converted_")


def test_decompression_bomb_and_memory_safety_caps(tmp_path):
    # Normal image passes easily
    normal_img = str(tmp_path / "normal.png")
    _make_sample_image(normal_img, size=(400, 300))
    assert Validators.validate_image_safety(normal_img) == (400, 300)

    # Exceeding max_pixels fails with a clear decompression-bomb error
    with pytest.raises(ValueError, match="decompression-bomb safety cap"):
        Validators.validate_image_safety(normal_img, max_pixels=50_000)

    # File size cap fails with a clear error
    with pytest.raises(ValueError, match="safety cap"):
        Validators.validate_file_size(normal_img, max_bytes=10)

    # PDF page count cap fails with a clear error
    pdf_path = str(tmp_path / "three_pages.pdf")
    _make_sample_pdf(pdf_path, pages=3)
    assert Validators.validate_pdf_safety(pdf_path, max_pages=10) == 3
    with pytest.raises(ValueError, match="page safety cap"):
        Validators.validate_pdf_safety(pdf_path, max_pages=2)

    # Abnormally huge MediaBox PDF page at high DPI blocked before rasterization
    Validators.validate_render_pixmap_size(595.0, 842.0, 600)  # Normal A4 at 600 DPI (~35 MP) passes
    with pytest.raises(ValueError, match="memory safety cap"):
        Validators.validate_render_pixmap_size(20_000.0, 20_000.0, 600)  # Malicious giant page blocked


def test_installer_asset_checksum_verification(tmp_path):
    from desktop.verify_installer_assets import generate_manifest, verify_assets

    assets_dir = tmp_path / "installer_assets"
    poppler_dir = assets_dir / "poppler" / "bin"
    poppler_dir.mkdir(parents=True)
    (assets_dir / "tesseract-installer.exe").write_bytes(b"fake-tesseract-binary")
    (poppler_dir / "pdftoppm.exe").write_bytes(b"fake-poppler-binary")
    manifest_path = str(tmp_path / "installer_checksums.json")

    generate_manifest(str(assets_dir), manifest_path)
    ok, errors = verify_assets(str(assets_dir), manifest_path)
    assert ok is True
    assert errors == []

    # Tampering a single byte must fail verification
    (assets_dir / "tesseract-installer.exe").write_bytes(b"tampered-tesseract!!")
    ok, errors = verify_assets(str(assets_dir), manifest_path)
    assert ok is False
    assert any("SHA-256 MISMATCH" in e for e in errors)

    # Unexpected extra file must fail verification
    (assets_dir / "tesseract-installer.exe").write_bytes(b"fake-tesseract-binary")
    (poppler_dir / "evil.dll").write_bytes(b"unpinned")
    ok, errors = verify_assets(str(assets_dir), manifest_path)
    assert ok is False
    assert any("UNEXPECTED" in e for e in errors)


def test_bg_engine_solid_swap_and_sub_20kb_compression(tmp_path):
    import numpy as np
    from PIL import ImageDraw
    from core.bg_engine import BgEngine, find_u2netp_model_path

    # Synthetic portrait on pure white background with an enclosed white shirt highlight
    src_path = str(tmp_path / "headshot_white.png")
    img = Image.new("RGB", (400, 500), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.ellipse((120, 70, 280, 250), fill=(195, 145, 115))  # head
    draw.rectangle((90, 260, 310, 499), fill=(35, 45, 65))  # jacket
    draw.rectangle((165, 290, 235, 380), fill=(252, 252, 252))  # enclosed white shirt
    img.save(src_path)

    # Solid BG Swap -> Passport Blue (#1E62B5 = 30, 98, 181)
    blue_out = str(tmp_path / "headshot_blue.png")
    BgEngine.process_image(
        src_path,
        output_path=blue_out,
        target_format="PNG",
        mode="solid_color",
        bg_color="#1E62B5",
        tolerance=32,
        watermark_enabled=False,
    )
    with Image.open(blue_out) as out_img:
        arr = np.asarray(out_img)
        # Outer corners must become Passport Blue
        assert abs(int(arr[5, 5, 0]) - 30) <= 2
        assert abs(int(arr[5, 5, 1]) - 98) <= 2
        assert abs(int(arr[5, 5, 2]) - 181) <= 2
        # Enclosed white shirt inside the jacket MUST remain white (protected by flood-fill)
        assert arr[330, 200, 0] > 240 and arr[330, 200, 1] > 240 and arr[330, 200, 2] > 240
        # Face region intact
        assert abs(int(arr[150, 200, 0]) - 195) <= 5

    # Transparent cutout PNG
    alpha_out = str(tmp_path / "headshot_transparent.png")
    BgEngine.process_image(
        src_path,
        output_path=alpha_out,
        target_format="PNG",
        mode="solid_color",
        bg_color="transparent",
        tolerance=32,
    )
    with Image.open(alpha_out) as a_img:
        assert a_img.mode == "RGBA"
        a_arr = np.asarray(a_img)
        assert a_arr[5, 5, 3] == 0
        assert a_arr[150, 200, 3] == 255

    # Verify bundled u2netp.onnx exists and matches pinned SHA-256
    import hashlib

    model_path = find_u2netp_model_path()
    assert model_path is not None and os.path.isfile(model_path)
    digest = hashlib.sha256(open(model_path, "rb").read()).hexdigest().upper()
    assert digest == "309C8469258DDA742793DCE0EBEA8E6DD393174F89934733ECC8B14C76F4DDD8"

    # Sub-20 KB one-pass compression on a large noisy 1600x2000 portrait WITH watermark enabled
    big_src = str(tmp_path / "big_portrait.png")
    big_noisy = Image.effect_noise((1600, 2000), 65).convert("RGB")
    big_draw = ImageDraw.Draw(big_noisy)
    big_draw.rectangle((0, 0, 1599, 1999), outline=(255, 255, 255), width=20)
    big_noisy.save(big_src)

    sub20_out = str(tmp_path / "big_sub20.jpg")
    CompressionEngine.compress_image(
        big_src,
        sub20_out,
        20_000,
        watermark_enabled=True,
        metadata_action="strip",
        allow_under_target=True,
    )
    assert os.path.getsize(sub20_out) <= 20_000
    with Image.open(sub20_out) as s_img:
        assert s_img.info.get("exif") is None


def test_bg_engine_ai_mode_inference(tmp_path):
    ort = pytest.importorskip("onnxruntime")
    assert ort is not None
    from PIL import ImageDraw
    from core.bg_engine import BgEngine

    src_path = str(tmp_path / "subject_scene.png")
    img = Image.new("RGB", (320, 320), (220, 230, 240))
    draw = ImageDraw.Draw(img)
    draw.ellipse((110, 40, 210, 150), fill=(185, 130, 100))
    draw.rounded_rectangle((75, 155, 245, 310), radius=30, fill=(35, 50, 75))
    img.save(src_path)

    out_png = str(tmp_path / "ai_transparent.png")
    BgEngine.process_image(
        src_path,
        output_path=out_png,
        target_format="PNG",
        mode="ai",
        bg_color="transparent",
    )
    with Image.open(out_png) as out_img:
        assert out_img.mode == "RGBA"
        assert out_img.size == (320, 320)

    out_jpg = str(tmp_path / "ai_blue_sub20.jpg")
    BgEngine.process_image(
        src_path,
        output_path=out_jpg,
        target_format="JPG",
        mode="ai",
        bg_color="#1E62B5",
        target_bytes=20 * 1024,
        metadata_action="strip",
        watermark_enabled=False,
    )
    assert os.path.isfile(out_jpg)
    assert os.path.getsize(out_jpg) <= 20 * 1024


def test_image_engine_apply_normalized_crop():
    img = Image.new("RGB", (400, 300), (20, 40, 80))
    # Full-frame or None leaves image unchanged
    assert ImageEngine.apply_normalized_crop(img, None).size == (400, 300)
    assert ImageEngine.apply_normalized_crop(
        img, {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}
    ).size == (400, 300)
    # 50% width x 60% height crop -> exact 200x180 pixels
    cropped = ImageEngine.apply_normalized_crop(
        img, {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.6}
    )
    assert cropped.size == (200, 180)
    # Out-of-bounds crop is safely clamped without crashing
    clamped = ImageEngine.apply_normalized_crop(
        img, {"x": 0.8, "y": 0.8, "width": 0.9, "height": 0.9}
    )
    assert clamped.size == (80, 60)
