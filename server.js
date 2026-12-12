'use strict';
/*
 * JIDO PreDastaan - Quiz and Auction server.  No npm packages needed. Node 18 or newer.
 *   node server.js
 * Team page:      http://HOST:3000/
 * Organiser page: http://HOST:3000/organiser   (locked with ORGANISER_KEY)
 *
 * Flow:  load teams -> QUIZ stage (server marks it) -> WAITING stage (design round, offline)
 *        -> organiser enters the qualified teams -> AUCTION stage -> handover -> shut the server down.
 * The server is the single source of truth: it serves the quiz, marks every answer, checks every bid,
 * runs the clock, settles each session and stores everything in DATA_DIR/state.json.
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
const EVENT_NAME = env('EVENT_NAME', 'JIDO PreDastaan');
const CFG = {
  inc: +env('MIN_INCREMENT', 2),     // minimum raise over your own last bid
  roundSec: +env('ROUND_SEC', 90),   // length of each auction session
  gapSec: +env('GAP_SEC', 5),        // pause between sessions
  snipeSec: +env('SNIPE_SEC', 10),   // a bid in the last N seconds resets the clock to N seconds
  maxExt: +env('MAX_EXTENSIONS', 3), // at most this many resets per session
  perSlot: +env('PER_SLOT', 6),      // components per session
  halls: +env('HALLS', 5),           // number of halls
  cap: +env('HALL_CAPACITY', 10),    // teams per hall
};
/* Defaults for settings the organiser can change in the console (until the auction starts). */
const DEFAULTS = {
  baseJc: +env('BASE_JC', 1000),          // JC every team gets, the same for all
  jcPerPoint: +env('JC_PER_POINT', 5),    // each quiz point is multiplied by this and added
  quizCount: +env('QUIZ_COUNT', 0),       // questions per team (0 = every question, in a random order)
  quizSec: +env('QUIZ_SEC', 1200),        // total seconds for the whole quiz paper (per team, from its own start)
};
const GRACE = 3;                          // seconds of network grace on every question
const TRUST_PROXY = env('TRUST_PROXY', '0') === '1';
const DATA_DIR = env('DATA_DIR', path.join(__dirname, 'data'));
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ITEMS = JSON.parse(fs.readFileSync(env('ITEMS_FILE', path.join(__dirname, 'items.json')), 'utf8')); // [category,name,lotSize,lots per hall,start]
/* Essential components: NOT auctioned and NOT free. Each is a shop item with its own price, bought separately by any team that wants it.
   essentials.json rows: { "name": "...", "price": 40, "stock": 12, "qty": 1 }  (stock = how many each hall can buy, qty = pieces per purchase) */
let ESS_COUNT = 0;
try {
  const ess = JSON.parse(fs.readFileSync(env('ESSENTIALS_FILE', path.join(__dirname, 'essentials.json')), 'utf8'));
  for (const e of ess) {
    const price = Math.round(Number(e && e.price)), stock = Math.round(Number(e && e.stock === undefined ? 10 : e && e.stock));
    if (!e || !e.name || !(price > 0) || !(stock > 0)) { console.error('essentials.json: skipped a row (needs name, price above 0 and stock above 0):', JSON.stringify(e)); continue; }
    ITEMS.push(['Essentials', String(e.name).slice(0, 80), Math.max(1, Math.round(Number(e.qty) || 1)), stock, price]);
    ESS_COUNT++;
  }
} catch (e) { /* no essentials.json */ }

const SHOP = [], AUC = [];
ITEMS.forEach((it, i) => (it[0] === 'Essentials' || it[0] === 'Wiring & Basics' || it[4] <= 3 ? SHOP : AUC).push(i));
const SLOTS = [];
for (let q = 0; q < AUC.length; q += CFG.perSlot) SLOTS.push(AUC.slice(q, q + CFG.perSlot));

