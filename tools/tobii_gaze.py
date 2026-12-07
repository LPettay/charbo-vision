"""Tobii gaze helper (Windows): reads where you are looking and serves it to the gaze chat window.

Run it with Windows Python (no packages needed):

    python tools\\tobii_gaze.py

It loads Tobii's own Stream Engine library, which comes with the Tobii
software, and streams gaze points as Server-Sent Events on
http://127.0.0.1:8527/events. The chat window (web/gaze/chat.js) reads that.

Each event: {"x": 0..1, "y": 0..1, "valid": bool}
x and y are positions on the monitor the tracker is set up on (0,0 is its top
left). The chat window has to be on that monitor — the tracker sees no other —
so the page works out where on itself the gaze lands from its own position.

The Tobii device service must be running (Windows service
"TobiiIS5LEYETRACKER5" for an Eye Tracker 5); without it no device is found.
"""

import argparse
import ctypes as C
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_DLL = r"C:\Program Files\Tobii\Tobii EyeX\tobii_stream_engine.dll"
FIELD_OF_USE_INTERACTIVE = 1
VALID = 1


# --- Gaze ---


class _GazePoint(C.Structure):
    _fields_ = [("timestamp_us", C.c_int64), ("validity", C.c_int), ("xy", C.c_float * 2)]


_URL_CB = C.CFUNCTYPE(None, C.c_char_p, C.c_void_p)
_GAZE_CB = C.CFUNCTYPE(None, C.POINTER(_GazePoint), C.c_void_p)


class Gaze:
    """Latest gaze point, shared between the tracker thread and web clients."""

    def __init__(self):
        self.cond = threading.Condition()
        self.seq = 0
        self.point = {"x": 0.0, "y": 0.0, "valid": False}
        self.device = "none"

    def publish(self, x: float, y: float, valid: bool):
        with self.cond:
            self.seq += 1
            self.point = {"x": round(x, 4), "y": round(y, 4), "valid": valid}
            self.cond.notify_all()


def track(gaze: Gaze, dll_path: str):
    """Read the tracker forever. Reconnects when the device goes away."""
    se = C.CDLL(dll_path)
    se.tobii_error_message.restype = C.c_char_p
    se.tobii_error_message.argtypes = [C.c_int]
    se.tobii_api_create.argtypes = [C.POINTER(C.c_void_p), C.c_void_p, C.c_void_p]
    se.tobii_enumerate_local_device_urls.argtypes = [C.c_void_p, _URL_CB, C.c_void_p]
    se.tobii_device_create.argtypes = [C.c_void_p, C.c_char_p, C.c_int, C.POINTER(C.c_void_p)]
    se.tobii_gaze_point_subscribe.argtypes = [C.c_void_p, _GAZE_CB, C.c_void_p]
    se.tobii_wait_for_callbacks.argtypes = [C.c_int, C.POINTER(C.c_void_p)]
    se.tobii_device_process_callbacks.argtypes = [C.c_void_p]
    se.tobii_device_destroy.argtypes = [C.c_void_p]

    def err(code):
        return se.tobii_error_message(code).decode()

    api = C.c_void_p()
    code = se.tobii_api_create(C.byref(api), None, None)
    if code:
        print(f"Tobii library would not start: {err(code)}", flush=True)
        return

    def on_gaze(pointer, _data):
        g = pointer.contents
        gaze.publish(g.xy[0], g.xy[1], g.validity == VALID)

    gaze_cb = _GAZE_CB(on_gaze)  # kept alive for as long as the tracker runs

    while True:
        urls: list[str] = []
        url_cb = _URL_CB(lambda url, _data: urls.append(url.decode()))
        se.tobii_enumerate_local_device_urls(api, url_cb, None)
        if not urls:
            gaze.device = "none"
            print("No eye tracker found (is the Tobii service running?) — trying again in 3s", flush=True)
            time.sleep(3)
            continue

        device = C.c_void_p()
        code = se.tobii_device_create(api, urls[0].encode(), FIELD_OF_USE_INTERACTIVE, C.byref(device))
        if code:
            print(f"Could not open {urls[0]}: {err(code)} — trying again in 3s", flush=True)
            time.sleep(3)
            continue
        code = se.tobii_gaze_point_subscribe(device, gaze_cb, None)
        if code:
            print(f"Could not read gaze from {urls[0]}: {err(code)}", flush=True)
            se.tobii_device_destroy(device)
            time.sleep(3)
            continue

        gaze.device = urls[0]
        print(f"Reading gaze from {urls[0]}", flush=True)
        failures = 0
        while failures < 20:
            se.tobii_wait_for_callbacks(1, C.byref(device))
            code = se.tobii_device_process_callbacks(device)
            failures = failures + 1 if code else 0
            if code:
                time.sleep(0.1)
        print(f"Lost the eye tracker ({err(code)}) — reconnecting", flush=True)
        gaze.publish(0.0, 0.0, False)
        se.tobii_device_destroy(device)
        time.sleep(1)


# --- Web ---


def make_handler(gaze: Gaze):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args):  # quiet
            pass

        def _head(self, content_type: str, length: int | None = None):
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            if length is not None:
                self.send_header("Content-Length", str(length))
            self.end_headers()

        def do_GET(self):  # noqa: N802 — http.server's name
            if self.path.startswith("/events"):
                self._events()
                return
            with gaze.cond:
                body = json.dumps({"device": gaze.device, "seq": gaze.seq, **gaze.point}).encode()
            self._head("application/json", len(body))
            self.wfile.write(body)

        def _events(self):
            self._head("text/event-stream")
            seen = -1
            try:
                while True:
                    with gaze.cond:
                        if gaze.seq == seen:
                            gaze.cond.wait(timeout=1.0)
                        fresh = gaze.seq != seen
                        seen = gaze.seq
                        point = dict(gaze.point)
                    if fresh:
                        self.wfile.write(f"data: {json.dumps(point)}\n\n".encode())
                    else:
                        self.wfile.write(b": waiting\n\n")  # keeps the connection open
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionError, OSError):
                pass

    return Handler


def main():
    parser = argparse.ArgumentParser(description="Serve Tobii gaze to the gaze chat window")
    parser.add_argument("--port", type=int, default=8527)
    parser.add_argument("--dll", default=DEFAULT_DLL, help="path to tobii_stream_engine.dll")
    args = parser.parse_args()

    gaze = Gaze()
    threading.Thread(target=track, args=(gaze, args.dll), daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(gaze))
    server.daemon_threads = True
    print(f"Gaze on http://127.0.0.1:{args.port}/events", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
