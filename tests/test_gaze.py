"""Gaze chat: reading Twitch lines, and look → button → overlay."""

from fastapi import FastAPI
from fastapi.testclient import TestClient

from gazechat import routes
from gazechat.feed import parse_line, split_emotes


def test_parse_line_keeps_name_colour_and_id():
    line = (
        "@badge-info=;color=#1E90FF;display-name=Sal_The_Owl;emotes=;id=abc-123;mod=0 "
        ":sal_the_owl!sal_the_owl@sal_the_owl.tmi.twitch.tv PRIVMSG #somechannel :hello there"
    )
    msg = parse_line(line)
    assert msg["id"] == "abc-123"
    assert msg["user"] == "Sal_The_Owl"
    assert msg["color"] == "#1E90FF"
    assert msg["text"] == "hello there"
    assert msg["parts"] == [{"t": "hello there"}]


def test_parse_line_without_tags_or_colour_still_reads():
    msg = parse_line(":bob!bob@bob.tmi.twitch.tv PRIVMSG #chan :hi")
    assert msg["user"] == "bob"
    assert msg["color"].startswith("#")
    assert msg["id"]


def test_parse_line_ignores_what_is_not_chat():
    assert parse_line("PING :tmi.twitch.tv") is None
    assert parse_line(":tmi.twitch.tv 001 justinfan123 :Welcome, GLHF!") is None


def test_parse_line_unwraps_me_actions():
    msg = parse_line(":bob!bob@bob.tmi.twitch.tv PRIVMSG #chan :\x01ACTION waves\x01")
    assert msg["text"] == "waves"


def test_split_emotes_cuts_text_around_emotes():
    text = "Kappa hello Kappa"
    parts = split_emotes(text, "25:0-4,12-16")
    assert parts == [{"e": "25", "n": "Kappa"}, {"t": " hello "}, {"e": "25", "n": "Kappa"}]


def test_split_emotes_counts_characters_not_bytes():
    text = "😀 Kappa"
    assert split_emotes(text, "25:2-6") == [{"t": "😀 "}, {"e": "25", "n": "Kappa"}]


def test_split_emotes_skips_ranges_outside_the_text():
    assert split_emotes("hi", "25:5-9") == [{"t": "hi"}]


def _client():
    app = FastAPI()
    app.include_router(routes.router)
    return TestClient(app)


def test_looked_at_message_reaches_the_overlay_on_trigger():
    routes._selected = None
    client = _client()
    msg = {"id": "m1", "user": "froggo", "color": "#3CCB7F", "text": "ribbit", "parts": [{"t": "ribbit"}]}

    with client.websocket_connect("/ws/gaze/overlay") as overlay, client.websocket_connect(
        "/ws/gaze?channel=demo"
    ) as window:
        assert window.receive_json() == {"type": "hello", "channel": "demo"}

        # Nothing looked at yet: the button does nothing.
        assert client.get("/api/gaze/trigger").json()["shown"] is None

        window.send_json({"type": "select", "msg": msg})
        # The select is handled on the server's loop; ask until it has landed.
        for _ in range(50):
            if client.get("/api/gaze/status").json()["selected"]:
                break
        assert client.post("/api/gaze/trigger").json()["shown"] == "m1"

        assert overlay.receive_json() == {"type": "gaze_show", "msg": msg}
        # The window hears it was shown (chat batches may arrive first).
        for _ in range(200):
            data = window.receive_json()
            if data["type"] == "shown":
                assert data["id"] == "m1"
                break
        else:
            raise AssertionError("window never heard 'shown'")


def test_demo_channel_sends_chat_in_batches():
    client = _client()
    with client.websocket_connect("/ws/gaze?channel=demo") as window:
        assert window.receive_json()["type"] == "hello"
        data = window.receive_json()
        assert data["type"] == "chat"
        assert {"id", "user", "color", "text", "parts"} <= set(data["msgs"][0])


def test_bad_channel_name_is_refused():
    client = _client()
    with client.websocket_connect("/ws/gaze?channel=not%20a%20channel") as window:
        assert window.receive_json()["type"] == "error"