/* ---------- state ---------- */
const fresh = () => ({
  stage: 'quiz',                      // quiz -> waiting -> auction
  slot: -1, open: false, endsAt: 0, auto: true, closedAt: 0, ext: 0,
  paused: false, pausedAt: 0, notice: null, nextNo: 1,
  settings: Object.assign({}, DEFAULTS),
  quiz: { questions: [], status: 'idle', manual: {} },   // status: idle | open | closed
  teams: {}, bids: {}, results: {}, buys: [], adj: {}, handed: {}, log: [],
});
let S = fresh();
try {
  S = Object.assign(fresh(), JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
  S.settings = Object.assign({}, DEFAULTS, S.settings);
  S.quiz = Object.assign(fresh().quiz, S.quiz);
} catch (e) { /* first run */ }
for (const t of Object.values(S.teams)) {
  if (!t.pin) t.pin = String(crypto.randomInt(1000, 10000));
  if (!t.no) t.no = S.nextNo++;
  if (t.qualified === undefined) t.qualified = !!t.hall;
}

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
const round2 = n => Math.round(n * 100) / 100;
const teamByToken = tok => (tok ? Object.values(S.teams).find(t => t.token === tok) : undefined);
const teamByName = n => S.teams[slug(n)] || Object.values(S.teams).find(t => t.name === n);
const paddle = t => (t.hall ? `H${t.hall}-${String(t.seat).padStart(2, '0')}` : `T-${String(t.no).padStart(3, '0')}`);
const addLog = e => { S.log.push(Object.assign({ t: Date.now() }, e)); if (S.log.length > 2500) S.log.splice(0, S.log.length - 2500); };
const cleanName = s => String(s || '').trim().replace(/\s+/g, ' ').slice(0, 30);
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.'\-]*$/u;
const beforeAuction = () => { if (S.slot >= 0) throw fail('The auction has already started, so this can no longer be changed.'); };

/* ---------- money: base JC + quiz points x multiplier + organiser adjustments - spent ---------- */
const effMarks = (t, qid, a) => { const m = (S.quiz.manual[t.name] || {})[qid]; return m !== undefined ? m : a.marks; };
function quizPoints(t) {
  if (!t.quiz) return 0;
  let s = 0;
  for (const [qid, a] of Object.entries(t.quiz.answers)) s += effMarks(t, qid, a);
  return round2(Math.max(0, s));
}
const quizJc = t => Math.round(quizPoints(t) * S.settings.jcPerPoint);
function spent(name) {
  let s = 0;
  for (const r of Object.values(S.results)) for (const w of r.winners) if (w.team === name) s += w.amt;
  for (const b of S.buys) if (b.team === name) s += b.price;
  return s;
}
function balanceOf(name) {
  const t = teamByName(name);
  return S.settings.baseJc + (t ? quizJc(t) : 0) + (S.adj[name] || 0) - spent(name);
}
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

/* ---------- team login (closed list: the organiser creates the teams) ---------- */
const pinTries = new Map();
function login(nameIn, pinIn) {
  const name = cleanName(nameIn), key = slug(name);
  if (!key) throw fail('Enter your team name.');
  const a = pinTries.get(key) || { n: 0, until: 0 };
  if (Date.now() < a.until) throw fail('Too many wrong tries. Wait half a minute and try again.', 429);
  const t = S.teams[key];
  if (!t || String(pinIn || '').trim() !== t.pin) {
    a.n++; if (a.n >= 5) { a.n = 0; a.until = Date.now() + 30000; }
    pinTries.set(key, a);
    throw fail('Team name or PIN not recognised. Check both, or ask an organiser.', 401);
  }
  pinTries.delete(key);
  return { token: t.token, name: t.name };
}

/* ---------- quiz: questions, marking, delivery ---------- */
const norm = s => String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const qById = id => S.quiz.questions.find(q => q.id === id);
const quizEnd = z => z.startedAt + S.settings.quizSec * 1000;
const answeredCount = z => (z.done ? Object.values(z.answers).filter(a => a.resp != null).length : Object.keys(z.resp || {}).length);

/* Check and clean the questions an organiser loads. Returns { questions, errors }. */
function normQuestions(arr) {
  const errors = [], out = [], ids = new Set();
  if (!Array.isArray(arr)) return { questions: [], errors: ['The file must be a list of questions: [ {...}, {...} ].'] };
  if (arr.length > 300) return { questions: [], errors: ['At most 300 questions.'] };
  arr.forEach((raw, i) => {
    const P = `Question ${i + 1}: `, e = m => errors.push(P + m);
    if (!raw || typeof raw !== 'object') return e('is not an object.');
    const q = {
      id: String(raw.id || 'q' + (i + 1)).trim().slice(0, 30),
      type: String(raw.type || 'mcq').toLowerCase(),
      text: String(raw.text || '').trim().slice(0, 1500),
      marks: raw.marks === undefined ? 1 : Number(raw.marks),
      negative: raw.negative === undefined ? 0 : Number(raw.negative),
    };
    if (ids.has(q.id)) e(`id "${q.id}" is used twice.`); ids.add(q.id);
    if (!q.text) e('has no "text".');
    if (!['mcq', 'multi', 'numeric', 'text'].includes(q.type)) return e('"type" must be mcq, multi, numeric or text.');
    if (!(q.marks > 0 && q.marks <= 1000)) e('"marks" must be a number above 0.');
    if (!(q.negative >= 0 && q.negative <= 1000)) e('"negative" must be 0 or more (it is taken off for a wrong answer).');
    if (q.type === 'mcq' || q.type === 'multi') {
      if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 8) return e('needs 2 to 8 "options".');
      q.options = raw.options.map(o => String(o).slice(0, 300));
      if (q.type === 'mcq') {
        q.answer = Number(raw.answer);
        if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.options.length) e('"answer" must be the number of the right option, counting from 0.');
      } else {
        q.answer = Array.isArray(raw.answer) ? [...new Set(raw.answer.map(Number))] : [];
        if (!q.answer.length || q.answer.some(n => !Number.isInteger(n) || n < 0 || n >= q.options.length)) e('"answer" must be a list of right option numbers, counting from 0.');
        q.partial = raw.partial !== false;
      }
    } else if (q.type === 'numeric') {
      q.answer = Number(raw.answer);
      if (!Number.isFinite(q.answer)) e('"answer" must be a number.');
      q.tolerance = raw.tolerance === undefined ? 0 : Number(raw.tolerance);
      if (!(q.tolerance >= 0)) e('"tolerance" must be 0 or more.');
      q.partial = [];
      for (const pt of (raw.partial || [])) {
        const w = Number(pt && pt.within), f = Number(pt && pt.fraction);
        if (!(w > q.tolerance) || !(f > 0 && f < 1)) { e('each "partial" step needs "within" (bigger than tolerance) and "fraction" (between 0 and 1).'); break; }
        q.partial.push({ within: w, fraction: f });
      }
      q.partial.sort((x, y) => x.within - y.within);
    } else {
      q.answer = (Array.isArray(raw.answer) ? raw.answer : raw.answer ? [raw.answer] : []).map(s => String(s)).filter(s => norm(s));
      q.keywords = [];
      for (const k of (raw.keywords || [])) {
        const words = (k && Array.isArray(k.words) ? k.words : []).map(norm).filter(Boolean), m = Number(k && k.marks);
        if (!words.length || !(m > 0)) { e('each keyword group needs "words" (a list) and "marks" above 0.'); break; }
        q.keywords.push({ words, marks: m });
      }
      if (!q.answer.length && !q.keywords.length) e('needs "answer" (accepted answers) or "keywords" (partial marks).');
    }
    out.push(q);
  });
  if (!arr.length) errors.push('The list is empty.');
  return { questions: out, errors };
}

/* What a team is told about the marking of one question. */
function schemeText(q) {
  const neg = q.negative ? ` A wrong answer costs ${q.negative}.` : '';
  if (q.type === 'mcq') return `${q.marks} mark${q.marks === 1 ? '' : 's'}.${neg} Skipping scores 0.`;
  if (q.type === 'multi') {
    const k = q.answer.length;
    if (!q.partial) return `${q.marks} marks, only if you tick exactly the right options.${neg}`;
    const pen = q.negative || round2(q.marks / k);
    return `${q.marks} marks shared across the right options. Each wrong tick removes ${pen}. Never below 0.`;
  }
  if (q.type === 'numeric') {
    const t = q.tolerance ? ` (within ±${q.tolerance})` : '';
    const p = q.partial.length ? ' Close answers earn part marks.' : '';
    return `${q.marks} marks for the right number${t}.${p}${neg}`;
  }
  return `${q.marks} marks for the right answer. Part marks for key points.${neg}`;
}

