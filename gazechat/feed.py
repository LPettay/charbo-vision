"""Raw, unfiltered Twitch chat for the gaze chat window.

Reads a channel anonymously (no token) over Twitch's IRC WebSocket and keeps
the display name, name colour and emotes of each message, shown as they are.

The channel name ``demo`` gives a made-up fast chat, for trying the window
when no stream is live.
"""

import asyncio
import itertools
import logging
import random
import re
import uuid
from typing import Awaitable, Callable

import websockets

log = logging.getLogger(__name__)

TWITCH_IRC_WS = "wss://irc-ws.chat.twitch.tv:443"

_LINE_RE = re.compile(r"^(?:@(?P<tags>\S+) )?:(?P<login>\w+)!\S+ PRIVMSG #\S+ :(?P<text>.*)$")
_ACTION_RE = re.compile(r"^\x01ACTION (.*)\x01$")

# Twitch gives users without a chosen colour one of these, by name.
_DEFAULT_COLOURS = [
    "#FF4A4A", "#4A9CFF", "#3CCB7F", "#E0A030", "#FF7F50", "#9ACD32", "#FF69B4",
    "#B48CFF", "#5FD3D3", "#F0D060", "#FF8AD8", "#7FB0FF", "#6EE7A8", "#FFA36C",
]

OnMessage = Callable[[dict], Awaitable[None]]


def _colour_for(login: str) -> str:
    return _DEFAULT_COLOURS[sum(login.encode()) % len(_DEFAULT_COLOURS)]


def _parse_tags(raw: str | None) -> dict[str, str]:
    if not raw:
        return {}
    tags = {}
    for pair in raw.split(";"):
        key, _, value = pair.partition("=")
        tags[key] = value
    return tags


def split_emotes(text: str, emotes_tag: str) -> list[dict]:
    """Split a message into text parts and emote parts.

    ``emotes_tag`` is Twitch's ``emotes`` tag, e.g. ``25:0-4,12-16/1902:6-10``.
    Positions count Unicode code points, which is how Python indexes strings.
    """
    ranges = []
    for group in filter(None, emotes_tag.split("/")):
        emote_id, _, spans = group.partition(":")
        for span in filter(None, spans.split(",")):
            start, _, end = span.partition("-")
            if start.isdigit() and end.isdigit():
                ranges.append((int(start), int(end) + 1, emote_id))
    ranges.sort()

    parts: list[dict] = []
    pos = 0
    for start, end, emote_id in ranges:
        if start < pos or end > len(text):
            continue
        if start > pos:
            parts.append({"t": text[pos:start]})
        parts.append({"e": emote_id, "n": text[start:end]})
        pos = end
    if pos < len(text):
        parts.append({"t": text[pos:]})
    return parts


def parse_line(line: str) -> dict | None:
    """Turn one IRC line into a chat message, or None if it is not chat."""
    m = _LINE_RE.match(line)
    if not m:
        return None
    tags = _parse_tags(m.group("tags"))
    text = m.group("text")
    action = _ACTION_RE.match(text)
    if action:
        text = action.group(1)
    text = text.strip()
    if not text:
        return None
    login = m.group("login")
    return {
        "id": tags.get("id") or uuid.uuid4().hex,
        "user": tags.get("display-name") or login,
        "color": tags.get("color") or _colour_for(login),
        "text": text,
        "parts": split_emotes(text, tags.get("emotes", "")),
    }


class TwitchFeed:
    """Anonymous reader of one channel's chat. Reconnects by itself."""

    def __init__(self, channel: str, on_message: OnMessage):
        self.channel = channel.lstrip("#").lower()
        self._on_message = on_message
        self.connected = False

    async def run(self):
        while True:
            try:
                await self._listen()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 — any drop means reconnect
                log.warning("Gaze feed #%s dropped: %s — reconnecting", self.channel, e)
            self.connected = False
            await asyncio.sleep(3)

    async def _listen(self):
        async with websockets.connect(TWITCH_IRC_WS) as ws:
            await ws.send("CAP REQ :twitch.tv/tags")
            await ws.send(f"NICK justinfan{random.randint(10000, 99999)}")
            await ws.send(f"JOIN #{self.channel}")
            self.connected = True
            log.info("Gaze feed reading #%s", self.channel)
            async for raw in ws:
                for line in raw.split("\r\n"):
                    if line.startswith("PING"):
                        await ws.send(line.replace("PING", "PONG", 1))
                        continue
                    msg = parse_line(line)
                    if msg:
                        await self._on_message(msg)


_DEMO_USERS = [
    "pixelmoth", "GrumpyTeapot", "sal_the_owl", "NoodleKnight", "quietriver", "BigLarry42",
    "moss_goblin", "tinfoilhatcat", "Jellybeans_", "ctrl_alt_defeat", "waffle_iron", "oldmanyells",
    "definitely_a_bot", "SpaghettiWestern", "lowbattery", "froggo", "mintcondition", "TheRealDave",
]
_DEMO_LINES = [
    "LOL", "no way", "that was so close", "play the other one next", "W", "L take",
    "can you explain what just happened?", "first time here, this is great", "do the voice again",
    "what keyboard is that", "he's going to fall off the map again isn't he",
    "chat is moving so fast nobody will see that I like soup", "CLIP IT", "hahahaha",
    "wait go back, there was a chest behind the waterfall", "how long have you been streaming today?",
    "this is the best run so far", "my cat just sat on my keyboard sdfkjhsdf", "pog",
    "what's the plan after this game?", "left, LEFT, the other left", "ok that was actually clean",
    "question: would you rather fight one horse-sized duck or a hundred duck-sized horses",
    "greetings from Portland", "the music in this level slaps", "skill issue", "true", "+1",
]


class DemoFeed:
    """Made-up fast chat, for trying the window without a live stream."""

    def __init__(self, on_message: OnMessage, per_second: float = 8.0):
        self.channel = "demo"
        self._on_message = on_message
        self._per_second = per_second
        self.connected = True

    async def run(self):
        for n in itertools.count(1):
            await asyncio.sleep(random.expovariate(self._per_second))
            login = random.choice(_DEMO_USERS)
            text = random.choice(_DEMO_LINES)
            await self._on_message(
                {
                    "id": f"demo-{n}",
                    "user": login,
                    "color": _colour_for(login),
                    "text": text,
                    "parts": [{"t": text}],
                }
            )


def make_feed(channel: str, on_message: OnMessage):
    if channel == "demo":
        return DemoFeed(on_message)
    return TwitchFeed(channel, on_message)
