"""TetherPad server.

- Serves the phone frontend over HTTP (port 8000).
- Receives touch input over WebSocket (port 8765).
- Applies mouse, scroll and keyboard actions with pynput.
- Sets up `adb reverse` so an Android phone can connect over USB.
"""

import argparse
import asyncio
import json
import os
import queue
import shutil
import socket
import subprocess
import threading
from pathlib import Path

from aiohttp import web
import websockets
from pynput.keyboard import Controller as KeyboardController, Key
from pynput.mouse import Button, Controller as MouseController

HTTP_PORT = 8000
WS_PORT = 8765
STATIC_DIR = Path(__file__).resolve().parent / "static"

MAX_MESSAGE = 4096   # bytes per WebSocket frame
MAX_TEXT = 256       # characters per typed text message
SCROLL_DIVISOR = 25.0  # frontend sends pixels; 25 px = one wheel step

BUTTONS = {"l": Button.left, "r": Button.right, "m": Button.middle}
KEYS = {
    "enter": Key.enter,
    "backspace": Key.backspace,
    "tab": Key.tab,
    "esc": Key.esc,
    "delete": Key.delete,
    "space": Key.space,
    "left": Key.left,
    "right": Key.right,
    "up": Key.up,
    "down": Key.down,
    "home": Key.home,
    "end": Key.end,
}


def screen_size():
    if os.name == "nt":
        import ctypes

        user32 = ctypes.windll.user32
        return user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    return 1920, 1080


class InputController:
    """Runs every pynput call on one worker thread.

    pynput calls can block or fail on some OS setups, so the asyncio loop
    only puts actions in a queue and never waits for the OS.
    """

    def __init__(self):
        self.mouse = MouseController()
        self.keyboard = KeyboardController()
        self.queue = queue.Queue()
        self._scroll_x = 0.0
        self._scroll_y = 0.0
        self._fx = None  # float cursor position, keeps sub-pixel remainders
        self._fy = None
        self._last_set = None
        threading.Thread(target=self._worker, daemon=True).start()

    # -- called from the asyncio loop ---------------------------------------
    def handle(self, msg):
        t = msg.get("t")
        if t == "m":
            self.queue.put(("move", _num(msg.get("x")), _num(msg.get("y"))))
        elif t == "c":
            self.queue.put(("click", str(msg.get("b", "l"))))
        elif t == "d":
            self.queue.put(("down", str(msg.get("b", "l"))))
        elif t == "u":
            self.queue.put(("up", str(msg.get("b", "l"))))
        elif t == "s":
            self.queue.put(("scroll", _num(msg.get("x")), _num(msg.get("y"))))
        elif t == "hk":
            self.queue.put(("hotkey", str(msg.get("v", ""))))
        elif t == "key":
            self.queue.put(("key", str(msg.get("k", ""))))
        elif t == "txt":
            self.queue.put(("text", str(msg.get("v", ""))[:MAX_TEXT]))

    # -- worker --------------------------------------------------------------
    def _worker(self):
        while True:
            action, *args = self.queue.get()
            try:
                self._run(action, *args)
            except Exception as exc:  # keep the worker alive on any OS error
                print(f"[warn] {action} failed: {exc}", flush=True)

    def _run(self, action, *args):
        if action == "move":
            self._move(*args)
        elif action == "click":
            btn = BUTTONS.get(args[0])
            if btn:
                self.mouse.click(btn)
        elif action == "down":
            btn = BUTTONS.get(args[0])
            if btn:
                self.mouse.press(btn)
        elif action == "up":
            btn = BUTTONS.get(args[0])
            if btn:
                self.mouse.release(btn)
        elif action == "scroll":
            self._scroll(*args)
        elif action == "hotkey":
            if args[0] == "back":
                self._chord(Key.alt_l, Key.left)
            elif args[0] == "forward":
                self._chord(Key.alt_l, Key.right)
        elif action == "key":
            key = KEYS.get(args[0])
            if key:
                self.keyboard.press(key)
                self.keyboard.release(key)
        elif action == "text":
            self._type_text(args[0])

    def _move(self, dx, dy):
        if dx == 0 and dy == 0:
            return
        cur_x, cur_y = self.mouse.position
        cur = (cur_x, cur_y)
        # If the physical mouse moved (or on first use), resync from the OS.
        if self._fx is None or self._last_set != cur:
            self._fx, self._fy = float(cur_x), float(cur_y)
        sw, sh = screen_size()
        self._fx = min(max(self._fx + dx, 0.0), float(sw - 1))
        self._fy = min(max(self._fy + dy, 0.0), float(sh - 1))
        nx, ny = int(round(self._fx)), int(round(self._fy))
        if (nx, ny) != cur:
            self.mouse.position = (nx, ny)
            self._last_set = (nx, ny)
        else:
            self._last_set = cur

    def _scroll(self, dx, dy):
        self._scroll_x += dx / SCROLL_DIVISOR
        self._scroll_y += dy / SCROLL_DIVISOR
        sx = int(self._scroll_x)
        sy = int(self._scroll_y)
        if sx or sy:
            self._scroll_x -= sx
            self._scroll_y -= sy
            self.mouse.scroll(sx, sy)

    def _chord(self, *keys):
        for key in keys:
            self.keyboard.press(key)
        for key in reversed(keys):
            self.keyboard.release(key)

    def _type_text(self, text):
        lines = text.split("\n")
        for i, line in enumerate(lines):
            if i:
                self.keyboard.press(Key.enter)
                self.keyboard.release(Key.enter)
            if line:
                self.keyboard.type(line)


