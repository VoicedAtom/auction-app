'use strict';
/*
 * JIDO Engineering Auction server.  No npm packages needed. Node 18 or newer.
 *   node server.js
 * Team page:      http://HOST:3000/
 * Organiser page: http://HOST:3000/organiser   (locked with ORGANISER_KEY)
 *
 * The server is the single source of truth: it checks every bid, runs the clock,
 * settles each session and stores everything in DATA_DIR/state.json.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* optional .env file (KEY=value per line). Real environment variables win. */
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (e) { /* no .env */ }

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const PORT = +env('PORT', 3000);
const ORG_KEY = env('ORGANISER_KEY', 'JCkPwM');
const EVENT_NAME = env('EVENT_NAME', 'JIDO Engineering Auction');
const CFG = {
  budget: +env('BUDGET', 10000),     // starting JC per team
  inc: +env('MIN_INCREMENT', 2),     // minimum raise over your own last bid
  roundSec: +env('ROUND_SEC', 90),   // length of each session
  gapSec: +env('GAP_SEC', 5),        // pause between sessions
  snipeSec: +env('SNIPE_SEC', 10),   // a bid in the last N seconds adds N seconds
  maxExt: +env('MAX_EXTENSIONS', 3), // at most this many extensions per session
  perSlot: +env('PER_SLOT', 6),      // components per session
  halls: +env('HALLS', 5),           // number of halls
  cap: +env('HALL_CAPACITY', 10),    // teams per hall
};
const TRUST_PROXY = env('TRUST_PROXY', '0') === '1';
const DATA_DIR = env('DATA_DIR', path.join(__dirname, 'data'));
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ITEMS = JSON.parse(fs.readFileSync(env('ITEMS_FILE', path.join(__dirname, 'items.json')), 'utf8')); // [category,name,lotSize,lots,start]
let PROBLEMS = [];
try {
  PROBLEMS = JSON.parse(fs.readFileSync(path.join(__dirname, 'problems.json'), 'utf8'))
    .filter(p => p && p.id && p.title)
    .map(p => ({ id: String(p.id), title: String(p.title), brief: String(p.brief || '') }));
} catch (e) { /* no problem statements: the step is skipped */ }

const SHOP = [], AUC = [];
ITEMS.forEach((it, i) => (it[0] === 'Wiring & Basics' || it[4] <= 3 ? SHOP : AUC).push(i));
const SLOTS = [];
for (let q = 0; q < AUC.length; q += CFG.perSlot) SLOTS.push(AUC.slice(q, q + CFG.perSlot));

/* ---------- state ---------- */
const fresh = () => ({
  slot: -1, open: false, endsAt: 0, auto: true, closedAt: 0, ext: 0,
  paused: false, pausedAt: 0, regOpen: true, notice: null,
  teams: {}, bids: {}, results: {}, buys: [], adj: {}, log: [],
});
let S = fresh();
try { S = Object.assign(fresh(), JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch (e) { /* first run */ }
for (const t of Object.values(S.teams)) if (!t.pin) t.pin = String(crypto.randomInt(1000, 10000)); // teams saved by an older version

let saveTimer = null;
function save() { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 400); }
function saveNow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(S));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) { console.error('Could not save state:', e.message); }
}
function backup(tag) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, `backup-${tag}.json`), JSON.stringify(S)); } catch (e) { /* best effort */ }
}

