'use strict';
/* End-to-end check of the whole flow. Run: npm test  (starts its own server on a spare port) */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const PORT = 3900 + Math.floor(Math.random() * 90);
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jido-'));
const w = (f, o) => { const p = path.join(DIR, f); fs.writeFileSync(p, JSON.stringify(o)); return p; };
const ITEMS_FILE = w('items.json', [...'ABCDEFG'].map(c => ['Test parts', 'Lot ' + c, 1, 1, 10]).concat([['Wiring & Basics', 'Jumper wires', 1, 2, 4]]));
const ESSENTIALS_FILE = w('essentials.json', [{ name: 'ESP32 board', price: 30, stock: 2, qty: 1 }, { name: 'Zip ties', price: 5, stock: 3, qty: 2 }, { name: 'Bad row', price: 0, stock: 1 }]);
const QUIZ_FILE = w('quiz.json', [
  { id: 'm1', type: 'mcq', text: 'Which drives a motor both ways?', options: ['Zener diode', 'H-bridge driver', 'LDR'], answer: 1, marks: 2, negative: 1, seconds: 5 },
  { id: 'm2', type: 'multi', text: 'Pick the distance sensors.', options: ['HC-SR04', 'VL53L0X', 'LDR', 'Buzzer'], answer: [0, 1], marks: 4, seconds: 5 },
  { id: 'n1', type: 'numeric', text: 'Amps: 12 V over 6 ohms?', answer: 2, tolerance: 0.01, marks: 3, partial: [{ within: 0.5, fraction: 0.5 }], seconds: 5 },
  { id: 't1', type: 'text', text: 'Expand PWM.', answer: ['pulse width modulation'], keywords: [{ words: ['pulse'], marks: 1 }, { words: ['width'], marks: 1 }, { words: ['modulation'], marks: 1 }], marks: 3, seconds: 5 },
]);
const KEY = 'test-key';
const B = `http://localhost:${PORT}`;
let pass = 0, bad = 0;
const ok = (c, m) => { if (c) pass++; else { bad++; console.log('  FAIL:', m); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (p, b, h) => { const r = await fetch(B + p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}), body: JSON.stringify(b || {}) }); return { s: r.status, j: await r.json().catch(() => ({})) }; };
const org = (p, b) => post('/api/org/' + p, b, { 'x-organiser-key': KEY });
const orgGet = async p => { const r = await fetch(B + '/api/org/' + p, { headers: { 'x-organiser-key': KEY } }); return { s: r.status, t: await r.text() }; };
async function snap(token) {
  const r = await fetch(`${B}/api/events?token=${token}`); const rd = r.body.getReader(); let buf = '';
  while (!buf.includes('\n\n', buf.indexOf('data:'))) { const { value } = await rd.read(); buf += Buffer.from(value).toString(); }
  rd.cancel(); return JSON.parse(buf.slice(buf.indexOf('data:') + 5).split('\n')[0]);
}
const idxOf = (q, text) => q.options.indexOf(text);
const perfect = q => q.id === 'm1' ? idxOf(q, 'H-bridge driver') : q.id === 'm2' ? [idxOf(q, 'HC-SR04'), idxOf(q, 'VL53L0X')] : q.id === 'n1' ? '2' : 'Pulse Width Modulation';
const partial = q => q.id === 'm1' ? idxOf(q, 'Zener diode') : q.id === 'm2' ? [idxOf(q, 'HC-SR04')] : q.id === 'n1' ? '2.3' : 'pulse width';
const skipAll = () => null;
async function osnap() {
  const r = await fetch(`${B}/api/org/events`, { headers: { 'x-organiser-key': KEY } }); const rd = r.body.getReader(); let buf = '';
  while (!buf.includes('\n\n', buf.indexOf('data:'))) { const { value } = await rd.read(); buf += Buffer.from(value).toString(); }
  rd.cancel(); return JSON.parse(buf.slice(buf.indexOf('data:') + 5).split('\n')[0]);
}
const teamOf = async name => (await osnap()).teams.find(t => t.name === name);
const getPaper = async token => { const r = await fetch(`${B}/api/quiz/paper?token=${token}`); return Object.assign({ s: r.status }, await r.json()); };
/* start, save an answer to every question (each function in fns is one pass, so the last pass wins), then submit */
async function takeQuiz(token, fns, submit = true) {
  let r = await post('/api/quiz/start', { token }); if (r.s !== 200) return r;
  const paper = await getPaper(token);
  for (const fn of [].concat(fns)) for (const q of paper.questions) { r = await post('/api/quiz/answer', { token, qid: q.id, resp: fn(q) }); if (r.s !== 200) return r; }
  return submit ? post('/api/quiz/submit', { token }) : { s: 200 };
}