def _num(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


controller = None


async def ws_handler(ws, path=None):
    peer = getattr(ws, "remote_address", None)
    print(f"[ws] client connected: {peer}", flush=True)
    try:
        async for raw in ws:
            if isinstance(raw, bytes) or len(raw) > MAX_MESSAGE:
                continue
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if isinstance(msg, dict):
                controller.handle(msg)
    except websockets.ConnectionClosed:
        pass
    finally:
        print(f"[ws] client disconnected: {peer}", flush=True)


async def index(request):
    return web.FileResponse(
        STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"}
    )


def make_app():
    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_static("/", STATIC_DIR)
    return app


def local_ip():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


def print_qr(url):
    try:
        import qrcode

        qr = qrcode.QRCode(border=1)
        qr.add_data(url)
        qr.make(fit=True)
        qr.print_ascii(invert=True)
    except Exception:
        print("(Install the 'qrcode' package to show a QR code here.)")


def setup_adb():
    adb = shutil.which("adb")
    if not adb:
        print("[usb] adb not found in PATH. Install Android platform-tools for USB mode.")
        return
    ok = True
    for port in (HTTP_PORT, WS_PORT):
        try:
            res = subprocess.run(
                [adb, "reverse", f"tcp:{port}", f"tcp:{port}"],
                capture_output=True,
                text=True,
                timeout=10,
            )
            if res.returncode != 0:
                ok = False
                detail = (res.stderr or res.stdout).strip()
                print(f"[usb] adb reverse tcp:{port} failed: {detail}")
        except (OSError, subprocess.TimeoutExpired) as exc:
            ok = False
            print(f"[usb] adb reverse tcp:{port} failed: {exc}")
    if ok:
        print("[usb] adb reverse is active. Open http://localhost:8000 on the phone.")
        print("[usb] Run the server again after you reconnect the USB cable.")
    else:
        print("[usb] USB mode is off. Enable USB debugging, connect the phone, retry.")


async def run(args):
    global controller
    controller = InputController()
    app = make_app()
    ip = local_ip()

    print("TetherPad starting...")
    if not args.no_adb:
        setup_adb()

    async with websockets.serve(ws_handler, "0.0.0.0", WS_PORT, max_size=MAX_MESSAGE):
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "0.0.0.0", HTTP_PORT)
        await site.start()
        try:
            print()
            print(f"  Wi-Fi :  http://{ip}:{HTTP_PORT}")
            print(f"  USB   :  http://localhost:{HTTP_PORT}  (with adb reverse, phone only)")
            print(f"  WS    :  ws://{ip}:{WS_PORT}")
            print("  Press Ctrl+C to stop.")
            print()
            print_qr(f"http://{ip}:{HTTP_PORT}")
            print(flush=True)
            await asyncio.Event().wait()
        finally:
            await runner.cleanup()


def main():
    parser = argparse.ArgumentParser(description="TetherPad server")
    parser.add_argument(
        "--no-adb", action="store_true", help="skip the adb reverse USB setup"
    )
    args = parser.parse_args()
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        print("\nTetherPad stopped.")


if __name__ == "__main__":
    main()
