/**
 * Gaze chat window.
 *
 * Chat flows while nobody is looking. The moment eyes land on it, it holds
 * still and the message under the eyes is picked. Looking at the top or
 * bottom band scrolls. The button (Stream Deck, pedal, Space, or a click)
 * puts the picked message on stream.
 *
 * URL options:
 *   ?channel=name   Twitch channel to read ("demo" is made-up fast chat)
 *   ?gaze=url       where the eye tracker helper serves gaze (tools/tobii_gaze.py)
 *   ?hold=4000      ms the pick stays after the eyes leave (time to find the button)
 *   ?mouse=1        use the mouse as the eyes
 *   ?dwell=2000     ms of looking at a message's send target before it sends (0 turns it off)
 */
(function () {
  'use strict';

  const params = new URLSearchParams(location.search);
  const CHANNEL = params.get('channel') || localStorage.getItem('gaze.channel') || '';
  const GAZE_URL = params.get('gaze') || 'http://127.0.0.1:8527/events';
  const HOLD_MS = parseInt(params.get('hold') || '4000', 10);
  const DWELL_MS = parseInt(params.get('dwell') || '2000', 10);

  const MAX_ROWS = 400;        // rows kept on the page
  const MAX_PENDING = 3000;    // messages kept while held
  const SCROLL_SPEED = 900;    // px per second while looking at a band
  const ZONE_DWELL_MS = 220;   // look at a band this long before it scrolls
  const PICK_DWELL_MS = 70;    // look at another row this long before the pick moves
  const STICKY = 0.15;         // the pick keeps hold this far past its own edges (of a row)
  const DWELL_STICKY = 0.35;   // ...and further while the eyes rest on its send target
  const STICKY_MS = 250;       // ...but never longer than this once the eyes are on another row
  const DWELL_GRACE_MS = 250;  // a glance off the send target this short does not restart the count
  const FRESH_MS = 300;        // a gaze sample older than this means "not looking"

  const list = document.getElementById('list');
  const rows = document.getElementById('rows');
  const up = document.getElementById('up');
  const down = document.getElementById('down');
  const stateEl = document.getElementById('state');
  const sourceEl = document.getElementById('source');
  const dot = document.getElementById('dot');
  const help = document.getElementById('help');

  const rowHeight = () => rows.firstElementChild ? rows.firstElementChild.offsetHeight : 76;

  // ── State ─────────────────────────────────────────────────────

  let ws = null;
  let live = true;           // chat is flowing
  let pending = [];          // messages that arrived while held
  let dropped = 0;
  let pick = null;           // { el, msg }
  let candidate = null;      // { el, since }
  let offPickSince = 0;      // when the eyes were first seen on a row other than the pick
  let dwell = null;          // { el, since, lastOn } — eyes resting on the pick's send target
  let dwellSpent = null;     // the row just sent by looking; eyes must leave its target before another
  let lastLookAt = 0;
  let zoneSince = { up: 0, down: 0 };
  let lastFrame = performance.now();

  const gaze = { x: 0, y: 0, at: 0 };
  let mouseMode = params.get('mouse') === '1';
  let trackerUp = false;
  let trackerSeesEyes = false;
  let showDot = localStorage.getItem('gaze.dot') !== '0';
  const nudge = {
    x: parseFloat(localStorage.getItem('gaze.nudge.x') || '0'),
    y: parseFloat(localStorage.getItem('gaze.nudge.y') || '0'),
  };

  // Tune-up: a correction fitted from looks at the real controls. Each axis is a
  // curve in x and y (TERMS below), so an error that grows toward an edge is covered.
  // Positions are in window fractions (0..1) to keep the sums well behaved.
  const TERMS = (x, y) => [1, x, y, x * y, x * x, y * y];
  const PLAIN_FIT = { x: [0, 1, 0, 0, 0, 0], y: [0, 0, 1, 0, 0, 0] };
  let fit = PLAIN_FIT;
  try {
    const saved = JSON.parse(localStorage.getItem('gaze.fit3') || 'null');
    if (saved && saved.x && saved.y && saved.x.length === 6 && saved.y.length === 6) fit = saved;
  } catch (_) { /* keep plain */ }
  const applyFit = (c, x, y) => TERMS(x, y).reduce((t, v, i) => t + v * c[i], 0);
  let tune = null;           // { step, since, xs, ys, seen } while the tune-up runs

  // ── Messages ──────────────────────────────────────────────────

  function readable(colour) {
    // Twitch name colours are picked for white backgrounds too; lift the dark ones.
    const m = /^#([0-9a-f]{6})$/i.exec(colour || '');
    if (!m) return '#b9a3ff';
    const n = parseInt(m[1], 16);
    let r = n >> 16, g = (n >> 8) & 255, b = n & 255;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (lum < 0.45) {
      const k = 0.55;
      r = Math.round(r + (255 - r) * k); g = Math.round(g + (255 - g) * k); b = Math.round(b + (255 - b) * k);
    }
    return `rgb(${r},${g},${b})`;
  }

  function fillParts(target, msg) {
    for (const part of msg.parts || [{ t: msg.text }]) {
      if (part.e && /^[\w-]+$/.test(part.e)) {
        const img = document.createElement('img');
        img.src = `https://static-cdn.jtvnw.net/emoticons/v2/${part.e}/default/dark/2.0`;
        img.alt = part.n || '';
        target.appendChild(img);
      } else {
        target.appendChild(document.createTextNode(part.t != null ? part.t : (part.n || '')));
      }
    }
  }

  function makeRow(msg) {
    const el = document.createElement('div');
    el.className = 'row';
    el.dataset.id = msg.id;
    el._msg = msg;
    const user = document.createElement('span');
    user.className = 'user';
    user.style.color = readable(msg.color);
    user.textContent = msg.user;
    const body = document.createElement('div');
    body.className = 'body';
    body.appendChild(user);
    fillParts(body, msg);
    el.appendChild(body);
    if (DWELL_MS > 0) {
      const sendEl = document.createElement('div');
      sendEl.className = 'send';
      const ring = document.createElement('div');
      ring.className = 'ring';
      ring.textContent = '➤';
      sendEl.appendChild(ring);
      el.appendChild(sendEl);
    }
    return el;
  }

  function append(msgs) {
    const frag = document.createDocumentFragment();
    for (const m of msgs) frag.appendChild(makeRow(m));
    rows.appendChild(frag);
    while (rows.childElementCount > MAX_ROWS) {
      if (pick && rows.firstElementChild === pick.el) setPick(null);
      rows.firstElementChild.remove();
    }
    list.scrollTop = list.scrollHeight;
  }

  function onChat(msgs) {
    if (live) {
      append(msgs);
    } else {
      pending.push(...msgs);
      if (pending.length > MAX_PENDING) {
        dropped += pending.length - MAX_PENDING;
        pending = pending.slice(-MAX_PENDING);
      }
    }
  }

  function goLive() {
    if (live) return;
    live = true;
    dropped = 0;
    const waiting = pending.slice(-MAX_ROWS);
    pending = [];
    if (waiting.length) append(waiting);
    list.scrollTop = list.scrollHeight;
  }

  // ── The pick ──────────────────────────────────────────────────

  function send(data) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  }

  function setPick(el) {
    if ((pick && pick.el) === el) return;
    if (pick) pick.el.classList.remove('pick');
    pick = el ? { el, msg: el._msg } : null;
    if (el) el.classList.add('pick');
    send({ type: 'select', msg: pick ? pick.msg : null });
  }

  function rowAt(y) {
    const box = list.getBoundingClientRect();
    if (y < box.top || y >= box.bottom) return null;
    const index = Math.floor((y - box.top + list.scrollTop) / rowHeight());
    return rows.children[index] || null;
  }

  function showPicked(el) {
    const target = el || (pick && pick.el);
    if (target) send({ type: 'show', msg: target._msg });
  }

  function markSent(id) {
    for (const el of rows.children) {
      if (el.dataset.id === id) {
        el.classList.add('sent');
        setTimeout(() => el.classList.remove('sent'), 2500);
        break;
      }
    }
  }

  // ── Each frame: where are the eyes, and what follows from it ──

  function frame(now) {
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;

    const fresh = now - gaze.at < FRESH_MS;
    const inside = gaze.x >= 0 && gaze.x <= innerWidth && gaze.y >= 0 && gaze.y <= innerHeight;
    const looking = fresh && inside;

    dot.classList.toggle('on', showDot && fresh);
    if (fresh) dot.style.transform = `translate(${gaze.x}px, ${gaze.y}px)`;

    let inUp = false, inDown = false;
    if (tune) {
      live = false;            // the tune-up owns the eyes; nothing is picked or scrolled
      lastLookAt = now;
    } else if (looking) {
      lastLookAt = now;
      const listBox = list.getBoundingClientRect();
      inUp = gaze.y < listBox.top;
      inDown = gaze.y >= listBox.bottom;
      const atBottom = list.scrollTop >= list.scrollHeight - list.clientHeight - 1;

      if (inDown && atBottom && pending.length === 0) {
        goLive();              // caught up and looking at ▼: chat flows
      } else if (rows.childElementCount * rowHeight() >= list.clientHeight) {
        live = false;          // eyes are on it: hold still (once there is a windowful to hold)
      }

      if (inUp || inDown) {
        candidate = null;
        restDwell(now, false);
      } else {
        choose(now);
        restDwell(now, onSendTarget());
      }
    } else {
      restDwell(now, false);
      if (!live && now - lastLookAt > HOLD_MS) {
        setPick(null);
        goLive();
      }
    }

    zoneSince.up = inUp ? (zoneSince.up || now) : 0;
    zoneSince.down = inDown ? (zoneSince.down || now) : 0;
    const scrollUp = inUp && now - zoneSince.up > ZONE_DWELL_MS;
    const scrollDown = inDown && now - zoneSince.down > ZONE_DWELL_MS;
    up.classList.toggle('active', scrollUp);
    down.classList.toggle('active', scrollDown);

    if (scrollUp) {
      list.scrollTop = Math.max(0, list.scrollTop - SCROLL_SPEED * dt);
    } else if (scrollDown && !live) {
      const max = list.scrollHeight - list.clientHeight;
      if (list.scrollTop < max - 1) {
        list.scrollTop = Math.min(max, list.scrollTop + SCROLL_SPEED * dt);
      } else if (pending.length) {
        // At the end of what is shown: let waiting chat in at reading-scroll speed.
        const n = Math.max(1, Math.round((SCROLL_SPEED * dt) / rowHeight()));
        append(pending.splice(0, n));
      }
    }

    stateEl.textContent = live ? 'LIVE' : `HELD · ${pending.length + dropped} new`;
    stateEl.classList.toggle('held', !live);
    requestAnimationFrame(frame);
  }

  function choose(now) {
    const h = rowHeight();
    const el = rowAt(gaze.y);
    if (pick && pick.el.isConnected) {
      if (el === pick.el) offPickSince = 0;
      else if (!offPickSince) offPickSince = now;
      const box = pick.el.getBoundingClientRect();
      const sticky = dwell ? DWELL_STICKY : STICKY;
      const nearPick = gaze.y >= box.top - h * sticky && gaze.y <= box.bottom + h * sticky;
      if (nearPick && (!offPickSince || now - offPickSince < STICKY_MS)) {
        candidate = null;
        return;                // still on (or only just off the edge of) the picked row
      }
    }
    if (!el) return;
    if (!candidate || candidate.el !== el) {
      candidate = { el, since: now };
    }
    if (!pick || now - candidate.since >= PICK_DWELL_MS) {
      setPick(el);
      candidate = null;
      offPickSince = 0;
    }
  }

  // ── Look-to-send: rest the eyes on the pick's send target ─────

  function onSendTarget() {
    if (!pick || DWELL_MS <= 0) return false;
    const target = pick.el.querySelector('.send');
    return !!target && gaze.x >= target.getBoundingClientRect().left;
  }

  function setFill(el, amount) {
    const target = el && el.querySelector('.send');
    if (target) target.style.setProperty('--fill', amount);
  }

  function restDwell(now, on) {
    if (!on) {
      if (dwell && now - dwell.lastOn > DWELL_GRACE_MS) {
        setFill(dwell.el, 0);
        dwell = null;
      }
      if (!dwell) dwellSpent = null;   // eyes are off the target: a new send may start
      return;
    }
    if (dwellSpent) {
      if (dwellSpent === pick.el) return;      // already sent this one; look away first
      dwellSpent = null;
    }
    if (!dwell || dwell.el !== pick.el) {
      if (dwell) setFill(dwell.el, 0);
      dwell = { el: pick.el, since: now, lastOn: now };
    }
    dwell.lastOn = now;
    const amount = Math.min(1, (now - dwell.since) / DWELL_MS);
    setFill(dwell.el, amount);
    if (amount >= 1) {
      showPicked(dwell.el);
      dwellSpent = dwell.el;
      setFill(dwell.el, 0);
      dwell = null;
    }
  }

  // ── Where the eyes are: eye tracker, or the mouse standing in ─

  function feed(x, y) {
    const now = performance.now();
    const jump = Math.hypot(x - gaze.x, y - gaze.y);
    const stale = now - gaze.at > FRESH_MS;
    const a = stale || jump > 120 ? 1 : 0.35;   // glide through jitter, snap on a real move
    gaze.x += (x - gaze.x) * a;
    gaze.y += (y - gaze.y) * a;
    gaze.at = now;
  }

  function fromTracker(d) {
    trackerSeesEyes = !!d.valid;
    if (!d.valid || mouseMode) return;
    // The tracker reports a spot on its monitor (0..1). This window is on that
    // monitor, so take away where the window's page area starts.
    const border = Math.max(0, (outerWidth - innerWidth) / 2);
    const topBar = Math.max(0, outerHeight - innerHeight - border);
    const monLeft = screen.availLeft || 0;
    const monTop = screen.availTop || 0;
    const rawX = d.x * screen.width - (screenX - monLeft) - border;
    const rawY = d.y * screen.height - (screenY - monTop) - topBar;
    if (tune) { tuneSample(rawX, rawY); return; }
    const u = rawX / innerWidth, v = rawY / innerHeight;
    feed(applyFit(fit.x, u, v) * innerWidth + nudge.x, applyFit(fit.y, u, v) * innerHeight + nudge.y);
  }

  // ── Tune-up: look at the real controls, and the dot lands where you look ──
  // The targets are the things he will use: the two arrows, and on rows from top
  // to bottom the name, the middle of the text and the send button.

  const TUNE_SETTLE_MS = 700;   // time for the eyes to arrive
  const TUNE_TAKE_MS = 900;     // time spent measuring
  const tuneEl = document.getElementById('tune');
  const tuneSpot = document.getElementById('tune-spot');
  const tuneNote = document.getElementById('tune-note');

  function median(values) {
    const a = values.slice().sort((p, q) => p - q);
    return a[Math.floor(a.length / 2)];
  }

  function solve(seen, want) {
    // Least squares for want = sum(c[i] * TERMS[i]) by the normal equations.
    const rowsOf = seen.map((p) => TERMS(p.x, p.y));
    const n = rowsOf[0].length;
    const idx = [...Array(n).keys()];
    const m = idx.map((i) => idx.map((j) => rowsOf.reduce((t, r) => t + r[i] * r[j], 0))
      .concat(rowsOf.reduce((t, r, k) => t + r[i] * want[k], 0)));
    for (let i = 0; i < n; i++) {
      let best = i;
      for (let r = i + 1; r < n; r++) if (Math.abs(m[r][i]) > Math.abs(m[best][i])) best = r;
      [m[i], m[best]] = [m[best], m[i]];
      if (Math.abs(m[i][i]) < 1e-10) return null;
      for (let r = 0; r < n; r++) {
        if (r === i) continue;
        const f = m[r][i] / m[i][i];
        for (let c = i; c <= n; c++) m[r][c] -= f * m[i][c];
      }
    }
    return m.map((r, i) => r[n] / r[i]);
  }

  function centre(el) {
    const b = el.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }

  function tuneTargets() {
    // Rows that are fully on screen, five of them spread from top to bottom.
    const box = list.getBoundingClientRect();
    const shown = [...rows.children].filter((el) => {
      const b = el.getBoundingClientRect();
      return b.top >= box.top && b.bottom <= box.bottom;
    });
    const targets = [];
    const add = (el, at, row, say) => targets.push({ el, at, row, say });
    add(up.querySelector('.arrow') || up, null, null, 'Look at the ▲ arrow');
    const count = Math.min(5, shown.length);
    for (let i = 0; i < count; i++) {
      const row = shown[Math.round(i * (shown.length - 1) / Math.max(1, count - 1))];
      const body = row.querySelector('.body').getBoundingClientRect();
      const sendEl = row.querySelector('.ring');
      // Go back and forth across the rows so the eyes travel less.
      const parts = [
        { el: row.querySelector('.user'), say: 'Look at the name' },
        { at: { x: body.left + body.width * 0.6, y: body.top + body.height / 2 }, say: 'Look at the dot in the message' },
      ];
      if (sendEl) parts.push({ el: sendEl, say: 'Look at the ➤ button' });
      if (i % 2) parts.reverse();
      parts.forEach((part) => add(part.el, part.at, row, part.say));
    }
    add(down.querySelector('.arrow') || down, null, null, 'Look at the ▼ arrow');
    return targets;
  }

  function startTune() {
    if (mouseIsEyes()) { tuneSay('Tune-up needs the eye tracker.', 2500); return; }
    setPick(null);
    goLive();                           // bring in whatever chat is waiting...
    live = false;                       // ...then hold still for the tune-up
    // A quiet chat may not fill the window: top it up with practice messages.
    const missing = Math.ceil(list.clientHeight / rowHeight()) - rows.childElementCount;
    for (let i = 0; i < missing; i++) {
      const el = makeRow({ id: `practice-${i}`, user: 'practice', color: '#8a8fa3', text: 'A practice message for the tune-up' });
      el.classList.add('practice');
      rows.prepend(el);
    }
    list.scrollTop = list.scrollHeight;
    const targets = tuneTargets();
    tune = { targets, step: -1, since: 0, xs: [], ys: [], seen: [], want: [], tries: 0 };
    tuneEl.classList.remove('said');
    tuneEl.classList.add('on');
    document.body.classList.add('tuning');
    nextTuneSpot();
  }

  function nextTuneSpot() {
    if (tune.row) tune.row.classList.remove('tuning');
    tune.step += 1;
    tune.since = performance.now();
    tune.xs = []; tune.ys = [];
    if (tune.step >= tune.targets.length) { finishTune(); return; }
    const t = tune.targets[tune.step];
    tune.at = t.at || centre(t.el);
    tune.row = t.row;
    if (t.row) t.row.classList.add('tuning');
    tuneSpot.style.left = `${tune.at.x}px`;
    tuneSpot.style.top = `${tune.at.y}px`;
    tuneSpot.classList.remove('take');
    tuneNote.textContent = `${t.say}  ·  ${tune.step + 1} of ${tune.targets.length}  ·  Esc cancels`;
    // Keep the words clear of the thing being looked at.
    tuneNote.style.top = tune.at.y > innerHeight * 0.55 ? '30%' : '72%';
  }

  function tuneSample(rawX, rawY) {
    if (performance.now() - tune.since < TUNE_SETTLE_MS) return;
    tuneSpot.classList.add('take');
    tune.xs.push(rawX); tune.ys.push(rawY);
  }

  function tuneTick(now) {
    if (!tune || now - tune.since < TUNE_SETTLE_MS + TUNE_TAKE_MS) return;
    if (tune.xs.length < 10) {
      // Eyes were not seen at this spot; give it another go, three at most.
      tune.tries += 1;
      if (tune.tries >= 3) { endTune('Could not see your eyes. Nothing changed.', { why: 'no eyes' }); return; }
      tune.step -= 1;
    } else {
      tune.tries = 0;
      const spread = Math.hypot(median(tune.xs.map((v) => Math.abs(v - median(tune.xs)))),
        median(tune.ys.map((v) => Math.abs(v - median(tune.ys)))));
      tune.seen.push({ x: median(tune.xs), y: median(tune.ys), spread: Math.round(spread) });
      tune.want.push(tune.at);
    }
    nextTuneSpot();
  }

  function finishTune() {
    const seen = tune.seen.map((p) => ({ x: p.x / innerWidth, y: p.y / innerHeight }));
    const off = (i, fx, fy) => Math.hypot(fx * innerWidth - tune.want[i].x, fy * innerHeight - tune.want[i].y);
    const wantX = tune.want.map((w) => w.x / innerWidth);
    const wantY = tune.want.map((w) => w.y / innerHeight);
    // Fit, then drop the looks that clearly missed their target (a blink, a glance away) and fit again.
    let keep = seen.map((_, i) => i);
    let cx = null, cy = null;
    for (let pass = 0; pass < 3; pass++) {
      const pts = keep.map((i) => seen[i]);
      cx = solve(pts, keep.map((i) => wantX[i]));
      cy = solve(pts, keep.map((i) => wantY[i]));
      if (!cx || !cy) break;
      const miss = keep.map((i) => off(i, applyFit(cx, seen[i].x, seen[i].y), applyFit(cy, seen[i].x, seen[i].y)));
      const limit = Math.max(40, 3 * median(miss));
      const kept = keep.filter((_, k) => miss[k] <= limit);
      if (kept.length === keep.length || kept.length < 10) break;
      keep = kept;
    }
    // How far each look was from its target before, and how far the correction leaves it.
    const before = seen.map((p, i) => Math.round(off(i, p.x, p.y)));
    const after = cx && cy ? seen.map((p, i) => Math.round(off(i, applyFit(cx, p.x, p.y), applyFit(cy, p.x, p.y)))) : null;
    const report = {
      window: [innerWidth, innerHeight], screen: [screen.width, screen.height],
      at: [screenX, screenY], zoom: devicePixelRatio, row: rowHeight(),
      want: tune.want.map((w) => [Math.round(w.x), Math.round(w.y)]),
      seen: tune.seen.map((p) => [Math.round(p.x), Math.round(p.y), p.spread]),
      before, after, used: keep.length,
    };
    if (!after || Math.max(...before) > Math.max(innerWidth, innerHeight) * 0.6) {
      endTune('That did not look right (is this window on the tracker\'s monitor?). Nothing changed.', report);
      return;
    }
    fit = { x: cx, y: cy };
    nudge.x = 0; nudge.y = 0;
    localStorage.setItem('gaze.fit3', JSON.stringify(fit));
    localStorage.setItem('gaze.nudge.x', 0);
    localStorage.setItem('gaze.nudge.y', 0);
    const typical = median(keep.map((i) => after[i]));
    endTune(typical > rowHeight() * 0.4
      ? `Tuned, but your eyes read about ${typical}px loose. Bigger rows will help: press ] a few times.`
      : 'Tuned.', report);
  }

  function endTune(note, report) {
    if (tune && tune.row) tune.row.classList.remove('tuning');
    rows.querySelectorAll('.practice').forEach((el) => el.remove());
    document.body.classList.remove('tuning');
    list.scrollTop = list.scrollHeight;
    tune = null;
    tuneSpot.classList.remove('take');
    lastLookAt = performance.now();
    if (report) send({ type: 'tune', note, report });
    tuneSay(note, 4000);
  }

  function tuneSay(note, ms) {
    tuneEl.classList.add('on', 'said');
    tuneNote.textContent = note;
    tuneNote.style.top = '72%';
    setTimeout(() => { if (!tune) tuneEl.classList.remove('on', 'said'); }, ms);
  }
  setInterval(() => tuneTick(performance.now()), 50);

  // ── Row size: bigger rows are easier targets for the eyes ─────

  let rowSize = parseInt(localStorage.getItem('gaze.row') || '0', 10);
  function setRowSize(px) {
    rowSize = Math.max(60, Math.min(220, px));
    document.documentElement.style.setProperty('--row', `${rowSize}px`);
    localStorage.setItem('gaze.row', rowSize);
    if (live) list.scrollTop = list.scrollHeight;
  }
  if (rowSize) setRowSize(rowSize);

  function connectTracker() {
    const es = new EventSource(GAZE_URL);
    es.onopen = () => { trackerUp = true; updateSource(); };
    es.onmessage = (e) => {
      trackerUp = true;
      try { fromTracker(JSON.parse(e.data)); } catch (_) { /* skip a bad line */ }
    };
    es.onerror = () => { trackerUp = false; trackerSeesEyes = false; updateSource(); };
  }

  function mouseIsEyes() { return mouseMode || !trackerUp; }

  window.addEventListener('mousemove', (e) => { if (mouseIsEyes()) feed(e.clientX, e.clientY); });
  // A resting mouse still "looks": keep its last spot fresh while it is over the window.
  let mouseOver = false;
  document.addEventListener('mouseenter', () => { mouseOver = true; });
  document.addEventListener('mouseleave', () => { mouseOver = false; });
  setInterval(() => { if (mouseIsEyes() && mouseOver && gaze.at) gaze.at = performance.now(); }, 100);

  function updateSource() {
    sourceEl.textContent = mouseMode ? 'mouse is the eyes (M)'
      : !trackerUp ? 'no eye tracker — mouse stands in'
      : trackerSeesEyes ? 'eye tracker: sees you'
      : 'eye tracker: no eyes found';
  }
  setInterval(updateSource, 500);

  // ── Keys and clicks ───────────────────────────────────────────

  rows.addEventListener('click', (e) => {
    const el = e.target.closest('.row');
    if (el) { setPick(el); showPicked(el); }
  });

  // ── Settings: which channel to watch ──────────────────────────

  const gear = document.getElementById('gear');
  const settings = document.getElementById('settings');
  const setChannel = document.getElementById('set-channel');
  const setNote = document.getElementById('set-note');
  const setNow = document.getElementById('set-now');

  gear.addEventListener('click', () => {
    const open = settings.classList.toggle('on');
    if (open) { setChannel.value = ''; setChannel.focus(); }
  });

  settings.addEventListener('submit', (e) => {
    e.preventDefault();
    // Take a name, a #name or a pasted twitch.tv link.
    const name = setChannel.value.trim().toLowerCase()
      .replace(/^https?:\/\/(www\.)?twitch\.tv\//, '').replace(/^[#@]/, '').split(/[/?]/)[0];
    if (!/^[a-z0-9_]{1,25}$/.test(name)) {
      setNote.textContent = 'That is not a Twitch channel name (letters, numbers and _ only).';
      return;
    }
    localStorage.setItem('gaze.channel', name);
    const next = new URLSearchParams(location.search);
    next.set('channel', name);
    location.search = next.toString();
  });

  window.addEventListener('keydown', (e) => {
    if (settings.classList.contains('on')) {
      if (e.key === 'Escape') settings.classList.remove('on');
      return;                  // typing in settings is not a shortcut
    }
    const key = e.key.toLowerCase();
    if (tune) {
      if (key === 'escape') endTune('Tune-up cancelled. Nothing changed.');
      e.preventDefault();
      return;
    }
    if (e.altKey && e.key.startsWith('Arrow')) {
      const step = e.shiftKey ? 20 : 5;
      if (e.key === 'ArrowLeft') nudge.x -= step;
      if (e.key === 'ArrowRight') nudge.x += step;
      if (e.key === 'ArrowUp') nudge.y -= step;
      if (e.key === 'ArrowDown') nudge.y += step;
      localStorage.setItem('gaze.nudge.x', nudge.x);
      localStorage.setItem('gaze.nudge.y', nudge.y);
      e.preventDefault();
    } else if (key === ' ' || key === 'enter') {
      showPicked();
      e.preventDefault();
    } else if (key === 'g') {
      showDot = !showDot;
      localStorage.setItem('gaze.dot', showDot ? '1' : '0');
    } else if (key === ']' || key === '[') {
      setRowSize((rowSize || rowHeight()) + (key === ']' ? 8 : -8));
    } else if (key === 'c') {
      startTune();
    } else if (key === 'r' && e.shiftKey) {
      fit = PLAIN_FIT;
      localStorage.removeItem('gaze.fit3');
      tuneSay('Tune-up cleared.', 2000);
    } else if (key === 'm') {
      mouseMode = !mouseMode;
      updateSource();
    } else if (key === 'f') {
      if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen();
    } else if (key === 'h') {
      help.classList.toggle('off');
    }
  });

  // ── Chat connection ───────────────────────────────────────────

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws/gaze?channel=${encodeURIComponent(CHANNEL)}`);
    ws.onmessage = (e) => {
      const data = JSON.parse(e.data);
      if (data.type === 'chat') onChat(data.msgs);
      else if (data.type === 'shown') markSent(data.id);
      else if (data.type === 'hello') { document.title = `Gaze chat — ${data.channel}`; setNow.textContent = data.channel; }
      else if (data.type === 'error') stateEl.textContent = data.error;
    };
    ws.onclose = () => setTimeout(connect, 2000);
  }

  connect();
  connectTracker();
  updateSource();
  requestAnimationFrame(frame);
})();
