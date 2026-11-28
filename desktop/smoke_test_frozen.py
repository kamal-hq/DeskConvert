"""
Frozen-build GUI & HTTP smoke test for DeskConvert.exe (Windows).

Verifies before packaging/uploading that the built `dist/DeskConvert/DeskConvert.exe`:
1. Starts cleanly and binds its local `127.0.0.1:<port>` static server.
2. Serves `GET /index.html` with HTTP 200 and hardened security headers (`X-Content-Type-Options: nosniff`,
   no wildcard CORS) and rejects `POST /js_api/probe` with HTTP 405.
3. Opens its main native window and remains responsive (`user32.IsHungAppWindow == False` and
   `SendMessageTimeoutW(WM_NULL)` succeeds) continuously through a full 20-second soak window.
4. Remains alive throughout and exits cleanly on `WM_CLOSE`.

Exit code 0 on pass; non-zero on any hang, crash, or HTTP check failure.
"""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_EXE_PATH = os.path.join(REPO_ROOT, "dist", "DeskConvert", "DeskConvert.exe")

if sys.platform != "win32":
    raise SystemExit("smoke_test_frozen.py requires Windows (user32 / iphlpapi).")

user32 = ctypes.WinDLL("user32", use_last_error=True)
iphlpapi = ctypes.WinDLL("iphlpapi", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
user32.EnumWindows.restype = wintypes.BOOL
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.IsHungAppWindow.argtypes = [wintypes.HWND]
user32.IsHungAppWindow.restype = wintypes.BOOL
user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
user32.SendMessageTimeoutW.argtypes = [
    wintypes.HWND,
    wintypes.UINT,
    wintypes.WPARAM,
    wintypes.LPARAM,
    wintypes.UINT,
    wintypes.UINT,
    ctypes.POINTER(wintypes.DWORD),
]
user32.SendMessageTimeoutW.restype = wintypes.LPARAM

WM_NULL = 0x0000
WM_CLOSE = 0x0010
SMTO_ABORTIFHUNG = 0x0002

AF_INET = 2
TCP_TABLE_OWNER_PID_LISTENER = 3
ERROR_INSUFFICIENT_BUFFER = 122
TH32CS_SNAPPROCESS = 0x00000002


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


class MIB_TCPROW_OWNER_PID(ctypes.Structure):
    _fields_ = [
        ("dwState", wintypes.DWORD),
        ("dwLocalAddr", wintypes.DWORD),
        ("dwLocalPort", wintypes.DWORD),
        ("dwRemoteAddr", wintypes.DWORD),
        ("dwRemotePort", wintypes.DWORD),
        ("dwOwningPid", wintypes.DWORD),
    ]


def get_process_tree_pids(root_pid: int) -> set[int]:
    pids = {root_pid}
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == wintypes.HANDLE(-1).value:
        return pids
    try:
        pe = PROCESSENTRY32W()
        pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        parent_map: dict[int, list[int]] = {}
        if kernel32.Process32FirstW(snap, ctypes.byref(pe)):
            while True:
                parent_map.setdefault(int(pe.th32ParentProcessID), []).append(int(pe.th32ProcessID))
                if not kernel32.Process32NextW(snap, ctypes.byref(pe)):
                    break
        queue = [root_pid]
        while queue:
            cur = queue.pop()
            for child in parent_map.get(cur, []):
                if child not in pids:
                    pids.add(child)
                    queue.append(child)
    finally:
        kernel32.CloseHandle(snap)
    return pids


def find_loopback_ports_for_pids(pids: set[int]) -> list[int]:
    """
    Queries iphlpapi.GetExtendedTcpTable directly (locale-independent, no netstat subprocess).
    TCP_TABLE_OWNER_PID_LISTENER already returns listening sockets only, so `dwState` is NOT
    filtered (some Windows builds report non-standard dwState values for this table class).
    """
    buf = None
    for _attempt in range(5):
        size = wintypes.DWORD(0)
        iphlpapi.GetExtendedTcpTable(
            None, ctypes.byref(size), False, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0
        )
        if size.value == 0:
            return []
        candidate = ctypes.create_string_buffer(size.value + 4096)
        size = wintypes.DWORD(len(candidate))
        rc = iphlpapi.GetExtendedTcpTable(
            candidate, ctypes.byref(size), False, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0
        )
        if rc == 0:
            buf = candidate
            break
        if rc != ERROR_INSUFFICIENT_BUFFER:
            return []
    if buf is None:
        return []

    num_entries = ctypes.cast(buf, ctypes.POINTER(wintypes.DWORD))[0]
    row_array_type = MIB_TCPROW_OWNER_PID * num_entries
    rows_ptr = ctypes.cast(
        ctypes.byref(buf, ctypes.sizeof(wintypes.DWORD)),
        ctypes.POINTER(row_array_type),
    )
    loopback_nbo = int.from_bytes(socket.inet_aton("127.0.0.1"), "little")
    ports: list[int] = []
    for row in rows_ptr.contents:
        if int(row.dwOwningPid) in pids and int(row.dwLocalAddr) == loopback_nbo:
            port = socket.ntohs(int(row.dwLocalPort) & 0xFFFF)
            ports.append(port)
    return sorted(set(ports))


def find_visible_windows(pids: set[int]) -> list[tuple[int, str]]:
    found: list[tuple[int, str]] = []

    @WNDENUMPROC
    def _cb(hwnd, _lparam):
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value in pids and user32.IsWindowVisible(hwnd):
            length = user32.GetWindowTextLengthW(hwnd)
            if length > 0:
                buf = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buf, length + 1)
                if "DeskConvert" in buf.value:
                    found.append((int(hwnd), buf.value))
        return True

    user32.EnumWindows(_cb, 0)
    return found


