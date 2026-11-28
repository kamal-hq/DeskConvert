"""
End-to-end Windows Desktop build & verification pipeline for DeskConvert.

Runs every gate in order and aborts immediately if any step fails so a broken
or freezing build can never be packaged into `DeskConvert_Setup.exe`:
  1. Web bundle build (`npm run build`, unless `--skip-web`)
  2. Pinned SHA-256 verification of bundled Tesseract & Poppler installer assets
  3. PyInstaller freeze (`pyinstaller DeskConvert.spec --noconfirm`)
  4. 20-second frozen GUI (`IsHungAppWindow`) & local HTTP `/index.html` smoke test
  5. Inno Setup installer compilation (`ISCC.exe DeskConvert.iss`, unless `--exe-only`)
"""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import subprocess
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _find_iscc() -> str:
    in_path = shutil.which("iscc") or shutil.which("ISCC")
    if in_path:
        return in_path
    candidates = [
        r"C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
        r"C:\Program Files\Inno Setup 6\ISCC.exe",
    ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    raise FileNotFoundError("Inno Setup 6 compiler (ISCC.exe) not found.")


def _sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().upper()


def _run(cmd: list[str], label: str) -> None:
    print(f"\n=== {label} ===\n> {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, cwd=REPO_ROOT, check=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build, smoke-test, and package DeskConvert for Windows.")
    parser.add_argument("--skip-web", action="store_true", help="Skip `npm run build` (use existing dist_web/)")
    parser.add_argument("--exe-only", action="store_true", help="Stop after PyInstaller + 20s frozen smoke test")
    args = parser.parse_args(argv)

    npm_cmd = shutil.which("npm.cmd") or shutil.which("npm") or "npm"
    if not args.skip_web:
        _run([npm_cmd, "run", "build"], "Step 1/5: Build Web Studio (dist_web/)")

    _run([sys.executable, os.path.join("desktop", "verify_installer_assets.py")], "Step 2/5: Verify Installer Asset SHA-256 Hashes")
    _run(["pyinstaller", "DeskConvert.spec", "--noconfirm"], "Step 3/5: Freeze Standalone Executable (DeskConvert.exe)")
    _run([sys.executable, os.path.join("desktop", "smoke_test_frozen.py")], "Step 4/5: 20-Second Frozen GUI & HTTP Smoke Test")

    if args.exe_only:
        print("\nSUCCESS: DeskConvert.exe built and passed the 20s frozen smoke test (--exe-only).")
        return 0

    iscc = _find_iscc()
    # Pass /DSKIP_PREPROC_SMOKE=1 because Step 4 just verified the exact frozen binary
    _run([iscc, "/DSKIP_PREPROC_SMOKE=1", "DeskConvert.iss"], "Step 5/5: Compile Windows Setup Installer (DeskConvert_Setup.exe)")

    setup_exe = os.path.join(REPO_ROOT, "installer_output", "DeskConvert_Setup.exe")
    print(f"\nSUCCESS: Built {setup_exe}\nSHA-256: {_sha256(setup_exe)}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