/* ---------- helpers ---------- */
const slug = n => String(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const fail = (msg, code = 400) => { const e = new Error(msg); e.status = code; return e; };
const teamByToken = tok => (tok ? Object.values(S.teams).find(t => t.token === tok) : undefined);
const paddle = t => `H${t.hall}-${String(t.seat).padStart(2, '0')}`;
const addLog = e => { S.log.push(Object.assign({ t: Date.now() }, e)); if (S.log.length > 1500) S.log.splice(0, S.log.length - 1500); };

function spent(name) {
  let s = 0;
  for (const r of Object.values(S.results)) for (const w of r.winners) if (w.team === name) s += w.amt;
  for (const b of S.buys) if (b.team === name) s += b.price;
  return s;
}
const balanceOf = name => CFG.budget + (S.adj[name] || 0) - spent(name);
const ranked = (hall, idx) =>
  Object.values(S.bids).filter(b => b.hall === hall && b.idx === idx).sort((a, b) => b.amt - a.amt || a.t - b.t);
function committed(name, hall, except) {
  if (!S.open || S.slot < 0) return 0;
  let c = 0;
  for (const i of SLOTS[S.slot]) {
    if (i === except) continue;
    const rk = ranked(hall, i), k = rk.findIndex(b => b.team === name);
    if (k >= 0 && k < ITEMS[i][3]) c += rk[k].amt;
  }
  return c;
}
const finished = () => S.slot === SLOTS.length - 1 && !S.open && S.closedAt > 0;
const lastAct = new Map();
const throttle = team => { if (Date.now() - (lastAct.get(team.token) || 0) < 250) throw fail('Slow down a little.', 429); };
const mark = team => lastAct.set(team.token, Date.now());
function needProblem(t) { if (PROBLEMS.length && !t.problem) throw fail('Choose your problem statement first.'); }

/* ---------- team actions ---------- */
const pinTries = new Map();
function join(nameIn, token, pinIn) {
  const name = String(nameIn || '').trim().replace(/\s+/g, ' ').slice(0, 30);
  const key = slug(name);
  if (name.length < 2 || !key) throw fail('Enter a team name with at least 2 characters.');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.'\-]*$/u.test(name)) throw fail('Use only letters, numbers, spaces, dots, hyphens and apostrophes in the team name.');
  const ex = S.teams[key];
  if (ex) {
    if (token && ex.token === token) return { token: ex.token, hall: ex.hall, seat: ex.seat, again: true };
    if (pinIn) {
      const a = pinTries.get(key) || { n: 0, until: 0 };
      if (Date.now() < a.until) throw fail('Too many wrong PINs for this team. Wait half a minute and try again.', 429);
      if (String(pinIn).trim() === ex.pin) { pinTries.delete(key); return { token: ex.token, hall: ex.hall, seat: ex.seat, again: true }; }
      a.n++; if (a.n >= 5) { a.n = 0; a.until = Date.now() + 30000; }
      pinTries.set(key, a);
      throw fail('That recovery PIN does not match this team.', 401);
    }
    return { taken: true };
  }
  if (!S.regOpen) return { closed: true };
  for (let h = 1; h <= CFG.halls; h++) {
    const inHall = Object.values(S.teams).filter(t => t.hall === h);
    if (inHall.length >= CFG.cap) continue;
    const used = new Set(inHall.map(t => t.seat));
    let seat = 1; while (used.has(seat)) seat++;
    const t = { name, hall: h, seat, token: crypto.randomBytes(16).toString('hex'), pin: String(crypto.randomInt(1000, 10000)), problem: null, t: Date.now() };
    S.teams[key] = t;
    addLog({ type: 'join', hall: h, team: name, paddle: paddle(t) });
    save(); broadcast();
    return { token: t.token, hall: h, seat, pin: t.pin };
  }
  return { allFull: true };
}

function chooseProblem(team, id) {
  if (!PROBLEMS.length) throw fail('No problem statements are set up for this event.');
  if (team.problem) throw fail('Your problem statement is already locked.');
  const p = PROBLEMS.find(x => x.id === String(id));
  if (!p) throw fail('Unknown problem statement.');
  team.problem = p.id;
  addLog({ type: 'problem', hall: team.hall, team: team.name, text: p.title });
  save(); broadcast();
}

function placeBid(team, idxIn, amtIn) {
  const idx = Number(idxIn), amt = Number(amtIn);
  needProblem(team);
  if (S.paused) throw fail('The auction is paused by the organiser.');
  if (!S.open || Date.now() > S.endsAt) throw fail('Bidding has closed.');
  if (!SLOTS[S.slot].includes(idx)) throw fail('That lot is not open right now.');
  throttle(team);
  const it = ITEMS[idx];
  if (!Number.isInteger(amt) || amt < it[4] || amt > 1e7) throw fail(`Bid at least ${it[4]} JC, in whole numbers.`);
  const key = `${team.hall}_${idx}_${slug(team.name)}`, my = S.bids[key];
  if (my && amt < my.amt + CFG.inc) throw fail(`Raise by at least ${CFG.inc} JC (minimum ${my.amt + CFG.inc}).`);
  const free = balanceOf(team.name) - committed(team.name, team.hall, idx);
  if (amt > free) throw fail(`Not enough free balance. You have ${free} JC free after your other winning bids.`);
  const now = Date.now();
  mark(team);
  S.bids[key] = { hall: team.hall, idx, team: team.name, amt, t: now };
  addLog({ type: 'bid', hall: team.hall, team: team.name, paddle: paddle(team), idx, amt });
  if (S.endsAt - now <= CFG.snipeSec * 1000 && S.ext < CFG.maxExt) { S.endsAt = now + CFG.snipeSec * 1000; S.ext++; }
  save(); broadcast();
}

function buy(team, itemIn) {
  const item = Number(itemIn);
  needProblem(team);
  if (!SHOP.includes(item)) throw fail('That item is not in the shop.');
  throttle(team);
  const it = ITEMS[item];
  const sold = S.buys.filter(b => b.hall === team.hall && b.item === item);
  if (sold.length >= it[3]) throw fail('Sold out. Someone bought the last one.');
  const free = balanceOf(team.name) - committed(team.name, team.hall, -1);
  if (it[4] > free) throw fail('Not enough free balance.');
  mark(team);
  const used = new Set(sold.map(b => b.k)); let k = 1; while (used.has(k)) k++;
  S.buys.push({ hall: team.hall, item, k, team: team.name, price: it[4], t: Date.now() });
  addLog({ type: 'buy', hall: team.hall, team: team.name, paddle: paddle(team), idx: item, amt: it[4] });
  save(); broadcast();
}

/* ---------- session control ---------- */
function openSlot(k) {
  S.slot = k; S.open = true; S.endsAt = Date.now() + CFG.roundSec * 1000; S.closedAt = 0; S.ext = 0;
  addLog({ type: 'open', slot: k });
  save(); broadcast();
}
function closeSlot() {
  const items = SLOTS[S.slot], end = S.endsAt, rem = {}, W = {};
  const halls = [...new Set(Object.values(S.teams).map(t => t.hall))];
  halls.forEach(h => items.forEach(i => { W[`${h}_${i}`] = []; }));
  Object.values(S.bids)
    .filter(b => items.includes(b.idx) && W[`${b.hall}_${b.idx}`] && b.amt >= ITEMS[b.idx][4] && b.t <= end)
    .sort((a, b) => b.amt - a.amt || a.t - b.t)
    .forEach(b => {
      const k = `${b.hall}_${b.idx}`;
      if (rem[b.team] === undefined) rem[b.team] = balanceOf(b.team);
      if (W[k].length < ITEMS[b.idx][3] && b.amt <= rem[b.team]) { W[k].push({ team: b.team, amt: b.amt }); rem[b.team] -= b.amt; }
    });
  for (const k of Object.keys(W)) {
    const [h, i] = k.split('_').map(Number);
    S.results[k] = { hall: h, idx: i, winners: W[k] };
    W[k].forEach(w => {
      const tm = Object.values(S.teams).find(t => t.name === w.team);
      addLog({ type: 'sold', hall: h, team: w.team, idx: i, amt: w.amt, paddle: tm ? paddle(tm) : '' });
    });
  }
  S.open = false; S.endsAt = 0; S.closedAt = Date.now(); S.ext = 0;
  addLog({ type: 'close', slot: S.slot });
  backup(`session-${S.slot + 1}`);
  save(); broadcast();
}
function pause() {
  if (S.slot < 0) throw fail('The auction has not started.');
  if (S.paused) throw fail('Already paused.');
  S.paused = true; S.pausedAt = Date.now(); addLog({ type: 'admin', text: 'Auction paused' }); save(); broadcast();
}
function resume() {
  if (!S.paused) throw fail('Not paused.');
  const d = Date.now() - S.pausedAt;
  if (S.endsAt) S.endsAt += d;
  if (S.closedAt) S.closedAt += d;
  S.paused = false; S.pausedAt = 0; addLog({ type: 'admin', text: 'Auction resumed' }); save(); broadcast();
}
function resetAll() { S = fresh(); lastAct.clear(); saveNow(); broadcast(); }

/* clock: closes sessions on time, and opens the next one when auto is on */
setInterval(() => {
  const now = Date.now();
  if (S.slot < 0 || S.paused) return;
  if (S.open && now >= S.endsAt) closeSlot();
  else if (S.auto !== false && !S.open && S.closedAt > 0 && S.slot + 1 < SLOTS.length && now >= S.closedAt + CFG.gapSec * 1000) openSlot(S.slot + 1);
}, 250);

/* ---------- snapshots and live streams ---------- */
const pubState = () => ({
  slot: S.slot, open: S.open, endsAt: S.endsAt, auto: S.auto, closedAt: S.closedAt,
  paused: S.paused, pausedAt: S.pausedAt, ext: S.ext, total: SLOTS.length,
  regOpen: S.regOpen, notice: S.notice, done: finished(),
});
function meOf(t) {
  const sp = spent(t.name), bal = balanceOf(t.name), com = committed(t.name, t.hall, -1);
  return { name: t.name, hall: t.hall, seat: t.seat, paddle: paddle(t), pin: t.pin, problem: t.problem, spent: sp, balance: bal, committed: com, free: bal - com };
}
function hallBase(h) {
  const results = {};
  for (const [k, v] of Object.entries(S.results)) if (v.hall === h) results[k] = v;
  return JSON.stringify({
    now: Date.now(), state: pubState(),
    teams: Object.values(S.teams).filter(x => x.hall === h).sort((a, b) => a.seat - b.seat)
      .map(x => ({ name: x.name, seat: x.seat, paddle: paddle(x), problem: x.problem })),
    bids: Object.values(S.bids).filter(b => b.hall === h),
    results, buys: S.buys.filter(b => b.hall === h),
    tape: S.log.filter(e => e.hall === h && (e.type === 'bid' || e.type === 'sold' || e.type === 'buy')).slice(-40),
  });
}
const teamPayload = (t, base) => '{"me":' + JSON.stringify(meOf(t)) + ',' + base.slice(1);
function orgSnap() {
  return {
    now: Date.now(), state: pubState(),
    teams: Object.values(S.teams).map(x => ({
      name: x.name, hall: x.hall, seat: x.seat, paddle: paddle(x), pin: x.pin, problem: x.problem,
      spent: spent(x.name), balance: balanceOf(x.name), adj: S.adj[x.name] || 0,
    })),
    bids: Object.values(S.bids), results: S.results, buys: S.buys,
    log: S.log.slice(-250),
  };
}
const clients = new Set();
let pending = false;
function broadcast() {
  if (pending) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    const bases = new Map();
    let orgStr = null;
    for (const c of clients) {
      try {
        let data;
        if (c.kind === 'org') { orgStr = orgStr || JSON.stringify(orgSnap()); data = orgStr; }
        else {
          const t = teamByToken(c.token);
          if (!t) continue;
          if (!bases.has(t.hall)) bases.set(t.hall, hallBase(t.hall));
          data = teamPayload(t, bases.get(t.hall));
        }
        c.res.write(`data: ${data}\n\n`);
      } catch (e) { clients.delete(c); }
    }
  }, 60);
}
setInterval(() => { for (const c of clients) { try { c.res.write(': ping\n\n'); } catch (e) { clients.delete(c); } } }, 20000);

