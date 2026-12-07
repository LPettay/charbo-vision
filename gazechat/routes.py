"""Gaze chat endpoints.

- ``GET  /gaze``              the chat window the streamer looks at
- ``GET  /gaze/overlay``      the OBS browser source that shows the picked message
- ``WS   /ws/gaze``           chat feed to the window; the window reports what is looked at
- ``WS   /ws/gaze/overlay``   picked messages to the overlay
- ``GET|POST /api/gaze/trigger``  the button: show the message being looked at
- ``GET  /api/gaze/status``

A feed for a channel starts when the first window for it opens and stops when
the last one closes.
"""

import asyncio
import json
import logging
import os
import re

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse

from pathlib import Path

from gazechat.feed import make_feed

log = logging.getLogger(__name__)

router = APIRouter()

WEB_DIR = Path(__file__).resolve().parent.parent / "web"
GAZE_WEB_DIR = WEB_DIR / "gaze"
DEFAULT_CHANNEL = os.environ.get("GAZE_CHANNEL", "") or "demo"
BATCH_SECONDS = 0.1
_CHANNEL_RE = re.compile(r"^[a-z0-9_]{1,25}$")


class _Channel:
    """One channel's feed and the windows watching it."""

    def __init__(self, name: str):
        self.name = name
        self.clients: set[WebSocket] = set()
        self.pending: list[dict] = []
        self.feed = make_feed(name, self._on_message)
        self.tasks = [asyncio.create_task(self.feed.run()), asyncio.create_task(self._flush_loop())]

    async def _on_message(self, msg: dict):
        self.pending.append(msg)

    async def _flush_loop(self):
        """Send chat to windows in small batches, so fast chat is a few sends a second."""
        while True:
            await asyncio.sleep(BATCH_SECONDS)
            if not self.pending:
                continue
            batch, self.pending = self.pending, []
            await _send_all(self.clients, {"type": "chat", "msgs": batch})

    def stop(self):
        for task in self.tasks:
            task.cancel()


_channels: dict[str, _Channel] = {}
_overlay_clients: set[WebSocket] = set()
_selected: dict | None = None  # the message being looked at, as last reported by a window
_last_shown: dict | None = None


async def _send_all(clients: set[WebSocket], data: dict):
    payload = json.dumps(data)
    dead = set()
    for ws in list(clients):
        try:
            await ws.send_text(payload)
        except Exception:  # noqa: BLE001 — a closed socket is dropped
            dead.add(ws)
    clients.difference_update(dead)


async def show_message(msg: dict) -> dict:
    """Put a message on stream and tell every window it was shown."""
    global _last_shown
    _last_shown = msg
    await _send_all(_overlay_clients, {"type": "gaze_show", "msg": msg})
    for channel in _channels.values():
        await _send_all(channel.clients, {"type": "shown", "id": msg.get("id")})
    log.info("Gaze show: %s: %s", msg.get("user"), str(msg.get("text"))[:80])
    return msg


# --- Pages ---


def _page(name: str):
    path = GAZE_WEB_DIR / name
    if path.exists():
        return FileResponse(str(path), media_type="text/html", headers={"Cache-Control": "no-store"})
    return JSONResponse(status_code=404, content={"error": f"{name} not found"})


@router.get("/gaze")
async def gaze_chat_page():
    return _page("chat.html")


@router.get("/gaze/overlay")
async def gaze_overlay_page():
    return _page("overlay.html")


# --- The button ---


@router.api_route("/api/gaze/trigger", methods=["GET", "POST"])
async def trigger():
    """Show the message being looked at. GET works too, so a Stream Deck
    "Website" action set to open in the background can press it."""
    if not _selected:
        return JSONResponse({"shown": None, "reason": "no message is being looked at"})
    msg = await show_message(_selected)
    return {"shown": msg["id"], "user": msg.get("user"), "text": msg.get("text")}


@router.post("/api/gaze/hide")
async def hide():
    await _send_all(_overlay_clients, {"type": "gaze_hide"})
    return {"hidden": True}


@router.get("/api/gaze/status")
async def status():
    return {
        "default_channel": DEFAULT_CHANNEL,
        "channels": {
            name: {"windows": len(ch.clients), "connected": ch.feed.connected} for name, ch in _channels.items()
        },
        "overlays": len(_overlay_clients),
        "selected": _selected,
        "last_shown": _last_shown,
    }


# --- Sockets ---


@router.websocket("/ws/gaze")
async def ws_chat(ws: WebSocket, channel: str = ""):
    global _selected
    name = (channel or DEFAULT_CHANNEL).lstrip("#").lower()
    await ws.accept()
    if not _CHANNEL_RE.match(name):
        await ws.send_text(json.dumps({"type": "error", "error": f"bad channel name: {name}"}))
        await ws.close()
        return

    ch = _channels.get(name)
    if ch is None:
        ch = _channels[name] = _Channel(name)
    ch.clients.add(ws)
    await ws.send_text(json.dumps({"type": "hello", "channel": name}))

    try:
        while True:
            data = json.loads(await ws.receive_text())
            kind = data.get("type")
            if kind == "select":
                _selected = data.get("msg") or None
            elif kind == "show" and data.get("msg"):
                _selected = data["msg"]
                await show_message(data["msg"])
            elif kind == "tune":
                # What a tune-up measured, kept in the log to judge the tracker by.
                log.warning("gaze tune-up: %s %s", data.get("note"), json.dumps(data.get("report")))
    except (WebSocketDisconnect, json.JSONDecodeError):
        pass
    finally:
        ch.clients.discard(ws)
        if not ch.clients and _channels.get(name) is ch:
            ch.stop()
            del _channels[name]


@router.websocket("/ws/gaze/overlay")
async def ws_overlay(ws: WebSocket):
    await ws.accept()
    _overlay_clients.add(ws)
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        _overlay_clients.discard(ws)