def check_window_not_hung(hwnd: int, timeout_ms: int = 2000) -> tuple[bool, str]:
    if bool(user32.IsHungAppWindow(hwnd)):
        return False, f"IsHungAppWindow({hex(hwnd)}) returned True (window is Not Responding)"
    res = wintypes.DWORD()
    rc = user32.SendMessageTimeoutW(
        hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG, timeout_ms, ctypes.byref(res)
    )
    if rc == 0:
        return False, f"SendMessageTimeoutW(WM_NULL) timed out/aborted on {hex(hwnd)}"
    return True, "responsive"


def verify_local_http_server(port: int) -> None:
    url = f"http://127.0.0.1:{port}/index.html"
    with urllib.request.urlopen(url, timeout=5) as resp:
        body = resp.read()
        if resp.status != 200:
            raise RuntimeError(f"Expected HTTP 200 from {url}, got {resp.status}")
        if b"DeskConvert" not in body:
            raise RuntimeError(f"Unexpected HTML body from {url}")
        if resp.headers.get("X-Content-Type-Options") != "nosniff":
            raise RuntimeError("Missing X-Content-Type-Options: nosniff on local server")
        if resp.headers.get("Access-Control-Allow-Origin") is not None:
            raise RuntimeError("Unexpected wildcard Access-Control-Allow-Origin on local server")

    # Confirm /js_api/* POST is blocked (405)
    post_req = urllib.request.Request(
        f"http://127.0.0.1:{port}/js_api/smoke-probe",
        data=b"{}",
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        urllib.request.urlopen(post_req, timeout=5)
        raise RuntimeError("POST /js_api/smoke-probe unexpectedly succeeded")
    except urllib.error.HTTPError as err:
        if err.code != 405:
            raise RuntimeError(f"Expected HTTP 405 on POST /js_api/smoke-probe, got {err.code}") from None


def run_smoke_test(exe_path: str, soak_seconds: float = 20.0) -> int:
    if not os.path.isfile(exe_path):
        print(f"FAIL: Executable not found at {exe_path}", file=sys.stderr)
        return 1

    print(f"[smoke] Launching frozen executable: {exe_path}", flush=True)
    t0 = time.monotonic()
    proc = subprocess.Popen(
        [exe_path],
        cwd=os.path.dirname(os.path.abspath(exe_path)),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    server_verified = False
    last_server_error: str | None = None
    main_hwnd: int | None = None

    try:
        # Phase 1: Wait up to 20s for both local HTTP server and visible main window
        deadline_startup = t0 + 20.0
        while time.monotonic() < deadline_startup:
            if proc.poll() is not None:
                out = proc.stdout.read() if proc.stdout else ""
                print(f"FAIL: Process exited prematurely (code={proc.returncode}):\n{out}", file=sys.stderr)
                return 1

            pids = get_process_tree_pids(proc.pid)
            if not server_verified:
                # Prioritize root process ports first, then any child process ports
                root_ports = find_loopback_ports_for_pids({proc.pid})
                other_ports = [p for p in find_loopback_ports_for_pids(pids) if p not in root_ports]
                for p in root_ports + other_ports:
                    try:
                        verify_local_http_server(p)
                        server_verified = True
                        print(
                            f"[smoke] [{time.monotonic() - t0:4.1f}s] Local HTTP server verified at http://127.0.0.1:{p}/index.html (200 OK)",
                            flush=True,
                        )
                        break
                    except Exception as exc:
                        last_server_error = f"port {p}: {exc}"

            if main_hwnd is None:
                wins = find_visible_windows(pids)
                if wins:
                    main_hwnd, title = wins[0]
                    print(
                        f"[smoke] [{time.monotonic() - t0:4.1f}s] Main window visible: hwnd={hex(main_hwnd)} title={title!r}",
                        flush=True,
                    )
            elif bool(user32.IsHungAppWindow(main_hwnd)):
                print(
                    f"FAIL: Window hung during startup at {time.monotonic() - t0:.1f}s — "
                    f"IsHungAppWindow({hex(main_hwnd)}) returned True (window is Not Responding)",
                    file=sys.stderr,
                )
                return 1

            if server_verified and main_hwnd is not None:
                break
            time.sleep(0.5)

        if not server_verified:
            detail = f" (last error: {last_server_error})" if last_server_error else ""
            print(f"FAIL: Timed out waiting for DeskConvert local HTTP server{detail}.", file=sys.stderr)
            return 1
        if main_hwnd is None:
            print("FAIL: Timed out waiting for DeskConvert main window.", file=sys.stderr)
            return 1

        # Phase 2: Wait a full `soak_seconds` (20s) after server + window startup, checking responsiveness
        target_end = time.monotonic() + soak_seconds
        while True:
            now = time.monotonic()
            if proc.poll() is not None:
                out = proc.stdout.read() if proc.stdout else ""
                print(
                    f"FAIL: Process died at {now - t0:.1f}s (code={proc.returncode}):\n{out}",
                    file=sys.stderr,
                )
                return 1

            ok, detail = check_window_not_hung(main_hwnd)
            if not ok:
                print(f"FAIL: Window hung at {now - t0:.1f}s — {detail}", file=sys.stderr)
                return 1

            if now >= target_end:
                break
            time.sleep(1.0)

        # Final explicit post-20s assertion
        elapsed = time.monotonic() - t0
        if proc.poll() is not None:
            print(f"FAIL: Process not alive after {elapsed:.1f}s.", file=sys.stderr)
            return 1
        ok, detail = check_window_not_hung(main_hwnd)
        if not ok:
            print(f"FAIL: Window hung after {elapsed:.1f}s — {detail}", file=sys.stderr)
            return 1

        print(
            f"[smoke] [{elapsed:4.1f}s] PASS: Process alive (pid={proc.pid}) and IsHungAppWindow==False.",
            flush=True,
        )

        # Phase 3: Graceful WM_CLOSE shutdown
        user32.PostMessageW(main_hwnd, WM_CLOSE, 0, 0)
        try:
            exit_code = proc.wait(timeout=8.0)
        except subprocess.TimeoutExpired:
            print("FAIL: Window did not close within 8s of WM_CLOSE (shutdown hang).", file=sys.stderr)
            proc.kill()
            return 1

        print(f"[smoke] Cleanly closed DeskConvert.exe (exit_code={exit_code}).", flush=True)
        return 0
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                proc.kill()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="20-second frozen GUI & HTTP smoke test for DeskConvert.exe")
    parser.add_argument("--exe", default=DEFAULT_EXE_PATH, help="Path to built DeskConvert.exe")
    parser.add_argument("--seconds", type=float, default=20.0, help="Soak duration in seconds (default: 20)")
    args = parser.parse_args(argv)
    return run_smoke_test(args.exe, args.seconds)


if __name__ == "__main__":
    raise SystemExit(main())
