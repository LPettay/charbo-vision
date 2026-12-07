# charbo-vision

Pick a Twitch chat message by **looking at it**, and it pops up on stream in OBS.

A chat window you read with a Tobii eye tracker. The message under your eyes is highlighted. Press a button (Stream Deck, foot pedal, Space) or rest your eyes on the message's ➤ for two seconds, and that message appears in an OBS browser source, said by a little character in the chatter's name colour.

This is a working demo, not a finished product.

## What it does

- **Chat flows** while nobody is looking at the window.
- **It holds still** the moment eyes land on it. New messages wait and are counted ("HELD · 37 new").
- **The message under the eyes is picked** and outlined. Look at another and the pick follows.
- **Look at ▲ or ▼** to scroll back or forward. Looking at ▼ once caught up lets chat flow again.
- **Press the button** and the picked message pops up in OBS.
- **Or send by looking:** rest your eyes on a message's ➤ for 2 seconds. A ring fills as you look; glancing away cancels. `?dwell=3000` changes the time, `?dwell=0` turns it off.
- **Tune it to your eyes:** press `C`. The window lights up its own controls one at a time (the arrows, and on five messages the name, the text and the ➤) and you look at each, about 30 seconds. It then corrects the tracker's reading, edges included, and remembers it. `Shift+R` clears it.
- **Row size:** `]` makes rows bigger and `[` smaller. Bigger rows are easier to hit with the eyes.
- **Change channel:** the ⚙ button takes a Twitch channel name or link. `demo` is a made-up fast chat.
- **Looking away** keeps the pick for 4 seconds (time to find the button), then chat flows again.
- **No tracker?** The mouse stands in: hover is the eyes, a click sends.

## What you need

- Windows, with a **Tobii Eye Tracker 5** set up and calibrated in the Tobii Experience app
- Python 3.10 or newer
- OBS

No Twitch login is needed; chat is read anonymously.

## Run it

1. Install and start the server:
   ```
   pip install -r requirements.txt
   python -m gazechat
   ```
2. Start the eye tracker helper (Windows, no extra packages):
   ```
   python tools\tobii_gaze.py
   ```
3. Open `http://localhost:8500/gaze` **on the monitor the tracker is mounted on**. `F` for full screen. Pick your channel with ⚙, then press `C` to tune it to your eyes.
4. In OBS, add a Browser Source: `http://localhost:8500/gaze/overlay`, 1920x1080.
5. For a button, use anything that opens `http://localhost:8500/api/gaze/trigger`. On a Stream Deck that is the built-in **Website** action with "Access in background" ticked.

To try it with no tracker at all, do steps 1, 3 and 4 and use the mouse.

## Sending the message somewhere else

The trigger is the easy part to swap. `show_message()` in `gazechat/routes.py` is the one place a picked message leaves the app; today it goes to the bundled overlay. A picked message looks like:

```json
{"id": "...", "user": "SomeChatter", "color": "#FF7F50", "text": "hello", "parts": [{"t": "hello"}]}
```

Point that at your own pop-up system (an HTTP call, a websocket) and the rest stays the same.

## Things to know

- The tracker sees one monitor. The chat window has to be on it.
- Keep the browser at 100% zoom.
- The helper loads Tobii's `tobii_stream_engine.dll` from `C:\Program Files\Tobii\Tobii EyeX\`; pass `--dll` if yours is elsewhere. The Windows service `TobiiIS5LEYETRACKER5` must be running or no tracker is found.
- Eye calibration itself is done in Tobii's app; other programs are not allowed to start it. The tune-up here is a correction on top.
- Keys in the window: `Space` send, `C` tune, `[` `]` row size, `G` gaze dot, `M` mouse as eyes, `F` full screen, `H` hide the help, `Alt+arrows` nudge.

## Where the code is

| Part | Place |
|------|-------|
| Twitch reader | `gazechat/feed.py` |
| Endpoints | `gazechat/routes.py` |
| Chat window (all the eye logic) | `web/gaze/chat.js` |
| OBS overlay | `web/gaze/overlay.*` |
| Eye tracker helper | `tools/tobii_gaze.py` |
| Tests | `tests/test_gaze.py` (`python -m pytest tests`) |
