'use strict';
(() => {
  let CFG, SNAP = null, off = 0, key = sessionStorage.getItem('jido_org_key') || '', hall = 1, tab = 'live', ctl = null, abort = null;
  const shownPins = new Set(); let adjFor = null, probFor = null;
  const V = { gate: $('#v-gate'), con: $('#v-con') };
  const H = () => ({ 'X-Organiser-Key': key });
  const setHTML = (el, html) => { if (el.__h !== html) { el.innerHTML = html; el.__h = html; } };
  const item = i => CFG.items[i], st = () => SNAP.state;
  const nowS = () => (st().paused ? st().pausedAt : Date.now() + off);
  const probTitle = id => (CFG.problems.find(p => p.id === id) || {}).title || '';
  const hallsUsed = () => Math.max(CFG.halls, ...SNAP.teams.map(t => t.hall));
  const teamsIn = h => SNAP.teams.filter(t => t.hall === h);
  const owned = name => { let n = 0; for (const r of Object.values(SNAP.results)) for (const w of r.winners) if (w.team === name) n++; for (const b of SNAP.buys) if (b.team === name) n++; return n; };
  const padOf = name => (SNAP.teams.find(t => t.name === name) || {}).paddle || '';

  /* ---------- sign in and stream ---------- */
  async function start() {
    CFG = await api('/api/config');
    if (key) { try { await api('/api/org/ping', null, H()); return enter(); } catch (e) { /* fall to gate */ } }
    V.gate.hidden = false; V.con.hidden = true;
  }
  $('#f-key').addEventListener('submit', async e => {
    e.preventDefault(); key = $('#k-in').value; $('#k-err').textContent = '';
    try { await api('/api/org/ping', null, H()); sessionStorage.setItem('jido_org_key', key); enter(); }
    catch (x) { $('#k-err').textContent = x.message; }
  });
  function enter() { V.gate.hidden = true; V.con.hidden = false; stream(); }
  $('#o-lock').addEventListener('click', () => { sessionStorage.removeItem('jido_org_key'); key = ''; if (abort) abort.abort(); SNAP = null; V.con.hidden = true; V.gate.hidden = false; $('#k-in').value = ''; });
  async function stream() {
    if (abort) abort.abort();
    abort = new AbortController(); const mine = abort;
    for (;;) {
      try {
        const r = await fetch('/api/org/events', { headers: H(), signal: mine.signal });
        if (r.status === 401 || r.status === 429) { $('#o-lock').click(); toast('Organiser key was refused.', 'bad'); return; }
        const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '';
        $('#o-conn').hidden = true;
        for (;;) {
          const { value, done } = await rd.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i; while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const line = chunk.split('\n').find(l => l.startsWith('data: '));
            if (line) { SNAP = JSON.parse(line.slice(6)); off = SNAP.now - Date.now(); render(); }
          }
        }
      } catch (e) { if (mine.signal.aborted) return; }
      $('#o-conn').hidden = false;
      await new Promise(r => setTimeout(r, 2000));
      if (mine.signal.aborted) return;
    }
  }
  async function act(name, body, okMsg) {
    try { await api('/api/org/' + name, body || {}, H()); if (okMsg) toast(okMsg, 'good', 2200); return true; }
    catch (x) { toast(x.message, 'bad', 4500); return false; }
  }
  async function download(path, file) {
    try {
      const r = await fetch(path, { headers: H() }); if (!r.ok) throw new Error('Download failed.');
      const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = file; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (x) { toast(x.message, 'bad'); }
  }

  /* ---------- control bar ---------- */
  function renderCtl() {
    const s = st(); let b = '';
    const btn = (a, label, c) => `<button class="btn ${c || ''}" data-act="${a}">${label}</button>`;
    if (s.slot < 0) b = btn('start', 'Start auction', 'primary');
    else {
      if (s.paused) b += btn('resume', 'Resume', 'good'); else if (s.open) b += btn('pause', 'Pause');
      if (s.open) b += btn('extend', 'Add 30 seconds') + btn('close', 'Close session now', 'signal');
      else if (!s.done) b += btn('next', `Open session ${s.slot + 2} now`, 'primary');
      if (s.done) b += '<span class="chip good">Auction complete</span>';
    }
    setHTML($('#c-acts'), b);
    $('#c-auto').checked = s.auto !== false; $('#c-reg').checked = s.regOpen !== false;
    $('#c-text').placeholder = s.notice ? 'Showing: ' + s.notice.text : 'Announcement shown to every team';
  }
  $('#c-acts').addEventListener('click', async e => {
    const a = e.target.closest('[data-act]'); if (!a) return; const n = a.dataset.act;
    if (n === 'start' && !confirm(`Start the auction now? ${SNAP.teams.length} teams are registered.`)) return;
    if (n === 'close' && !confirm('Close this session now and settle the lots?')) return;
    if (n === 'extend') await act('extend', { sec: 30 }, '30 seconds added');
    else await act(n, {});
  });
  $('#c-auto').addEventListener('change', e => act('auto', { on: e.target.checked }));
  $('#c-reg').addEventListener('change', e => act('register', { open: e.target.checked }));
  $('#c-say').addEventListener('submit', async e => { e.preventDefault(); if (await act('notice', { text: $('#c-text').value }, 'Announcement sent')) $('#c-text').value = ''; });
  $('#c-clr').addEventListener('click', () => act('notice', { text: '' }, 'Announcement cleared'));
  function renderClock() {
    const s = st(), c = $('#c-clk'); let t = '--:--', l = 'Not started', hot = false;
    if (s.slot >= 0) {
      if (s.open) { const r = s.endsAt - nowS(); t = clock(r); hot = r <= 10000 && !s.paused; l = `Session ${s.slot + 1} of ${s.total}${s.paused ? ', paused' : ', bidding'}${s.ext ? `, extended ${s.ext}` : ''}`; }
      else if (s.done) { t = '00:00'; l = 'Auction complete'; }
      else { l = `Session ${s.slot + 1} closed${s.paused ? ', paused' : ''}`; if (s.auto && !s.paused) t = clock(s.closedAt + CFG.gapSec * 1000 - nowS()); }
    }
    $('#c-time').textContent = t; $('#c-label').textContent = l; c.classList.toggle('hot', hot);
  }
  setInterval(() => { if (SNAP && !V.con.hidden) renderClock(); }, 250);

  /* ---------- tabs ---------- */
  $$('.tabs button').forEach(b => b.addEventListener('click', () => {
    tab = b.dataset.tab; $$('.tabs button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
    ['live', 'teams', 'results', 'log', 'setup'].forEach(t => { $('#tab-' + t).hidden = t !== tab; });
    $('#halls').hidden = !(tab === 'live' || tab === 'results'); if (SNAP) render();
  }));
  $('#halls').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { hall = +b.dataset.h; render(); } });
  $('#t-q').addEventListener('input', () => { if (SNAP) renderTeams(); });
  $('#l-nobids').addEventListener('change', () => { if (SNAP) renderLog(); });

  function render() {
    renderCtl(); renderClock();
    const s = st(), n = hallsUsed();
    $('#o-meta').textContent = `${SNAP.teams.length} teams, ${SNAP.bids.length} live bids`;
    if (hall > n) hall = 1;
    setHTML($('#halls'), Array.from({ length: n }, (_, i) => i + 1).map(h => `<button data-h="${h}" aria-pressed="${h === hall}">Hall ${h} (${teamsIn(h).length}/${CFG.cap})</button>`).join(''));
    $('#halls').hidden = !(tab === 'live' || tab === 'results');
    if (tab === 'live') renderLive(); else if (tab === 'teams') renderTeams(); else if (tab === 'results') renderResults(); else if (tab === 'log') renderLog(); else renderSetup();
  }

  /* ---------- live ---------- */
  function renderLive() {
    const s = st();
    const ts = teamsIn(hall), withProb = ts.filter(t => t.problem).length;
    const sesIdx = s.slot < 0 ? 0 : s.slot, ids = CFG.slots[sesIdx];
    const hb = SNAP.bids.filter(b => b.hall === hall && ids.includes(b.idx));
    const kp = `<div class="kpis"><div class="kpi"><small>Teams in hall ${hall}</small><b>${ts.length}/${CFG.cap}</b></div><div class="kpi"><small>Problem locked</small><b>${withProb}/${ts.length}</b></div><div class="kpi"><small>Bids this session</small><b>${hb.length}</b></div><div class="kpi"><small>Teams bidding</small><b>${new Set(hb.map(b => b.team)).size}</b></div><div class="kpi"><small>Session</small><b>${s.slot < 0 ? 'Not started' : (s.slot + 1) + ' of ' + s.total}</b></div></div>`;
    const rows = ids.map(i => {
      const it = item(i), L = hb.filter(b => b.idx === i).sort((a, b) => b.amt - a.amt || a.t - b.t);
      const res = SNAP.results[`${hall}_${i}`], settled = res && s.slot >= 0 && (!s.open || sesIdx < s.slot);
      const lead = (settled ? res.winners : L.slice(0, it[3])).map(w => `${esc(w.team)} ${fmt(w.amt)}`);
      const cut = L.length >= it[3] ? fmt(L[it[3] - 1].amt + 1) : fmt(it[4]);
      return `<tr><td class="nowrap">Lot ${i + 1}</td><td>${esc(it[1])}<div class="hint">${esc(it[0])}</div></td><td>${it[3]}</td><td>${L.length}</td><td class="num">${L.length ? fmt(L[0].amt) : '-'}</td><td class="num">${settled ? '-' : cut}</td><td>${lead.slice(0, 4).join(', ')}${lead.length > 4 ? ` and ${lead.length - 4} more` : ''}${settled ? '<div class="hint">settled</div>' : ''}</td></tr>`;
    }).join('');
    setHTML($('#tab-live'), `${kp}<div class="tbl"><h3>${s.slot < 0 ? 'First session, not open yet' : 'Session ' + (sesIdx + 1) + ': ' + esc(sessionTitle(CFG, sesIdx))}</h3><div class="scroll"><table><thead><tr><th>Lot</th><th>Item</th><th>For sale</th><th>Bids</th><th>High</th><th>Entry price</th><th>${s.open ? 'Winning now' : 'Winners'}</th></tr></thead><tbody>${rows}</tbody></table></div></div>`);
  }

  /* ---------- teams ---------- */
  function renderTeams() {
    const q = $('#t-q').value.trim().toLowerCase();
    const ts = SNAP.teams.slice().sort((a, b) => a.hall - b.hall || a.seat - b.seat).filter(t => !q || t.name.toLowerCase().includes(q) || t.paddle.toLowerCase().includes(q));
    const rows = ts.map(t => `<tr><td class="nowrap"><b class="num">${esc(t.paddle)}</b></td><td>${esc(t.name)}</td><td>${t.problem ? esc(probTitle(t.problem)) : '<span class="mute">not locked</span>'}</td><td class="num">${owned(t.name)}</td><td class="num">${fmt(t.spent)}</td><td class="num">${fmt(t.balance)}${t.adj ? `<div class="hint">${t.adj > 0 ? '+' : ''}${fmt(t.adj)} adjusted</div>` : ''}</td><td>${shownPins.has(t.name) ? `<b class="num">${esc(t.pin)}</b>` : `<button class="btn sm quiet" data-pin="${esc(t.name)}">Show</button>`}</td><td class="nowrap"><button class="btn sm quiet" data-adj="${esc(t.name)}">Balance</button> <button class="btn sm quiet" data-prob="${esc(t.name)}">Problem</button> <button class="btn sm quiet" data-kick="${esc(t.name)}">Remove</button></td></tr>`).join('');
    setHTML($('#t-tbl'), `<div class="tbl"><div class="scroll"><table><thead><tr><th>Paddle</th><th>Team</th><th>Problem</th><th>Items</th><th>Spent</th><th>Balance</th><th>PIN</th><th>Actions</th></tr></thead><tbody>${rows || '<tr><td colspan="8" class="mute">No teams yet.</td></tr>'}</tbody></table></div></div>`);
  }
  $('#t-tbl').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.pin) { shownPins.add(b.dataset.pin); renderTeams(); }
    else if (b.dataset.adj) { adjFor = b.dataset.adj; $('#a-title').textContent = 'Adjust balance: ' + adjFor; $('#a-amt').value = ''; $('#a-note').value = ''; $('#dlg-adj').showModal(); }
    else if (b.dataset.prob) {
      probFor = b.dataset.prob; $('#p-title').textContent = 'Problem statement: ' + probFor;
      const cur = (SNAP.teams.find(t => t.name === probFor) || {}).problem || '';
      $('#p-sel').innerHTML = '<option value="">Unlocked (team chooses again)</option>' + CFG.problems.map(p => `<option value="${esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${esc(p.title)}</option>`).join('');
      $('#dlg-prob').showModal();
    }
    else if (b.dataset.kick && confirm(`Remove team "${b.dataset.kick}"? Their live bids are cancelled and their seat is freed.`)) await act('kick', { name: b.dataset.kick }, 'Team removed');
  });
  $('#a-x').addEventListener('click', () => $('#dlg-adj').close());
  $('#f-adj').addEventListener('submit', async e => { if (e.submitter && e.submitter.id === 'a-ok') { if (await act('adjust', { name: adjFor, delta: Number($('#a-amt').value), note: $('#a-note').value }, 'Balance updated')) { /* closes with form */ } } });
  $('#p-x').addEventListener('click', () => $('#dlg-prob').close());
  $('#f-prob').addEventListener('submit', async () => { await act('problem', { name: probFor, id: $('#p-sel').value || null }, 'Problem statement saved'); });

  /* ---------- results ---------- */
  function renderResults() {
    const ts = teamsIn(hall).slice().sort((a, b) => b.spent - a.spent || a.seat - b.seat);
    const stand = ts.map(t => `<tr><td class="nowrap"><b class="num">${esc(t.paddle)}</b></td><td>${esc(t.name)}</td><td>${t.problem ? esc(probTitle(t.problem)) : ''}</td><td class="num">${owned(t.name)}</td><td class="num">${fmt(t.spent)}</td><td class="num">${fmt(t.balance)}</td></tr>`).join('');
    const s = st(); let sess = '';
    for (let k = 0; k <= s.slot; k++) {
      if (k === s.slot && s.open) continue;
      const rows = CFG.slots[k].map(i => { const r = SNAP.results[`${hall}_${i}`], it = item(i); return `<tr><td class="nowrap">Lot ${i + 1}</td><td>${esc(it[1])}</td><td>${r ? r.winners.length : 0}/${it[3]}</td><td>${r && r.winners.length ? r.winners.map(w => `${esc(padOf(w.team))} ${esc(w.team)} ${fmt(w.amt)}`).join(', ') : '<span class="mute">no sale</span>'}</td></tr>`; }).join('');
      sess += `<div class="tbl"><h3>Session ${k + 1}: ${esc(sessionTitle(CFG, k))}</h3><div class="scroll"><table><thead><tr><th>Lot</th><th>Item</th><th>Sold</th><th>Winners and prices (JC)</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
    }
    setHTML($('#tab-results'), `<div class="toolbar"><button class="btn sm" data-dl="export.csv">Download results (CSV)</button><button class="btn sm" data-dl="bids.csv">Download bid log (CSV)</button></div><div class="tbl"><h3>Hall ${hall} standings, by spend</h3><div class="scroll"><table><thead><tr><th>Paddle</th><th>Team</th><th>Problem</th><th>Items</th><th>Spent</th><th>Balance</th></tr></thead><tbody>${stand || '<tr><td colspan="6" class="mute">No teams.</td></tr>'}</tbody></table></div></div>${sess || '<div class="empty">Results appear here as sessions close.</div>'}`);
  }
  $('#tab-results').addEventListener('click', e => { const b = e.target.closest('[data-dl]'); if (b) download('/api/org/' + b.dataset.dl, b.dataset.dl === 'export.csv' ? 'jido-results.csv' : 'jido-bid-log.csv'); });

  /* ---------- activity ---------- */
  function renderLog() {
    const hide = $('#l-nobids').checked;
    const line = e => {
      const w = `${esc(e.paddle || '')} ${esc(e.team || '')}`.trim();
      switch (e.type) {
        case 'join': return `${w} registered in hall ${e.hall}`;
        case 'problem': return `${w} locked problem: ${esc(e.text)}`;
        case 'bid': return `${w} bid ${fmt(e.amt)} on lot ${e.idx + 1}, ${esc(item(e.idx)[1])}`;
        case 'sold': return `${w} won lot ${e.idx + 1}, ${esc(item(e.idx)[1])}, at ${fmt(e.amt)}`;
        case 'buy': return `${w} bought ${esc(item(e.idx)[1])} for ${fmt(e.amt)}`;
        case 'open': return `<b>Session ${e.slot + 1} opened</b>`;
        case 'close': return `<b>Session ${e.slot + 1} closed</b>`;
        default: return esc(e.text || e.type);
      }
    };
    const items = SNAP.log.slice().reverse().filter(e => !hide || !['bid', 'sold', 'buy'].includes(e.type));
    setHTML($('#l-list'), items.map(e => `<li><time>${hhmmss(e.t)}</time>${line(e)}</li>`).join('') || '<li class="mute">Nothing yet.</li>');
  }

  /* ---------- setup ---------- */
  function renderSetup() {
    const kv = [['Event', CFG.event], ['Halls', `${CFG.halls} halls, ${CFG.cap} teams each`], ['Starting budget', `${fmt(CFG.budget)} JC`], ['Sessions', `${CFG.slots.length}, up to ${CFG.perSlot} lots each`], ['Session length', `${CFG.roundSec} s, gap ${CFG.gapSec} s`], ['Last-seconds rule', `a bid in the last ${CFG.snipeSec} s resets the clock to ${CFG.snipeSec} s, up to ${CFG.maxExt} times`], ['Minimum raise', `${CFG.inc} JC`], ['Shop items', CFG.shop.length], ['Problem statements', CFG.problems.length ? CFG.problems.map(p => p.title).join(', ') : 'none (step skipped)']];
    setHTML($('#tab-setup'), `<div class="tbl" style="padding:14px 16px"><dl class="kv">${kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl><p class="hint" style="margin-top:12px">Change these with environment variables (see the README), then restart the server. Edit items.json and problems.json for the catalogue and problem statements.</p></div>
      <div class="danger"><h3 style="margin-bottom:6px">Reset auction</h3><p style="margin-bottom:10px">Deletes every team, bid, result and purchase. Do this after your rehearsal, before the real event. It cannot be undone.</p><form id="f-reset" class="toolbar"><input class="in" id="r-in" placeholder="Type RESET to confirm" aria-label="Type RESET to confirm" autocomplete="off"><button class="btn signal" id="r-go" disabled>Reset auction</button></form></div>`);
  }
  $('#tab-setup').addEventListener('input', e => { if (e.target.id === 'r-in') $('#r-go').disabled = e.target.value !== 'RESET'; });
  $('#tab-setup').addEventListener('submit', async e => {
    e.preventDefault(); if (e.target.id !== 'f-reset') return;
    if (await act('reset', { confirm: $('#r-in').value }, 'Auction reset')) { shownPins.clear(); hall = 1; }
  });

  start().catch(() => { document.body.innerHTML = '<p style="padding:24px">Cannot reach the auction server.</p>'; });
})();