function openStream(req, res, kind, token) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const c = { res, kind, token };
  clients.add(c);
  req.on('close', () => clients.delete(c));
  const t = teamByToken(token);
  const data = kind === 'org' ? JSON.stringify(orgSnap()) : teamPayload(t, hallBase(t.hall));
  res.write(`retry: 2000\n\ndata: ${data}\n\n`);
}

/* ---------- organiser actions ---------- */
const teamByName = n => S.teams[slug(n)] || Object.values(S.teams).find(t => t.name === n);
function orgNotice(text) {
  text = String(text || '').trim().slice(0, 200);
  S.notice = text ? { id: Date.now(), text } : null;
  if (text) addLog({ type: 'admin', text: 'Announcement: ' + text });
  save(); broadcast();
}
function orgExtend(sec) {
  sec = Math.round(Number(sec));
  if (!S.open) throw fail('No session is open.');
  if (!(sec >= 5 && sec <= 300)) throw fail('Add between 5 and 300 seconds.');
  S.endsAt += sec * 1000;
  addLog({ type: 'admin', text: `Added ${sec}s to the clock` }); save(); broadcast();
}
function orgAdjust(name, delta, note) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  delta = Math.round(Number(delta));
  if (!delta || Math.abs(delta) > CFG.budget * 10) throw fail('Enter a non-zero whole number of JC.');
  S.adj[t.name] = (S.adj[t.name] || 0) + delta;
  addLog({ type: 'admin', hall: t.hall, text: `${delta > 0 ? 'Added' : 'Removed'} ${Math.abs(delta)} JC ${delta > 0 ? 'to' : 'from'} ${t.name}${note ? ' (' + String(note).slice(0, 80) + ')' : ''}` });
  save(); broadcast();
}
function orgKick(name) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  if (spent(t.name) > 0) throw fail('This team already owns components, so it cannot be removed.');
  for (const [k, b] of Object.entries(S.bids)) if (b.team === t.name) delete S.bids[k];
  delete S.teams[slug(t.name)]; delete S.adj[t.name];
  for (const c of [...clients]) if (c.token === t.token) { try { c.res.end(); } catch (e) { /* gone */ } clients.delete(c); }
  addLog({ type: 'admin', text: `Removed team ${t.name}` }); save(); broadcast();
}
function orgProblem(name, id) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  if (id) { if (!PROBLEMS.find(p => p.id === String(id))) throw fail('Unknown problem statement.'); t.problem = String(id); } else t.problem = null;
  addLog({ type: 'admin', hall: t.hall, text: `Problem statement for ${t.name} ${id ? 'set' : 'unlocked'}` }); save(); broadcast();
}