/* Mark one answer. resp is in the question's original option numbering. */
function grade(q, resp) {
  const max = q.marks;
  if (resp == null || resp === '' || (Array.isArray(resp) && !resp.length)) return { marks: 0, note: 'skipped' };
  let m = 0, note = '';
  if (q.type === 'mcq') {
    if (resp === q.answer) { m = max; note = 'correct'; } else { m = -q.negative; note = 'wrong'; }
  } else if (q.type === 'multi') {
    const sel = [...new Set(resp)], c = sel.filter(i => q.answer.includes(i)).length, w = sel.length - c;
    if (!q.partial) {
      if (c === q.answer.length && !w) { m = max; note = 'correct'; } else { m = -q.negative; note = 'wrong'; }
    } else {
      const pen = q.negative || max / q.answer.length;
      m = Math.max(0, max * c / q.answer.length - w * pen);
      note = c === q.answer.length && !w ? 'correct' : c ? 'partial' : 'wrong';
    }
  } else if (q.type === 'numeric') {
    const v = parseFloat(String(resp).replace(/,/g, '.').trim());
    if (!Number.isFinite(v)) return { marks: 0, note: 'not a number' };
    const d = Math.abs(v - q.answer);
    if (d <= q.tolerance + 1e-9) { m = max; note = 'correct'; }
    else {
      const step = q.partial.find(s => d <= s.within + 1e-9);
      if (step) { m = max * step.fraction; note = 'partial'; } else { m = -q.negative; note = 'wrong'; }
    }
  } else {
    const r = norm(resp);
    if (q.answer.some(a => norm(a) === r)) { m = max; note = 'correct'; }
    else {
      const padded = ` ${r} `;
      for (const k of q.keywords) if (k.words.some(w => padded.includes(` ${w} `))) m += k.marks;
      m = Math.min(max, m);
      if (m > 0) note = m >= max ? 'correct' : 'partial'; else { m = -q.negative; note = 'wrong'; }
    }
  }
  return { marks: round2(m), note };
}

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function quizStart(t) {
  if (S.stage !== 'quiz') throw fail('The quiz is not running.');
  if (S.quiz.status !== 'open') throw fail(S.quiz.status === 'closed' ? 'The quiz has closed.' : 'The quiz has not opened yet.');
  if (t.quiz) return;
  const qs = S.quiz.questions;
  if (!qs.length) throw fail('No questions are loaded.');
  let order = shuffle(qs.map(q => q.id));
  const n = S.settings.quizCount;
  if (n > 0 && n < order.length) order = order.slice(0, n);
  const perm = {};
  for (const id of order) { const q = qById(id); if (q.options) perm[id] = shuffle(q.options.map((_, i) => i)); }
  /* One clock for the whole paper, started by the team's own Start button. Answers are saved as the team goes
     (resp) and marked when the paper ends (submit, time up, or the organiser closing the quiz). */
  t.quiz = { order, perm, startedAt: Date.now(), resp: {}, answers: {}, done: false };
  addLog({ type: 'quiz', team: t.name, text: `${t.name} started the quiz (${order.length} questions)` });
  save(); broadcast();
}
/* Mark every question of one team's paper and close it. Called once per team. */
function quizFinish(t, why) {
  const z = t.quiz; if (!z || z.done) return;
  for (const id of z.order) {
    const r = z.resp[id], g = grade(qById(id), r === undefined ? null : r);
    z.answers[id] = { resp: r === undefined ? null : r, marks: g.marks, note: g.note, t: (z.at && z.at[id]) || Date.now() };
  }
  z.done = true; z.doneAt = Date.now(); if (why) z[why] = true;
  addLog({ type: 'quiz', team: t.name, text: `${t.name} ${why === 'timeUp' ? 'ran out of time' : why === 'cutOff' ? 'was stopped by the organiser' : 'submitted the quiz'}` });
}
/* Save (or clear) the answer to one question. Free to change until the team submits or time runs out. */
function quizSave(t, qid, resp) {
  const z = t.quiz;
  if (!z || z.done) throw fail('You have no open quiz.', 409);
  if (S.stage !== 'quiz' || S.quiz.status !== 'open') throw fail('The quiz is closed.', 409);
  if (Date.now() > quizEnd(z) + GRACE * 1000) { quizFinish(t, 'timeUp'); save(); broadcast(); throw fail('Time is up. Your answers were submitted.', 409); }
  qid = String(qid);
  const q = z.order.includes(qid) && qById(qid); if (!q) throw fail('Unknown question.', 400);
  let r = null;
  if (resp != null && resp !== '') {
    if (q.type === 'mcq') {
      const d = Number(resp);
      if (!Number.isInteger(d) || d < 0 || d >= z.perm[qid].length) throw fail('Invalid answer.');
      r = z.perm[qid][d];
    } else if (q.type === 'multi') {
      if (!Array.isArray(resp)) throw fail('Invalid answer.');
      const ds = [...new Set(resp.map(Number))];
      if (ds.some(d => !Number.isInteger(d) || d < 0 || d >= z.perm[qid].length)) throw fail('Invalid answer.');
      r = ds.length ? ds.map(d => z.perm[qid][d]) : null;
    } else r = String(resp).slice(0, 200).trim() || null;
  }
  z.at = z.at || {};
  if (r === null) delete z.resp[qid]; else { z.resp[qid] = r; z.at[qid] = Date.now(); }
  save(); broadcast(true);
}
function quizSubmit(t) {
  const z = t.quiz;
  if (!z) throw fail('You have not started the quiz.', 409);
  if (z.done) return;
  const late = Date.now() > quizEnd(z) + GRACE * 1000;
  quizFinish(t, late ? 'timeUp' : null);
  save(); broadcast();
}
function quizTick() {
  if (S.stage !== 'quiz' || S.quiz.status !== 'open') return;
  const now = Date.now(); let ch = false;
  for (const t of Object.values(S.teams)) {
    const z = t.quiz; if (!z || z.done) continue;
    if (now > quizEnd(z) + GRACE * 1000) { quizFinish(t, 'timeUp'); ch = true; }
  }
  if (ch) { save(); broadcast(); }
}
/* The small status every team gets on the live stream. Never contains marks or scores. */
function quizView(t) {
  const Q = S.quiz, v = { status: Q.status, count: Q.questions.length, totalSec: S.settings.quizSec };
  const z = t.quiz;
  if (!z) { v.state = 'new'; v.total = S.settings.quizCount > 0 ? Math.min(S.settings.quizCount, Q.questions.length) : Q.questions.length; }
  else if (z.done) { v.state = 'done'; v.total = z.order.length; v.answered = answeredCount(z); }
  else { v.state = 'running'; v.total = z.order.length; v.answered = answeredCount(z); v.endsAt = quizEnd(z); }
  return v;
}
/* The paper itself, sent once when a team starts or comes back. Right answers never leave the server. */
function quizPaper(t) {
  const z = t.quiz;
  if (!z || z.done) throw fail('You have no open quiz.', 409);
  const questions = z.order.map(id => {
    const q = qById(id), o = { id: q.id, type: q.type, text: q.text, marks: q.marks, scheme: schemeText(q) };
    if (q.options) o.options = z.perm[id].map(i => q.options[i]);
    return o;
  });
  const saved = {};
  for (const [id, r] of Object.entries(z.resp)) {
    const q = qById(id);
    if (q.type === 'mcq') saved[id] = z.perm[id].indexOf(r);
    else if (q.type === 'multi') saved[id] = r.map(i => z.perm[id].indexOf(i)).sort((x, y) => x - y);
    else saved[id] = r;
  }
  return { endsAt: quizEnd(z), totalSec: S.settings.quizSec, questions, saved, now: Date.now() };
}

