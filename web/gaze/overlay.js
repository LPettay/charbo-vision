/**
 * Gaze chat overlay — shows the message picked in the gaze chat window.
 *
 * URL options:
 *   ?display=8000   ms the message stays up
 *   ?pos=right      pop up on the right instead of the left
 */
(function () {
  'use strict';

  const params = new URLSearchParams(location.search);
  const displayMs = parseInt(params.get('display') || '8000', 10);

  const stage = document.getElementById('stage');
  const who = document.getElementById('who');
  const said = document.getElementById('said');
  if (params.get('pos') === 'right') stage.classList.add('right');

  let hideTimer = null;

  function tint(colour) {
    const m = /^#([0-9a-f]{6})$/i.exec(colour || '');
    if (!m) return '#7c5cff';
    const n = parseInt(m[1], 16);
    let r = n >> 16, g = (n >> 8) & 255, b = n & 255;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (lum < 0.4) {
      r = Math.round(r + (255 - r) * 0.5); g = Math.round(g + (255 - g) * 0.5); b = Math.round(b + (255 - b) * 0.5);
    }
    return `rgb(${r},${g},${b})`;
  }

  function show(msg) {
    clearTimeout(hideTimer);
    const fill = () => {
      stage.style.setProperty('--tint', tint(msg.color));
      who.textContent = msg.user || '';
      said.textContent = '';
      for (const part of msg.parts || [{ t: msg.text }]) {
        if (part.e && /^[\w-]+$/.test(part.e)) {
          const img = document.createElement('img');
          img.src = `https://static-cdn.jtvnw.net/emoticons/v2/${part.e}/default/dark/3.0`;
          img.alt = part.n || '';
          said.appendChild(img);
        } else {
          said.appendChild(document.createTextNode(part.t != null ? part.t : (part.n || '')));
        }
      }
      stage.classList.remove('hidden');
      hideTimer = setTimeout(hide, displayMs);
    };
    if (stage.classList.contains('hidden')) {
      fill();
    } else {
      // Something is already up: duck down, then come back with the new one.
      stage.classList.add('hidden');
      hideTimer = setTimeout(fill, 400);
    }
  }

  function hide() {
    clearTimeout(hideTimer);
    stage.classList.add('hidden');
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws/gaze/overlay`);
    ws.onmessage = (e) => {
      const data = JSON.parse(e.data);
      if (data.type === 'gaze_show') show(data.msg);
      else if (data.type === 'gaze_hide') hide();
    };
    ws.onclose = () => setTimeout(connect, 2000);
  }

  connect();
})();