/* ---------- organiser key (with attempt limit) ---------- */
const attempts = new Map();
function clientIp(req) {
  if (TRUST_PROXY) { const f = req.headers['x-forwarded-for']; if (f) return String(f).split(',')[0].trim(); }
  return req.socket.remoteAddress || 'x';
}
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
function orgAuth(req) {
  const ip = clientIp(req), a = attempts.get(ip) || { n: 0, until: 0 };
  if (Date.now() < a.until) throw fail('Too many wrong keys. Try again in a little while.', 429);
  const key = req.headers['x-organiser-key'] || '';
  if (crypto.timingSafeEqual(sha(key), sha(ORG_KEY))) { attempts.delete(ip); return; }
  a.n++; if (a.n >= 5) { a.n = 0; a.until = Date.now() + 30000; }
  attempts.set(ip, a);
  throw fail('Wrong key.', 401);
}

/* ---------- http ---------- */
function body(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 10000) { reject(fail('Request too large.', 413)); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(fail('Bad request.')); } });
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const PAGES = { '/': 'index.html', '/organiser': 'organiser.html' };
const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveFile(res, file, type, cache) {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'Not found.' });
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
    res.end(buf);
  });
}

const q = v => '"' + String(v).replace(/"/g, '""') + '"';
function csv() {
  const probTitle = id => (PROBLEMS.find(p => p.id === id) || {}).title || '';
  const rows = Object.values(S.teams).sort((a, b) => a.hall - b.hall || a.seat - b.seat).map(t => {
    const own = [];
    for (const r of Object.values(S.results)) for (const w of r.winners) if (w.team === t.name) own.push(`${ITEMS[r.idx][1]} (${w.amt} JC)`);
    for (const b of S.buys) if (b.team === t.name) own.push(`${ITEMS[b.item][1]} (shop, ${b.price} JC)`);
    const sp = spent(t.name);
    return [paddle(t), q(t.name), t.hall, q(probTitle(t.problem)), sp, S.adj[t.name] || 0, balanceOf(t.name), q(own.join('; '))].join(',');
  });
  return ['paddle,team,hall,problem,spent_jc,adjustment_jc,balance_jc,components'].concat(rows).join('\n');
}
function bidsCsv() {
  const rows = S.log.filter(e => e.type === 'bid' || e.type === 'sold' || e.type === 'buy').map(e =>
    [new Date(e.t).toISOString(), e.type, e.hall, e.paddle || '', q(e.team), e.idx + 1, q(ITEMS[e.idx][1]), e.amt].join(','));
  return ['time,event,hall,paddle,team,lot,item,jc'].concat(rows).join('\n');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true, slot: S.slot, teams: Object.keys(S.teams).length });
    if (req.method === 'GET' && PAGES[p]) return serveFile(res, path.join(__dirname, 'public', PAGES[p]), 'text/html; charset=utf-8', 'no-store');
    if (req.method === 'GET' && /^\/assets\/[a-z0-9][a-z0-9._-]*$/.test(p)) {
      const type = MIME[path.extname(p)];
      if (!type) throw fail('Not found.', 404);
      return serveFile(res, path.join(__dirname, 'public', 'assets', p.slice(8)), type, 'no-cache');
    }
    if (req.method === 'GET' && p === '/api/config')
      return send(res, 200, {
        event: EVENT_NAME, items: ITEMS, shop: SHOP, slots: SLOTS, budget: CFG.budget, inc: CFG.inc, snipeSec: CFG.snipeSec,
        halls: CFG.halls, cap: CFG.cap, perSlot: CFG.perSlot, roundSec: CFG.roundSec, gapSec: CFG.gapSec, maxExt: CFG.maxExt,
        problems: PROBLEMS, requireProblem: PROBLEMS.length > 0,
      });

    /* team api */
    if (req.method === 'POST' && p === '/api/join') { const b = await body(req); return send(res, 200, join(b.name, b.token, b.pin)); }
    if (req.method === 'GET' && p === '/api/events') {
      if (!teamByToken(url.searchParams.get('token'))) throw fail('Unknown team. Join again.', 401);
      return openStream(req, res, 'team', url.searchParams.get('token'));
    }
    if (req.method === 'POST' && (p === '/api/bid' || p === '/api/buy' || p === '/api/problem')) {
      const b = await body(req), t = teamByToken(b.token);
      if (!t) throw fail('Unknown team. Join again.', 401);
      if (p === '/api/bid') placeBid(t, b.idx, b.amt); else if (p === '/api/buy') buy(t, b.item); else chooseProblem(t, b.id);
      return send(res, 200, { ok: true });
    }

    /* organiser api (key in the X-Organiser-Key header only) */
    if (p.startsWith('/api/org/')) {
      orgAuth(req);
      if (req.method === 'GET' && p === '/api/org/ping') return send(res, 200, { ok: true });
      if (req.method === 'GET' && p === '/api/org/events') return openStream(req, res, 'org');
      if (req.method === 'GET' && (p === '/api/org/export.csv' || p === '/api/org/bids.csv')) {
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(p.endsWith('export.csv') ? csv() : bidsCsv());
      }
      if (req.method === 'POST') {
        const b = await body(req);
        if (p === '/api/org/start') { if (S.slot >= 0) throw fail('Already started.'); openSlot(0); }
        else if (p === '/api/org/close') { if (!S.open) throw fail('No session is open.'); closeSlot(); }
        else if (p === '/api/org/next') { if (S.open || S.slot < 0 || S.slot + 1 >= SLOTS.length) throw fail('Cannot open the next session now.'); openSlot(S.slot + 1); }
        else if (p === '/api/org/auto') { S.auto = !!b.on; save(); broadcast(); }
        else if (p === '/api/org/pause') pause();
        else if (p === '/api/org/resume') resume();
        else if (p === '/api/org/extend') orgExtend(b.sec);
        else if (p === '/api/org/notice') orgNotice(b.text);
        else if (p === '/api/org/register') { S.regOpen = !!b.open; save(); broadcast(); }
        else if (p === '/api/org/adjust') orgAdjust(b.name, b.delta, b.note);
        else if (p === '/api/org/kick') orgKick(b.name);
        else if (p === '/api/org/problem') orgProblem(b.name, b.id);
        else if (p === '/api/org/reset') { if (b.confirm !== 'RESET') throw fail('Type RESET to confirm.'); resetAll(); }
        else throw fail('Not found.', 404);
        return send(res, 200, { ok: true });
      }
    }
    throw fail('Not found.', 404);
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Server error.' });
    if (!e.status) console.error(e);
  }
});

server.listen(PORT, () => {
  console.log(`${EVENT_NAME} server on port ${PORT}`);
  console.log(`  Teams:     http://localhost:${PORT}/`);
  console.log(`  Organiser: http://localhost:${PORT}/organiser`);
  console.log(`  ${SLOTS.length} sessions, ${SHOP.length} shop items, ${PROBLEMS.length} problem statements, ${CFG.halls} halls x ${CFG.cap} teams, budget ${CFG.budget} JC`);
  if (ORG_KEY === 'JCkPwM') console.log('  WARNING: using the default organiser key. Set ORGANISER_KEY before a real event.');
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { saveNow(); process.exit(0); });
process.on('uncaughtException', e => console.error('Unexpected error:', e));
process.on('unhandledRejection', e => console.error('Unexpected rejection:', e));