/* organiser: quiz control */
function quizLoad(arr) {
  if (S.quiz.status === 'open') throw fail('Close the quiz before loading new questions.');
  if (Object.values(S.teams).some(t => t.quiz)) throw fail('Some teams have already taken the quiz. Reset the auction first to load a new question set.');
  const { questions, errors } = normQuestions(arr);
  if (errors.length) { const e = fail('The questions need fixing.'); e.details = errors.slice(0, 25); throw e; }
  S.quiz.questions = questions; S.quiz.status = 'idle'; S.quiz.manual = {};
  addLog({ type: 'admin', text: `Loaded ${questions.length} quiz questions` }); save(); broadcast();
  return { count: questions.length, marks: round2(questions.reduce((s, q) => s + q.marks, 0)) };
}
function quizStatus(st) {
  beforeAuction();
  if (st === 'open') {
    if (S.stage !== 'quiz') throw fail('Switch to the Quiz stage first.');
    if (!S.quiz.questions.length) throw fail('Load the questions first.');
    S.quiz.status = 'open';
  } else if (st === 'closed') {
    if (S.quiz.status !== 'open') throw fail('The quiz is not open.');
    for (const t of Object.values(S.teams)) if (t.quiz && !t.quiz.done) quizFinish(t, 'cutOff');
    S.quiz.status = 'closed';
  } else throw fail('Unknown quiz action.');
  addLog({ type: 'admin', text: `Quiz ${st}` }); save(); broadcast();
}
function quizMark(name, qid, marks) {
  beforeAuction();
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  const q = qById(qid), a = t.quiz && t.quiz.answers[qid];
  if (!q || !a) throw fail('That team has no answer recorded for this question.');
  const m = S.quiz.manual[t.name] = S.quiz.manual[t.name] || {};
  if (marks === null || marks === undefined || marks === '') delete m[qid];
  else {
    const v = Number(marks);
    if (!Number.isFinite(v) || v < -q.marks || v > q.marks) throw fail(`Marks must be between -${q.marks} and ${q.marks}.`);
    m[qid] = round2(v);
  }
  addLog({ type: 'admin', team: t.name, text: `Marks for ${t.name} on ${qid}: ${m[qid] === undefined ? 'back to automatic' : m[qid]}` });
  save(); broadcast();
}
function quizResetTeam(name) {
  beforeAuction();
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  t.quiz = null; delete S.quiz.manual[t.name];
  addLog({ type: 'admin', team: t.name, text: `Quiz attempt of ${t.name} cleared` }); save(); broadcast();
}
function quizStats() {
  return S.quiz.questions.map(q => {
    let n = 0, full = 0, skip = 0, sum = 0;
    for (const t of Object.values(S.teams)) {
      const a = t.quiz && t.quiz.answers[q.id]; if (!a) continue;
      n++; const m = effMarks(t, q.id, a); sum += m;
      if (m >= q.marks - 1e-9) full++;
      if (a.resp == null) skip++;
    }
    return { id: q.id, n, full, skip, avg: n ? round2(sum / n) : 0 };
  });
}
function quizReview(name) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  const z = t.quiz, man = S.quiz.manual[t.name] || {};
  const rows = (z ? z.order : []).map(id => {
    const q = qById(id), a = z.answers[id], live = !a && z.resp[id] !== undefined;
    return { id, type: q.type, text: q.text, options: q.options, answer: q.answer, max: q.marks, scheme: schemeText(q),
      answered: !!a || live, resp: a ? a.resp : live ? z.resp[id] : null, auto: a ? a.marks : null, note: a ? a.note : live ? 'not marked yet (team still writing)' : 'not answered yet', manual: man[id] };
  });
  return { team: t.name, paddle: paddle(t), started: !!z, points: quizPoints(t), jc: quizJc(t), rows };
}

