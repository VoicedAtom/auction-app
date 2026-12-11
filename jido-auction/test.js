'use strict';
/* End-to-end check of the auction rules. Run: npm test  (starts its own server on a spare port) */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const PORT = 3900 + Math.floor(Math.random() * 90);
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jido-'));
const ITEMS_FILE = path.join(DIR, 'items.json');
fs.writeFileSync(ITEMS_FILE, JSON.stringify([...'ABCDEFG'].map(c => ['Test parts', 'Lot ' + c, 1, 1, 10]).concat([['Wiring & Basics', 'Jumper wires', 1, 2, 4]])));
const KEY = 'test-key';
const B = `http://localhost:${PORT}`;
let pass = 0, bad = 0;
const ok = (c, m) => { if (c) pass++; else { bad++; console.log('  FAIL:', m); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (p, b, h) => { const r = await fetch(B + p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}), body: JSON.stringify(b || {}) }); return { s: r.status, j: await r.json().catch(() => ({})) }; };
const org = (p, b) => post('/api/org/' + p, b, { 'x-organiser-key': KEY });
async function snap(token) {
  const r = await fetch(`${B}/api/events?token=${token}`); const rd = r.body.getReader(); let buf = '';
  while (!buf.includes('\n\n', buf.indexOf('data:'))) { const { value } = await rd.read(); buf += Buffer.from(value).toString(); }
  rd.cancel(); return JSON.parse(buf.slice(buf.indexOf('data:') + 5).split('\n')[0]);
}
(async () => {
  const srv = spawn('node', ['server.js'], { env: Object.assign({}, process.env, { PORT, DATA_DIR: DIR, ORGANISER_KEY: KEY, ITEMS_FILE, ROUND_SEC: 4, GAP_SEC: 1, HALLS: 2, HALL_CAPACITY: 2, SNIPE_SEC: 2, MAX_EXTENSIONS: 1 }), stdio: 'ignore' });
  try {
    for (let i = 0; i < 30; i++) { try { await fetch(B + '/healthz'); break; } catch (e) { await sleep(100); } }
    const cfg = await (await fetch(B + '/api/config')).json();
    ok(cfg.slots.length === 2 && cfg.problems.length > 0, 'config has sessions and problems');
    const lot = cfg.slots[0][0], lot2 = cfg.slots[0][1], start = cfg.items[lot][4];

    const a = (await post('/api/join', { name: 'Alpha Bots' })).j, b = (await post('/api/join', { name: 'Beta' })).j, c = (await post('/api/join', { name: 'Gamma' })).j;
    ok(a.token && a.hall === 1 && a.pin, 'team A joins hall 1 with a PIN');
    ok(b.hall === 1 && c.hall === 2, 'hall fills then overflows to hall 2');
    ok((await post('/api/join', { name: 'alpha  bots' })).j.taken, 'duplicate name is refused');
    ok((await post('/api/join', { name: 'Alpha Bots', pin: a.pin })).j.token === a.token, 'PIN recovers the team');
    ok((await post('/api/join', { name: 'Alpha Bots', pin: '0000' })).s === 401, 'wrong PIN refused');
    ok((await post('/api/join', { name: 'Delta' })).j.hall === 2 && (await post('/api/join', { name: 'Eps' })).j.allFull, 'all halls full is reported');

    ok((await post('/api/bid', { token: a.token, idx: lot, amt: start })).s === 400, 'bid before start refused (problem first)');
    ok((await post('/api/problem', { token: a.token, id: 'p1' })).s === 200, 'problem chosen');
    ok((await post('/api/problem', { token: a.token, id: 'p2' })).s === 400, 'problem is locked');
    await post('/api/problem', { token: b.token, id: 'p2' });
    ok((await post('/api/bid', { token: a.token, idx: lot, amt: start })).j.error === 'Bidding has closed.', 'bid before start refused');
    ok((await org('start')).s === 200, 'organiser starts');
    ok((await post('/api/org/start', {}, { 'x-organiser-key': 'nope' })).s === 401, 'wrong organiser key refused');

    ok((await post('/api/bid', { token: a.token, idx: lot, amt: start - 1 })).s === 400, 'below opening bid refused');
    ok((await post('/api/bid', { token: a.token, idx: lot, amt: start })).s === 200, 'opening bid accepted');
    await sleep(300);
    ok((await post('/api/bid', { token: a.token, idx: lot, amt: start + 1 })).s === 400, 'raise below increment refused');
    ok((await post('/api/bid', { token: a.token, idx: lot, amt: 999999 })).s === 400, 'bid above balance refused');
    ok((await post('/api/bid', { token: a.token, idx: cfg.slots[1][0], amt: 50 })).s === 400, 'lot from another session refused');
    let s = await snap(a.token);
    ok(s.me.committed === start && s.me.free === cfg.budget - start, 'free balance reflects winning bid');
    ok(s.bids.length === 1 && s.tape.length === 1, 'bid and tape visible to the hall');
    const sc = await snap(c.token);
    ok(sc.bids.length === 0, 'other halls do not see hall 1 bids');

    await sleep(300);
    ok((await post('/api/bid', { token: b.token, idx: lot, amt: start + 5 })).s === 200, 'B bids on same lot');
    await sleep(300);
    ok((await post('/api/bid', { token: b.token, idx: lot2, amt: cfg.items[lot2][4] })).s === 200, 'B bids on second lot');

    ok((await org('pause')).s === 200, 'pause');
    const p1 = (await snap(a.token)).state.pausedAt;
    ok((await post('/api/bid', { token: a.token, idx: lot, amt: start + 20 })).j.error.includes('paused'), 'bids refused while paused');
    await sleep(1200);
    const left0 = (await snap(a.token)).state; ok(left0.paused && left0.pausedAt === p1, 'clock frozen while paused');
    ok((await org('resume')).s === 200, 'resume');
    ok((await org('notice', { text: 'Hello halls' })).s === 200 && (await snap(a.token)).state.notice.text === 'Hello halls', 'announcement reaches teams');
    ok((await org('extend', { sec: 10 })).s === 200, 'organiser adds time');

    await org('close');
    s = await snap(a.token);
    const key = `1_${lot}`;
    ok(s.results[key] && s.results[key].winners[0].team === 'Beta' && s.results[key].winners[0].amt === start + 5, 'highest bid wins the lot (pay your bid)');
    ok(s.me.spent === 0 && s.me.balance === cfg.budget, 'loser pays nothing');
    const sb = await snap(b.token);
    ok(sb.me.spent === start + 5 + cfg.items[lot2][4], 'winner is charged own bids');

    const shopIdx = cfg.shop[0], shopPrice = cfg.items[shopIdx][4];
    await sleep(300);
    ok((await post('/api/buy', { token: a.token, item: shopIdx })).s === 200, 'shop purchase');
    ok((await snap(a.token)).me.spent === shopPrice, 'shop price charged');
    ok((await post('/api/buy', { token: a.token, item: lot })).s === 400, 'auction lot cannot be bought in shop');

    ok((await org('adjust', { name: 'Alpha Bots', delta: -100, note: 'late' })).s === 200 && (await snap(a.token)).me.balance === cfg.budget - shopPrice - 100, 'balance adjustment');
    ok((await org('kick', { name: 'Alpha Bots' })).s === 400, 'cannot remove a team that owns parts');
    ok((await org('kick', { name: 'Gamma' })).s === 200, 'remove an empty team');

    await sleep(1600); // auto opens session 2 after the gap
    s = await snap(a.token);
    ok(s.state.slot === 1 && s.state.open, 'next session opens by itself');
    const csv = await (await fetch(B + '/api/org/export.csv', { headers: { 'x-organiser-key': KEY } })).text();
    ok(csv.includes('Beta') && csv.split('\n').length >= 3, 'results csv');
    ok((await org('reset', {})).s === 400 && (await org('reset', { confirm: 'RESET' })).s === 200, 'reset needs the word RESET');
    ok((await (await fetch(B + '/healthz')).json()).teams === 0, 'reset clears teams');
    ok((await fetch(B + '/assets/app.css')).status === 200 && (await fetch(B + '/assets/..%2fserver.js')).status === 404, 'static files served safely');
  } catch (e) { bad++; console.log('  ERROR:', e); }
  srv.kill();
  console.log(`${pass} checks passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
})();
