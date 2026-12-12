'use strict';
/* Small helpers shared by the team and organiser pages. */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString('en-IN');
const pad = n => String(n).padStart(2, '0');
const clock = ms => { const s = Math.max(0, Math.ceil(ms / 1000)); return pad(Math.floor(s / 60)) + ':' + pad(s % 60); };
const hhmmss = t => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
const CAT_COLOR = {
  'Controllers': '#2D5FA6', 'Motors & Actuators': '#A8541F', 'Motor Drivers': '#7A4EA0', 'Sensors': '#167A6B',
  'Power & Energy': '#A3820E', 'Chassis & Mechanical': '#5C6B3A', 'Communication & Control': '#B0386A',
  'Display & Indicators': '#3C7FA0', 'Strategy Lots': '#33414D', 'Wiring & Basics': '#6B7782', 'Essentials': '#C9A227',
};
const catColor = c => CAT_COLOR[c] || '#566673';
const sessionTitle = (CFG, k) => [...new Set(CFG.slots[k].map(i => CFG.items[i][0]))].join(', ');
const store = {
  get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } },
  del: k => { try { localStorage.removeItem(k); } catch (e) { /* private mode */ } },
};
async function api(path, body, headers) {
  const r = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: Object.assign(body ? { 'Content-Type': 'application/json' } : {}, headers || {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = {}; try { j = await r.json(); } catch (e) { /* not json */ }
  if (!r.ok) { const e = new Error(j.error || 'Something went wrong. Try again.'); e.status = r.status; if (j.details) e.details = j.details; throw e; }
  return j;
}
function toast(msg, kind, ms) {
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || ''); el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), ms || 3800);
}
/* sound: short tones made with the browser, no audio files. Off switch is remembered. */
const snd = {
  on: store.get('jido_mute') !== '1', ctx: null,
  tone(f, d, v, at) {
    if (!snd.on) return;
    try {
      snd.ctx = snd.ctx || new (window.AudioContext || window.webkitAudioContext)();
      const c = snd.ctx, o = c.createOscillator(), g = c.createGain(), t = c.currentTime + (at || 0);
      o.type = 'triangle'; o.frequency.value = f; g.gain.setValueAtTime(v || .08, t); g.gain.exponentialRampToValueAtTime(.0001, t + d);
      o.connect(g); g.connect(c.destination); o.start(t); o.stop(t + d);
    } catch (e) { /* no audio */ }
  },
  tick() { snd.tone(880, .07, .05); }, bid() { snd.tone(660, .09, .06); },
  out() { snd.tone(300, .18, .1); snd.tone(220, .25, .1, .16); if (navigator.vibrate) navigator.vibrate([120, 60, 120]); },
  win() { snd.tone(523, .12, .09); snd.tone(659, .12, .09, .12); snd.tone(784, .22, .09, .24); },
  toggle() { snd.on = !snd.on; store.set('jido_mute', snd.on ? '0' : '1'); if (snd.on) snd.bid(); return snd.on; },
};