/* ---------- teams, stages, halls (organiser) ---------- */
function importTeams(text) {
  const added = [], skipped = [];
  const lines = String(text || '').split(/\r?\n/);
  lines.forEach((line, i) => {
    const raw = line.split(/[,\t;]/)[0];
    const name = cleanName(raw.replace(/^["']|["']$/g, ''));
    if (!name) return;
    if (i === 0 && /^team( name)?$/i.test(name)) return;
    const key = slug(name);
    if (name.length < 2 || !key || !NAME_RE.test(name)) return skipped.push({ line: i + 1, name, reason: 'not a valid team name' });
    if (S.teams[key]) return skipped.push({ line: i + 1, name, reason: 'already on the list' });
    if (Object.keys(S.teams).length >= 500) return skipped.push({ line: i + 1, name, reason: 'list is full (500 teams)' });
    S.teams[key] = { no: S.nextNo++, name, token: crypto.randomBytes(16).toString('hex'), pin: String(crypto.randomInt(1000, 10000)),
      qualified: false, hall: null, seat: null, quiz: null, t: Date.now() };
    added.push(name);
  });
  if (added.length) { addLog({ type: 'admin', text: `Imported ${added.length} teams` }); save(); broadcast(); }
  return { added: added.length, skipped };
}
const hallTeams = h => Object.values(S.teams).filter(t => t.qualified && t.hall === h);
function seatTeam(t, h) {
  const used = new Set(hallTeams(h).filter(x => x !== t).map(x => x.seat));
  let seat = 1; while (used.has(seat)) seat++;
  t.hall = h; t.seat = seat;
}
function unseat(t) { t.hall = null; t.seat = null; }
function autoHalls() {
  beforeAuction();
  const q = Object.values(S.teams).filter(t => t.qualified);
  if (!q.length) throw fail('No teams are on the auction list yet.');
  if (q.length > CFG.halls * CFG.cap) throw fail(`${q.length} teams do not fit in ${CFG.halls} halls of ${CFG.cap}. Raise HALLS or HALL_CAPACITY.`);
  const used = Math.min(CFG.halls, Math.max(1, Math.ceil(q.length / CFG.cap)));
  for (const t of q.filter(x => x.hall && x.hall > used)) unseat(t);
  const todo = q.filter(t => !t.hall).sort((a, b) => quizPoints(b) - quizPoints(a) || a.no - b.no);
  for (const t of todo) {
    let best = 0, bn = Infinity;
    for (let h = 1; h <= used; h++) { const n = hallTeams(h).length; if (n < CFG.cap && n < bn) { best = h; bn = n; } }
    if (!best) throw fail('The halls are full.');
    seatTeam(t, best);
  }
  addLog({ type: 'admin', text: `Seated ${todo.length} teams across ${used} hall${used > 1 ? 's' : ''}` }); save(); broadcast();
  return { seated: todo.length, halls: used };
}
/* Replace the auction list with the pasted teams. Each line: team name, optional hall number. */
function setQualified(text) {
  beforeAuction();
  const want = [], unknown = [], bad = [];
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    const parts = line.split(/[,\t;]/).map(s => s.trim());
    const name = cleanName(parts[0].replace(/^["']|["']$/g, ''));
    if (!name) return;
    if (i === 0 && /^team( name)?$/i.test(name)) return;
    const t = teamByName(name);
    if (!t) return unknown.push(name);
    let hall = null;
    if (parts[1]) { hall = Number(parts[1]); if (!Number.isInteger(hall) || hall < 1 || hall > CFG.halls) { bad.push(`${t.name}: hall must be 1 to ${CFG.halls}`); return; } }
    want.push({ t, hall });
  });
  if (unknown.length || bad.length) {
    const e = fail('Nothing was changed. Fix these lines and send again.');
    e.details = unknown.map(n => `"${n}" is not on the team list (import it first, or check the spelling).`).concat(bad); throw e;
  }
  const per = {};
  want.forEach(w => { if (w.hall) per[w.hall] = (per[w.hall] || 0) + 1; });
  for (const [h, n] of Object.entries(per)) if (n > CFG.cap) throw fail(`Hall ${h} would have ${n} teams, more than the capacity of ${CFG.cap}.`);
  for (const t of Object.values(S.teams)) { t.qualified = false; unseat(t); }
  want.forEach(w => { w.t.qualified = true; });
  want.filter(w => w.hall).forEach(w => seatTeam(w.t, w.hall));
  addLog({ type: 'admin', text: `Auction list set: ${want.length} teams` }); save(); broadcast();
  return { qualified: want.length, needHall: want.filter(w => !w.hall).length };
}
function toggleQualified(name, on) {
  beforeAuction();
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  t.qualified = !!on; if (!on) unseat(t);
  addLog({ type: 'admin', team: t.name, text: `${t.name} ${on ? 'added to' : 'removed from'} the auction list` }); save(); broadcast();
}
function setHall(name, hall) {
  beforeAuction();
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  if (!t.qualified) throw fail('Add the team to the auction list first.');
  if (!hall) { unseat(t); }
  else {
    hall = Number(hall);
    if (!Number.isInteger(hall) || hall < 1 || hall > CFG.halls) throw fail(`Hall must be 1 to ${CFG.halls}.`);
    if (t.hall !== hall && hallTeams(hall).length >= CFG.cap) throw fail(`Hall ${hall} is full (${CFG.cap} teams).`);
    if (t.hall !== hall) seatTeam(t, hall);
  }
  save(); broadcast();
}
function setStage(stage) {
  if (!['quiz', 'waiting', 'auction'].includes(stage)) throw fail('Unknown stage.');
  if (stage === S.stage) return;
  if (stage === 'quiz' && S.slot >= 0) throw fail('The auction has started, so you cannot go back to the quiz.');
  if (S.quiz.status === 'open' && stage !== 'quiz') throw fail('Close the quiz first.');
  if (stage === 'auction') {
    const q = Object.values(S.teams).filter(t => t.qualified);
    if (!q.length) throw fail('Enter the auction team list first.');
    if (q.some(t => !t.hall)) throw fail('Some teams on the auction list have no hall. Use "Seat unassigned teams".');
  }
  S.stage = stage;
  addLog({ type: 'admin', text: `Stage: ${stage}` }); save(); broadcast();
}
function setSettings(b) {
  beforeAuction();
  const n = (v, lo, hi, what) => { v = Number(v); if (!Number.isFinite(v) || v < lo || v > hi) throw fail(`${what} must be between ${lo} and ${hi}.`); return v; };
  const s = S.settings;
  if (S.quiz.status === 'open' && ((b.quizSec !== undefined && Math.round(Number(b.quizSec)) !== s.quizSec) || (b.quizCount !== undefined && Math.round(Number(b.quizCount)) !== s.quizCount)))
    throw fail('The quiz is open. Close it before changing the quiz time or the number of questions.');
  if (b.baseJc !== undefined) s.baseJc = Math.round(n(b.baseJc, 0, 1e6, 'Base JC'));
  if (b.jcPerPoint !== undefined) s.jcPerPoint = round2(n(b.jcPerPoint, 0, 10000, 'JC per quiz point'));
  if (b.quizCount !== undefined) s.quizCount = Math.round(n(b.quizCount, 0, 300, 'Questions per team'));
  if (b.quizSec !== undefined) s.quizSec = Math.round(n(b.quizSec, 30, 14400, 'Quiz time (seconds)'));
  addLog({ type: 'admin', text: `Settings: base ${s.baseJc} JC, ${s.jcPerPoint} JC per quiz point, ${s.quizCount || 'all'} questions, ${Math.round(s.quizSec / 6) / 10} min for the whole quiz` });
  save(); broadcast();
}

/* ---------- auction: team actions ---------- */
function needAuctionTeam(t) {
  if (S.stage !== 'auction') throw fail('The auction is not open yet.');
  if (!t.qualified || !t.hall) throw fail('Your team is not on the auction list.');
}
function placeBid(team, idxIn, amtIn) {
  const idx = Number(idxIn), amt = Number(amtIn);
  needAuctionTeam(team);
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
  needAuctionTeam(team);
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

/* ---------- auction: session control ---------- */
function openSlot(k) {
  S.slot = k; S.open = true; S.endsAt = Date.now() + CFG.roundSec * 1000; S.closedAt = 0; S.ext = 0;
  addLog({ type: 'open', slot: k });
  save(); broadcast();
}
function startAuction() {
  if (S.slot >= 0) throw fail('Already started.');
  if (S.stage !== 'auction') throw fail('Switch to the Auction stage first.');
  if (!SLOTS.length) throw fail('There are no auction lots in items.json.');
  openSlot(0);
}
function closeSlot() {
  const items = SLOTS[S.slot], end = S.endsAt, rem = {}, W = {};
  const halls = [...new Set(Object.values(S.teams).filter(t => t.qualified && t.hall).map(t => t.hall))];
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
      const tm = teamByName(w.team);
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
/* Reset clears teams, scores and the auction. The loaded questions and the settings are kept. */
function resetAll() {
  const keep = { settings: S.settings, questions: S.quiz.questions };
  S = fresh(); S.settings = keep.settings; S.quiz.questions = keep.questions;
  lastAct.clear(); saveNow(); broadcast();
}

/* clock: closes sessions on time, opens the next one when auto is on, times out quiz questions */
setInterval(() => {
  quizTick();
  const now = Date.now();
  if (S.slot < 0 || S.paused) return;
  if (S.open && now >= S.endsAt) closeSlot();
  else if (S.auto !== false && !S.open && S.closedAt > 0 && S.slot + 1 < SLOTS.length && now >= S.closedAt + CFG.gapSec * 1000) openSlot(S.slot + 1);
}, 250);

/* ---------- snapshots and live streams ---------- */
const pubState = () => ({
  stage: S.stage, slot: S.slot, open: S.open, endsAt: S.endsAt, auto: S.auto, closedAt: S.closedAt,
  paused: S.paused, pausedAt: S.pausedAt, ext: S.ext, total: SLOTS.length, notice: S.notice, done: finished(),
});
function meOf(t) {
  const sp = spent(t.name), bal = balanceOf(t.name), com = committed(t.name, t.hall, -1);
  return {
    name: t.name, hall: t.hall, seat: t.seat, paddle: paddle(t), qualified: !!t.qualified,
    spent: sp, balance: bal, committed: com, free: bal - com,
    adj: S.adj[t.name] || 0,
    quiz: quizView(t),
  };
}
const emptyBase = () => JSON.stringify({ now: Date.now(), state: pubState(), teams: [], bids: [], results: {}, buys: [], tape: [] });
function hallBase(h) {
  if (!h) return emptyBase();
  const results = {};
  for (const [k, v] of Object.entries(S.results)) if (v.hall === h) results[k] = v;
  return JSON.stringify({
    now: Date.now(), state: pubState(),
    teams: hallTeams(h).sort((a, b) => a.seat - b.seat).map(x => ({ name: x.name, seat: x.seat, paddle: paddle(x) })),
    bids: Object.values(S.bids).filter(b => b.hall === h),
    results, buys: S.buys.filter(b => b.hall === h),
    tape: S.log.filter(e => e.hall === h && (e.type === 'bid' || e.type === 'sold' || e.type === 'buy')).slice(-40),
  });
}
const teamPayload = (t, base) => '{"me":' + JSON.stringify(meOf(t)) + ',' + base.slice(1);
function orgSnap() {
  const Q = S.quiz, all = Object.values(S.teams);
  return {
    now: Date.now(), state: pubState(), settings: S.settings,
    quiz: { status: Q.status, count: Q.questions.length, totalSec: S.settings.quizSec,
      started: all.filter(t => t.quiz).length, done: all.filter(t => t.quiz && t.quiz.done).length },
    teams: all.map(x => {
      const z = x.quiz;
      return {
        name: x.name, no: x.no, hall: x.hall, seat: x.seat, paddle: paddle(x), pin: x.pin, qualified: !!x.qualified,
        qstate: !z ? 'new' : z.done ? 'done' : 'running', qdone: z ? answeredCount(z) : 0, qtotal: z ? z.order.length : 0, qend: z && !z.done ? quizEnd(z) : 0,
        points: quizPoints(x), quizJc: quizJc(x), adj: S.adj[x.name] || 0,
        spent: spent(x.name), balance: balanceOf(x.name), handed: S.handed[x.name] || 0,
      };
    }),
    bids: Object.values(S.bids), results: S.results, buys: S.buys,
    log: S.log.slice(-250),
  };
}
const clients = new Set();
let pending = false, needTeams = false;
/* broadcast(true) refreshes only the organiser console (used for quiz answer saves, which teams do not need to hear about) */
function broadcast(orgOnly) {
  if (!orgOnly) needTeams = true;
  if (pending) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    const sendTeams = needTeams; needTeams = false;
    const bases = new Map();
    let orgStr = null;
    for (const c of clients) {
      try {
        if (c.kind !== 'org' && !sendTeams) continue;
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

/* ---------- organiser: other actions ---------- */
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
  if (!delta || Math.abs(delta) > 1e6) throw fail('Enter a non-zero whole number of JC.');
  S.adj[t.name] = (S.adj[t.name] || 0) + delta;
  addLog({ type: 'admin', hall: t.hall, text: `${delta > 0 ? 'Added' : 'Removed'} ${Math.abs(delta)} JC ${delta > 0 ? 'to' : 'from'} ${t.name}${note ? ' (' + String(note).slice(0, 80) + ')' : ''}` });
  save(); broadcast();
}
function orgKick(name) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  if (spent(t.name) > 0) throw fail('This team already owns components, so it cannot be removed.');
  for (const [k, b] of Object.entries(S.bids)) if (b.team === t.name) delete S.bids[k];
  delete S.teams[slug(t.name)]; delete S.adj[t.name]; delete S.handed[t.name]; delete S.quiz.manual[t.name];
  for (const c of [...clients]) if (c.token === t.token) { try { c.res.end(); } catch (e) { /* gone */ } clients.delete(c); }
  addLog({ type: 'admin', text: `Removed team ${t.name}` }); save(); broadcast();
}
function orgHandover(name, done) {
  const t = teamByName(name); if (!t) throw fail('Unknown team.', 404);
  if (done) S.handed[t.name] = Date.now(); else delete S.handed[t.name];
  addLog({ type: 'admin', team: t.name, text: `Components ${done ? 'handed over to' : 'handover undone for'} ${t.name}` }); save(); broadcast();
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
function body(req, limit) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > limit) { reject(fail('Request too large.', 413)); req.destroy(); } });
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

/* CSV: quote every text cell, and stop spreadsheets from running a cell that starts with = + - @ */
const q = v => '"' + String(v).replace(/^[=+\-@]/, "'$&").replace(/"/g, '""') + '"';
const ownedBy = name => {
  const own = [];
  for (const r of Object.values(S.results)) for (const w of r.winners) if (w.team === name) own.push(`${ITEMS[r.idx][1]} x${ITEMS[r.idx][2]} (${w.amt} JC)`);
  for (const b of S.buys) if (b.team === name) own.push(`${ITEMS[b.item][1]} x${ITEMS[b.item][2]} (shop, ${b.price} JC)`);
  return own;
};
const teamsSorted = () => Object.values(S.teams).sort((a, b) => (a.hall || 99) - (b.hall || 99) || (a.seat || 0) - (b.seat || 0) || a.no - b.no);
function csv() {
  const rows = teamsSorted().filter(t => t.qualified).map(t => {
    return [q(paddle(t)), q(t.name), t.hall || '', quizPoints(t), quizJc(t), S.settings.baseJc, S.adj[t.name] || 0, spent(t.name), balanceOf(t.name),
      q(ownedBy(t.name).join('; ')), S.handed[t.name] ? 'yes' : 'no'].join(',');
  });
  return ['paddle,team,hall,quiz_points,quiz_jc,base_jc,adjustment_jc,spent_jc,balance_left_jc,components_won,handed_over'].concat(rows).join('\n');
}
function teamsCsv() {
  return ['team_no,team,pin,qualified,hall,seat'].concat(teamsSorted().sort((a, b) => a.no - b.no)
    .map(t => [t.no, q(t.name), q(t.pin), t.qualified ? 'yes' : 'no', t.hall || '', t.seat || ''].join(','))).join('\n');
}
function quizCsv() {
  const qs = S.quiz.questions;
  const head = ['team', 'paddle'].concat(qs.map(x => x.id), ['quiz_points', 'quiz_jc']).join(',');
  const rows = Object.values(S.teams).sort((a, b) => a.no - b.no).map(t => {
    const cells = qs.map(x => { const a = t.quiz && t.quiz.answers[x.id]; return a ? effMarks(t, x.id, a) : ''; });
    return [q(t.name), q(paddle(t))].concat(cells, [quizPoints(t), quizJc(t)]).join(',');
  });
  return [head].concat(rows).join('\n');
}
function bidsCsv() {
  const rows = S.log.filter(e => e.type === 'bid' || e.type === 'sold' || e.type === 'buy').map(e =>
    [new Date(e.t).toISOString(), e.type, e.hall, e.paddle || '', q(e.team), e.idx + 1, q(ITEMS[e.idx][1]), e.amt].join(','));
  return ['time,event,hall,paddle,team,lot,item,jc'].concat(rows).join('\n');
}

/* first run: load quiz.json if the organiser has not loaded questions in the console yet */
if (!S.quiz.questions.length) {
  try {
    const r = normQuestions(JSON.parse(fs.readFileSync(env('QUIZ_FILE', path.join(__dirname, 'quiz.json')), 'utf8')));
    if (r.errors.length) console.error('quiz.json needs fixing:\n  ' + r.errors.join('\n  '));
    else S.quiz.questions = r.questions;
  } catch (e) { /* no quiz.json */ }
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
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true, stage: S.stage, slot: S.slot, teams: Object.keys(S.teams).length });
    if (req.method === 'GET' && PAGES[p]) return serveFile(res, path.join(__dirname, 'public', PAGES[p]), 'text/html; charset=utf-8', 'no-store');
    if (req.method === 'GET' && /^\/assets\/[a-z0-9][a-z0-9._-]*$/.test(p)) {
      const type = MIME[path.extname(p)];
      if (!type) throw fail('Not found.', 404);
      return serveFile(res, path.join(__dirname, 'public', 'assets', p.slice(8)), type, 'no-cache');
    }
    if (req.method === 'GET' && p === '/api/config')
      return send(res, 200, {
        event: EVENT_NAME, items: ITEMS, shop: SHOP, slots: SLOTS, inc: CFG.inc, snipeSec: CFG.snipeSec,
        halls: CFG.halls, cap: CFG.cap, perSlot: CFG.perSlot, roundSec: CFG.roundSec, gapSec: CFG.gapSec, maxExt: CFG.maxExt,
      });

    /* team api */
    if (req.method === 'GET' && p === '/api/quiz/paper') {
      const t = teamByToken(url.searchParams.get('token'));
      if (!t) throw fail('Unknown team. Log in again.', 401);
      return send(res, 200, quizPaper(t));
    }
    if (req.method === 'POST' && p === '/api/login') { const b = await body(req, 2000); return send(res, 200, login(b.name, b.pin)); }
    if (req.method === 'GET' && p === '/api/events') {
      if (!teamByToken(url.searchParams.get('token'))) throw fail('Unknown team. Log in again.', 401);
      return openStream(req, res, 'team', url.searchParams.get('token'));
    }
    if (req.method === 'POST' && ['/api/bid', '/api/buy', '/api/quiz/start', '/api/quiz/answer', '/api/quiz/submit'].includes(p)) {
      const b = await body(req, 4000), t = teamByToken(b.token);
      if (!t) throw fail('Unknown team. Log in again.', 401);
      if (p === '/api/bid') placeBid(t, b.idx, b.amt);
      else if (p === '/api/buy') buy(t, b.item);
      else if (p === '/api/quiz/start') quizStart(t);
      else if (p === '/api/quiz/submit') quizSubmit(t);
      else quizSave(t, b.qid, b.resp);
      return send(res, 200, { ok: true });
    }

    /* organiser api (key in the X-Organiser-Key header only) */
    if (p.startsWith('/api/org/')) {
      orgAuth(req);
      if (req.method === 'GET' && p === '/api/org/ping') return send(res, 200, { ok: true });
      if (req.method === 'GET' && p === '/api/org/events') return openStream(req, res, 'org');
      if (req.method === 'GET' && p === '/api/org/quiz') return send(res, 200, { questions: S.quiz.questions, stats: quizStats(), settings: S.settings });
      if (req.method === 'GET' && p === '/api/org/quiz/team') return send(res, 200, quizReview(url.searchParams.get('name')));
      if (req.method === 'GET' && ['/api/org/export.csv', '/api/org/bids.csv', '/api/org/teams.csv', '/api/org/quiz.csv'].includes(p)) {
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(p.endsWith('export.csv') ? csv() : p.endsWith('bids.csv') ? bidsCsv() : p.endsWith('teams.csv') ? teamsCsv() : quizCsv());
      }
      if (req.method === 'POST') {
        const big = ['/api/org/quiz/load', '/api/org/teams/import', '/api/org/qualify'].includes(p);
        const b = await body(req, big ? 600000 : 10000);
        let out = { ok: true };
        if (p === '/api/org/start') startAuction();
        else if (p === '/api/org/close') { if (!S.open) throw fail('No session is open.'); closeSlot(); }
        else if (p === '/api/org/next') { if (S.open || S.slot < 0 || S.slot + 1 >= SLOTS.length) throw fail('Cannot open the next session now.'); openSlot(S.slot + 1); }
        else if (p === '/api/org/auto') { S.auto = !!b.on; save(); broadcast(); }
        else if (p === '/api/org/pause') pause();
        else if (p === '/api/org/resume') resume();
        else if (p === '/api/org/extend') orgExtend(b.sec);
        else if (p === '/api/org/notice') orgNotice(b.text);
        else if (p === '/api/org/adjust') orgAdjust(b.name, b.delta, b.note);
        else if (p === '/api/org/kick') orgKick(b.name);
        else if (p === '/api/org/stage') setStage(b.stage);
        else if (p === '/api/org/settings') setSettings(b);
        else if (p === '/api/org/teams/import') out = Object.assign({ ok: true }, importTeams(b.text));
        else if (p === '/api/org/qualify') out = Object.assign({ ok: true }, setQualified(b.text));
        else if (p === '/api/org/qualify/one') toggleQualified(b.name, b.on);
        else if (p === '/api/org/hall') setHall(b.name, b.hall);
        else if (p === '/api/org/halls/auto') out = Object.assign({ ok: true }, autoHalls());
        else if (p === '/api/org/quiz/load') out = Object.assign({ ok: true }, quizLoad(b.questions));
        else if (p === '/api/org/quiz/clear') { if (S.quiz.status === 'open') throw fail('Close the quiz first.'); if (Object.values(S.teams).some(t => t.quiz)) throw fail('Teams have already taken the quiz.'); S.quiz.questions = []; S.quiz.status = 'idle'; save(); broadcast(); }
        else if (p === '/api/org/quiz/status') quizStatus(b.status);
        else if (p === '/api/org/quiz/mark') quizMark(b.name, b.qid, b.marks);
        else if (p === '/api/org/quiz/reset-team') quizResetTeam(b.name);
        else if (p === '/api/org/handover') orgHandover(b.name, !!b.done);
        else if (p === '/api/org/reset') { if (b.confirm !== 'RESET') throw fail('Type RESET to confirm.'); resetAll(); }
        else throw fail('Not found.', 404);
        return send(res, 200, out);
      }
    }
    throw fail('Not found.', 404);
  } catch (e) {
    if (!res.headersSent) { const o = { error: e.status ? e.message : 'Server error.' }; if (e.details) o.details = e.details; send(res, e.status || 500, o); }
    if (!e.status) console.error(e);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`${EVENT_NAME} server on port ${PORT}`);
  console.log(`  Teams:     http://localhost:${PORT}/`);
  console.log(`  Organiser: http://localhost:${PORT}/organiser`);
  console.log(`  ${S.quiz.questions.length} quiz questions, ${Object.keys(S.teams).length} teams, ${SLOTS.length} auction sessions, ${SHOP.length} shop items (${ESS_COUNT} of them essentials)`);
  console.log(`  Base ${S.settings.baseJc} JC per team + ${S.settings.jcPerPoint} JC per quiz point`);
  if (ORG_KEY === 'JCkPwM') console.log('  WARNING: using the default organiser key. Set ORGANISER_KEY before a real event.');
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { saveNow(); process.exit(0); });
process.on('uncaughtException', e => console.error('Unexpected error:', e));
process.on('unhandledRejection', e => console.error('Unexpected rejection:', e));