(async () => {
  const srv = spawn('node', ['server.js'], { env: Object.assign({}, process.env, { PORT, DATA_DIR: DIR, ORGANISER_KEY: KEY, ITEMS_FILE, ESSENTIALS_FILE, QUIZ_FILE, ROUND_SEC: 4, GAP_SEC: 1, HALLS: 2, HALL_CAPACITY: 2, SNIPE_SEC: 2, MAX_EXTENSIONS: 1, BASE_JC: 100, JC_PER_POINT: 10, QUIZ_SEC: 8 }), stdio: 'ignore' });
  try {
    for (let i = 0; i < 30; i++) { try { await fetch(B + '/healthz'); break; } catch (e) { await sleep(100); } }
    const cfg = await (await fetch(B + '/api/config')).json();
    const essIdx = cfg.items.map((it, i) => i).filter(i => cfg.items[i][0] === 'Essentials');
    ok(cfg.slots.length === 2 && cfg.essentials === undefined, 'config has sessions and no free essential pack');
    ok(essIdx.length === 2 && essIdx.every(i => cfg.shop.includes(i)) && !cfg.slots.flat().some(i => essIdx.includes(i)), 'essentials with a price become shop items and are never in an auction session (the row without a price is skipped)');
    ok(cfg.items[essIdx[0]][4] === 30 && cfg.items[essIdx[1]][2] === 2 && cfg.items[essIdx[1]][4] === 5, 'each essential keeps its own price and pieces per purchase');
    ok(!('budget' in cfg) && !('problems' in cfg), 'old budget and problem settings are gone');
    const lot = cfg.slots[0][0], lot2 = cfg.slots[0][1], start = cfg.items[lot][4];

    /* ---- closed team list ---- */
    ok((await post('/api/login', { name: 'Alpha Bots', pin: '1234' })).s === 401, 'login refused before teams are imported');
    ok((await org('teams/import', { text: 'Team name\nAlpha Bots\nBeta\nGamma\nDelta\nEps\nalpha  bots\n=bad(' })).j.added === 5, 'import adds 5 teams');
    const imp = (await org('teams/import', { text: 'Beta\nZeta' })).j;
    ok(imp.added === 1 && imp.skipped.length === 1, 'duplicates skipped on re-import');
    ok((await post('/api/org/teams/import', { text: 'x' }, { 'x-organiser-key': 'nope' })).s === 401, 'wrong organiser key refused');
    const pins = {}; (await orgGet('teams.csv')).t.split('\n').slice(1).forEach(l => { const m = l.match(/^\d+,"(.*?)","(\d{4})"/); if (m) pins[m[1]] = m[2]; });
    ok(Object.keys(pins).length === 6, 'teams.csv lists every team with a PIN');
    ok((await post('/api/login', { name: 'Alpha Bots', pin: '0000' })).s === 401, 'wrong PIN refused');
    ok((await post('/api/login', { name: 'Nobody', pin: '1234' })).s === 401, 'team not on the list refused');
    const tok = {}; for (const n of ['Alpha Bots', 'Beta', 'Gamma', 'Delta', 'Eps', 'Zeta']) tok[n] = (await post('/api/login', { name: n.toLowerCase(), pin: pins[n] })).j.token;
    ok(Object.values(tok).every(Boolean), 'login works with name (any case) and PIN');
    ok((await snap(tok['Alpha Bots'])).me.balance === 100, 'balance before the quiz is the base JC only');

    /* ---- quiz setup ---- */
    ok((await post('/api/quiz/start', { token: tok.Beta })).s === 400, 'quiz refuses to start before the organiser opens it');
    const badQ = await org('quiz/load', { questions: [{ id: 'x', type: 'mcq', text: 'q', options: ['a'], answer: 5, marks: 1 }] });
    ok(badQ.s === 400 && badQ.j.details && badQ.j.details.length >= 1, 'bad questions are rejected with a list of problems');
    ok((await orgGet('quiz')).t.includes('H-bridge'), 'organiser sees the loaded questions and answers');
    ok((await org('quiz/status', { status: 'open' })).s === 200, 'organiser opens the quiz');

    /* ---- quiz taking: one paper, one overall clock ---- */
    const deltaStart = Date.now();
    ok((await post('/api/quiz/start', { token: tok.Delta })).s === 200, 'Delta starts the quiz and then leaves it running');
    const first = (await snap(tok.Delta)).me.quiz;
    ok(first.state === 'running' && first.total === 4 && first.totalSec === 8 && first.endsAt > Date.now() && first.q === undefined, 'the live stream carries only the status and the overall clock, not the questions');
    const paperD = await getPaper(tok.Delta), dm1 = paperD.questions.find(q => q.id === 'm1');
    ok(paperD.questions.length === 4 && paperD.questions.every(q => q.scheme && q.type) && !JSON.stringify(paperD).includes('"answer"') && !JSON.stringify(paperD).includes('keywords') && !JSON.stringify(paperD).includes('seconds'), 'the paper shows every question and its marking, with no right answers and no per-question timer');
    ok((await post('/api/quiz/answer', { token: tok.Delta, qid: 'zzz', resp: 0 })).s === 400, 'saving an answer to an unknown question is refused');
    ok((await post('/api/quiz/answer', { token: tok.Delta, qid: 'm1', resp: 99 })).s === 400, 'an impossible option is refused');
    ok((await post('/api/quiz/answer', { token: tok.Delta, qid: 'm1', resp: idxOf(dm1, 'H-bridge driver') })).s === 200, 'Delta saves one right answer and leaves the rest');
    const again = await getPaper(tok.Delta);
    ok(again.saved.m1 === idxOf(dm1, 'H-bridge driver') && again.endsAt === paperD.endsAt, 'reloading the page returns the saved answer and the same end time');
    ok((await getPaper('nope')).s === 401, 'the paper needs a valid team');

    ok((await takeQuiz(tok['Alpha Bots'], [partial, perfect])).s === 200, 'Alpha saves a wrong set, changes every answer, then submits');
    ok((await takeQuiz(tok.Beta, partial)).s === 200, 'Beta gives partial answers');
    ok((await takeQuiz(tok.Gamma, skipAll)).s === 200, 'Gamma skips everything');
    const sa = await snap(tok['Alpha Bots']);
    const ta = await teamOf('Alpha Bots'), tb = await teamOf('Beta'), tg = await teamOf('Gamma');
    ok(ta.points === 12 && ta.quizJc === 120 && sa.me.balance === 220, 'last saved answers count: 12 points = 120 JC on top of base 100 JC');
    ok(tb.points === 4.5, 'partial marks: -1 wrong, 2 part, 1.5 close, 2 keywords = 4.5 (got ' + tb.points + ')');
    ok((await snap(tok.Beta)).me.balance === 145, 'Beta balance is 100 + 45');
    ok(tg.points === 0 && (await snap(tok.Gamma)).me.balance === 100, 'skipping scores 0, balance stays at base');
    const meStr = JSON.stringify(sa.me);
    ok(sa.me.quiz.state === 'done' && sa.me.quiz.answered === 4 && !/points|quizJc|quizPoints|jcPerPoint|baseJc|"jc"/.test(meStr), 'teams never receive their quiz points or quiz JC');
    ok((await org('quiz/reveal', { on: true })).s === 404, 'there is no way to reveal scores to teams');
    ok((await post('/api/quiz/answer', { token: tok['Alpha Bots'], qid: 'm1', resp: 0 })).s === 409, 'cannot change answers after submitting');
    ok((await post('/api/quiz/submit', { token: tok['Alpha Bots'] })).s === 200, 'submitting twice is harmless');

    /* ---- organiser marking ---- */
    const rev = JSON.parse((await orgGet('quiz/team?name=Beta')).t);
    ok(rev.rows.length === 4 && rev.points === 4.5, 'review lists every question with the answer given');
    ok((await org('quiz/mark', { name: 'Beta', qid: 'm1', marks: 99 })).s === 400, 'override outside the question marks refused');
    ok((await org('quiz/mark', { name: 'Beta', qid: 'm1', marks: 0 })).s === 200 && (await teamOf('Beta')).points === 5.5, 'manual override replaces the automatic marks');
    ok((await org('quiz/mark', { name: 'Beta', qid: 'm1', marks: null })).s === 200 && (await teamOf('Beta')).points === 4.5, 'override can go back to automatic');

    /* ---- settings: base JC, multiplier, quiz time ---- */
    ok((await org('settings', { jcPerPoint: 20 })).s === 200 && (await snap(tok['Alpha Bots'])).me.balance === 340, 'multiplier change recalculates balances (100 + 12 x 20)');
    ok((await org('settings', { baseJc: -5 })).s === 400, 'invalid setting refused');
    ok((await org('settings', { quizSec: 600 })).s === 400, 'the quiz time cannot change while the quiz is open');
    await org('settings', { jcPerPoint: 10, baseJc: 100 });

    /* ---- Delta runs out of time, then the quiz is closed on Eps ---- */
    await sleep(Math.max(0, 11900 - (Date.now() - deltaStart)));
    ok((await post('/api/quiz/answer', { token: tok.Delta, qid: 'm2', resp: [0] })).s === 409, 'a save after the time is up is refused');
    const dv = (await snap(tok.Delta)).me.quiz;
    ok(dv.state === 'done' && dv.answered === 1, 'when the overall time ends the paper is submitted with the answers saved so far');
    ok((await teamOf('Delta')).points === 2, 'the answer saved before time ran out is marked (2 points)');
    ok((await post('/api/quiz/start', { token: tok.Eps })).s === 200, 'Eps starts late and is still answering');
    await post('/api/quiz/answer', { token: tok.Eps, qid: 'm1', resp: idxOf((await getPaper(tok.Eps)).questions.find(q => q.id === 'm1'), 'H-bridge driver') });
    ok((await org('quiz/status', { status: 'closed' })).s === 200, 'organiser closes the quiz');
    ok((await snap(tok.Eps)).me.quiz.state === 'done' && (await teamOf('Eps')).points === 2, 'closing the quiz submits teams still answering, keeping their saved answers');
    ok((await post('/api/quiz/start', { token: tok.Zeta })).s === 400, 'a new team cannot start a closed quiz');

    /* ---- stages, auction list, halls ---- */
    ok((await org('stage', { stage: 'auction' })).s === 400, 'cannot enter the auction stage without an auction list');
    const unk = await org('qualify', { text: 'Alpha Bots\nGhost team' });
    ok(unk.s === 400 && unk.j.details[0].includes('Ghost team'), 'auction list with an unknown team is refused, nothing changes');
    ok((await org('qualify', { text: 'Alpha Bots, 1\nBeta, 1\nGamma\nDelta' })).j.needHall === 2, 'auction list set: two teams still need a hall');
    ok((await org('stage', { stage: 'auction' })).s === 400, 'cannot enter the auction stage while a team has no hall');
    ok((await org('hall', { name: 'Gamma', hall: 1 })).s === 400, 'a full hall refuses another team');
    const au = await org('halls/auto');
    ok(au.s === 200 && au.j.seated === 2, 'unassigned teams are seated automatically');
    ok((await snap(tok.Gamma)).me.hall === 2 && (await snap(tok['Alpha Bots'])).me.hall === 1, 'halls assigned as entered and automatically');
    ok((await org('stage', { stage: 'waiting' })).s === 200 && (await snap(tok.Eps)).state.stage === 'waiting', 'waiting stage reaches the teams');
    ok((await org('stage', { stage: 'auction' })).s === 200, 'auction stage opens');

    /* ---- auction ---- */
    const sE = await snap(tok.Eps);
    ok(sE.me.qualified === false && (await post('/api/bid', { token: tok.Eps, idx: lot, amt: 50 })).s === 400, 'a team not on the list cannot bid');
    ok((await post('/api/bid', { token: tok['Alpha Bots'], idx: lot, amt: start })).j.error === 'Bidding has closed.', 'bid before the auction starts refused');
    ok((await org('start')).s === 200, 'organiser starts the auction');
    ok((await org('settings', { baseJc: 5 })).s === 400, 'settings are locked once the auction starts');
    ok((await org('quiz/mark', { name: 'Beta', qid: 'm1', marks: 1 })).s === 400, 'quiz marks are locked once the auction starts');
    ok((await org('stage', { stage: 'quiz' })).s === 400, 'cannot go back to the quiz stage');
    ok((await post('/api/bid', { token: tok.Gamma, idx: lot, amt: 101 })).s === 400, 'bid above balance (base 100 + 0 quiz JC) refused');
    ok((await post('/api/bid', { token: tok['Alpha Bots'], idx: lot, amt: start - 1 })).s === 400, 'below opening bid refused');
    ok((await post('/api/bid', { token: tok['Alpha Bots'], idx: lot, amt: start })).s === 200, 'opening bid accepted');
    await sleep(300);
    ok((await post('/api/bid', { token: tok['Alpha Bots'], idx: lot, amt: start + 1 })).s === 400, 'raise below increment refused');
    ok((await post('/api/bid', { token: tok['Alpha Bots'], idx: lot, amt: 999999 })).s === 400, 'bid above the 220 JC balance refused');
    let s = await snap(tok['Alpha Bots']);
    ok(s.me.committed === start && s.me.free === 220 - start, 'winning bid holds JC from the quiz-boosted balance');
    ok((await snap(tok.Gamma)).bids.length === 0, 'other halls do not see hall 1 bids');
    await sleep(300);
    ok((await post('/api/bid', { token: tok.Beta, idx: lot, amt: start + 5 })).s === 200, 'Beta outbids on the same lot');
    await sleep(300);
    ok((await post('/api/bid', { token: tok.Beta, idx: lot2, amt: cfg.items[lot2][4] })).s === 200, 'Beta bids on a second lot');
    ok((await org('pause')).s === 200 && (await post('/api/bid', { token: tok['Alpha Bots'], idx: lot, amt: start + 20 })).j.error.includes('paused'), 'bids refused while paused');
    ok((await org('resume')).s === 200, 'resume');
    ok((await org('notice', { text: 'Hello halls' })).s === 200 && (await snap(tok.Beta)).state.notice.text === 'Hello halls', 'announcement reaches teams');
    await org('close');
    s = await snap(tok['Alpha Bots']);
    const key = `1_${lot}`;
    ok(s.results[key].winners[0].team === 'Beta' && s.results[key].winners[0].amt === start + 5, 'highest bid wins the lot and pays its own bid');
    ok(s.me.spent === 0 && s.me.balance === 220, 'loser pays nothing');
    const sb2 = await snap(tok.Beta);
    ok(sb2.me.spent === start + 5 + cfg.items[lot2][4] && sb2.me.balance === 145 - sb2.me.spent, 'winner pays own bids from base + quiz JC');

    /* ---- shop, adjustments, handover, exports ---- */
    const shopIdx = cfg.shop[0], price = cfg.items[shopIdx][4];
    await sleep(300);
    ok((await post('/api/buy', { token: tok['Alpha Bots'], item: shopIdx })).s === 200 && (await snap(tok['Alpha Bots'])).me.spent === price, 'shop purchase charged');
    ok((await post('/api/buy', { token: tok['Alpha Bots'], item: lot })).s === 400, 'auction lot cannot be bought in the shop');
    ok((await org('adjust', { name: 'Alpha Bots', delta: -50, note: 'late' })).s === 200 && (await snap(tok['Alpha Bots'])).me.balance === 220 - price - 50, 'balance adjustment');
    ok((await org('kick', { name: 'Beta' })).s === 400, 'cannot remove a team that owns parts');
    /* essentials: priced, bought one by one, stock per hall */
    const [e1, e2] = essIdx; await sleep(300);
    ok((await post('/api/buy', { token: tok['Alpha Bots'], item: e1 })).s === 200, 'Alpha buys an essential at its price');
    await sleep(300);
    ok((await post('/api/buy', { token: tok['Alpha Bots'], item: e1 })).s === 200 && (await snap(tok['Alpha Bots'])).me.balance === 220 - price - 50 - 60, 'essentials are paid for, each one separately (2 x 30 JC)');
    await sleep(300);
    ok((await post('/api/buy', { token: tok.Beta, item: e1 })).j.error.startsWith('Sold out'), 'hall stock of an essential runs out');
    ok((await post('/api/buy', { token: tok.Gamma, item: e1 })).s === 200, 'another hall has its own stock');
    await sleep(300);
    ok((await post('/api/buy', { token: tok.Beta, item: e2 })).s === 200, 'a team buys only the essentials it wants');
    ok((await post('/api/buy', { token: tok.Eps, item: e2 })).j.error.includes('not on the auction list'), 'a team not on the auction list cannot buy essentials');
    ok((await org('handover', { name: 'Beta', done: true })).s === 200, 'handover ticked');
    const exp = (await orgGet('export.csv')).t;
    ok(exp.includes('ESP32 board x1 (shop, 30 JC)') && exp.includes('Beta') && !exp.includes('Eps') && !exp.includes('essential_pack'), 'final CSV lists the essentials each team bought, and only auction teams');
    ok(exp.split('\n')[0].includes('quiz_points') && /"Beta".*?,4\.5,45,/.test(exp), 'final CSV carries quiz points and quiz JC');
    ok((await orgGet('quiz.csv')).t.split('\n')[0].includes('m1,m2,n1,t1'), 'quiz marks CSV has one column per question');
    await sleep(1600);
    ok((await snap(tok.Gamma)).state.slot === 1, 'next session opens by itself');

    /* ---- reset keeps questions and settings ---- */
    ok((await org('reset', {})).s === 400 && (await org('reset', { confirm: 'RESET' })).s === 200, 'reset needs the word RESET');
    ok((await (await fetch(B + '/healthz')).json()).teams === 0, 'reset clears teams');
    ok(JSON.parse((await orgGet('quiz')).t).questions.length === 4, 'reset keeps the loaded questions');
    ok((await fetch(B + '/assets/app.css')).status === 200 && (await fetch(B + '/assets/..%2fserver.js')).status === 404, 'static files served safely');
  } catch (e) { bad++; console.log('  ERROR:', e); }
  srv.kill();
  console.log(`${pass} checks passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
})();
