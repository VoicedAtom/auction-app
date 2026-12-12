'use strict';
(() => {
  let CFG, SNAP = null, off = 0, key = sessionStorage.getItem('jido_org_key') || '', hall = 1, tab = 'teams', ctl = null, abort = null;
  const shownPins = new Set(); let adjFor = null, revFor = null, slips = false, QZ = null, setSig = '';
  const V = { gate: $('#v-gate'), con: $('#v-con') };
  const H = () => ({ 'X-Organiser-Key': key });
  const setHTML = (el, html) => { if (el.__h !== html) { el.innerHTML = html; el.__h = html; } };
  const item = i => CFG.items[i], st = () => SNAP.state;
  const nowS = () => (st().paused ? st().pausedAt : Date.now() + off);
  const post = (name, body) => api('/api/org/' + name, body || {}, H());
  const pts = n => (Math.round(n * 100) / 100).toLocaleString('en-IN');
  const hallList = () => { const h = [...new Set(SNAP.teams.filter(t => t.hall).map(t => t.hall))].sort((a, b) => a - b); return h.length ? h : [1]; };
  const errHTML = x => `<p class="err">${esc(x.message)}</p>` + (x.details ? `<ul class="errlist">${x.details.map(d => `<li>${esc(d)}</li>`).join('')}</ul>` : '');
  const teamsIn = h => SNAP.teams.filter(t => t.qualified && t.hall === h);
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
  const STAGES = [['quiz', '1. Quiz'], ['waiting', '2. Design round'], ['auction', '3. Auction']];
  const FILES = { 'export.csv': 'jido-final-results.csv', 'bids.csv': 'jido-bid-log.csv', 'teams.csv': 'jido-teams-and-pins.csv', 'quiz.csv': 'jido-quiz-marks.csv' };
  function renderCtl() {
    const s = st(); let b = '';
    const btn = (a, label, c, dis) => `<button class="btn ${c || ''}" data-act="${a}" ${dis ? 'disabled title="Switch to the Auction stage first"' : ''}>${label}</button>`;
    if (s.slot < 0) b = btn('start', 'Start auction', 'primary', s.stage !== 'auction');
    else {
      if (s.paused) b += btn('resume', 'Resume', 'good'); else if (s.open) b += btn('pause', 'Pause');
      if (s.open) b += btn('extend', 'Add 30 seconds') + btn('close', 'Close session now', 'signal');
      else if (!s.done) b += btn('next', `Open session ${s.slot + 2} now`, 'primary');
      if (s.done) b += '<span class="chip good">Auction complete</span>';
    }
    setHTML($('#c-acts'), b);
    setHTML($('#c-stage'), STAGES.map(([k, l]) => `<button data-stage="${k}" aria-pressed="${s.stage === k}" ${s.slot >= 0 && k === 'quiz' ? 'disabled' : ''}>${l}</button>`).join(''));
    $('#c-auto').checked = s.auto !== false;
    $('#c-text').placeholder = s.notice ? 'Showing: ' + s.notice.text : 'Announcement shown to every team';
  }
  $('#c-stage').addEventListener('click', e => { const b = e.target.closest('[data-stage]'); if (b && !b.disabled) act('stage', { stage: b.dataset.stage }, 'Stage changed'); });
  $('#c-acts').addEventListener('click', async e => {
    const a = e.target.closest('[data-act]'); if (!a || a.disabled) return; const n = a.dataset.act;
    if (n === 'start' && !confirm(`Start the auction now? ${SNAP.teams.filter(t => t.qualified).length} teams are on the auction list. Base JC and the quiz multiplier lock from this moment.`)) return;
    if (n === 'close' && !confirm('Close this session now and settle the lots?')) return;
    if (n === 'extend') await act('extend', { sec: 30 }, '30 seconds added');
    else await act(n, {});
  });
  $('#c-auto').addEventListener('change', e => act('auto', { on: e.target.checked }));
  $('#c-say').addEventListener('submit', async e => { e.preventDefault(); if (await act('notice', { text: $('#c-text').value }, 'Announcement sent')) $('#c-text').value = ''; });
  $('#c-clr').addEventListener('click', () => act('notice', { text: '' }, 'Announcement cleared'));
  function renderClock() {
    const s = st(), c = $('#c-clk'); let t = '--:--', l = 'Not started', hot = false;
    if (s.slot >= 0) {
      if (s.open) { const r = s.endsAt - nowS(); t = clock(r); hot = r <= 10000 && !s.paused; l = `Session ${s.slot + 1} of ${s.total}${s.paused ? ', paused' : ', bidding'}${s.ext ? `, extended ${s.ext}` : ''}`; }
      else if (s.done) { t = '00:00'; l = 'Auction complete'; }
      else { l = `Session ${s.slot + 1} closed${s.paused ? ', paused' : ''}`; if (s.auto && !s.paused) t = clock(s.closedAt + CFG.gapSec * 1000 - nowS()); }
    } else if (s.stage === 'quiz') l = `Quiz stage: ${{ idle: 'not open yet', open: 'open', closed: 'closed' }[SNAP.quiz.status]}`;
    else if (s.stage === 'waiting') l = 'Design round (teams are waiting)';
    else l = 'Auction stage: ready to start';
    $('#c-time').textContent = t; $('#c-label').textContent = l; c.classList.toggle('hot', hot);
  }
  setInterval(() => { if (SNAP && !V.con.hidden) renderClock(); }, 250);

  /* ---------- tabs ---------- */
  const TABS = ['teams', 'quiz', 'live', 'results', 'handover', 'log', 'setup'];
  $$('.tabs button').forEach(b => b.addEventListener('click', () => {
    tab = b.dataset.tab; $$('.tabs button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
    TABS.forEach(t => { $('#tab-' + t).hidden = t !== tab; });
    if (tab === 'quiz') loadQuiz();
    if (SNAP) render();
  }));
  $('#halls').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { hall = +b.dataset.h; render(); } });
  $('#t-q').addEventListener('input', () => { if (SNAP) renderTeams(); });
  $('#l-nobids').addEventListener('change', () => { if (SNAP) renderLog(); });
  document.addEventListener('click', e => { const b = e.target.closest('[data-dl]'); if (b) download('/api/org/' + b.dataset.dl, FILES[b.dataset.dl]); });

  function render() {
    renderCtl(); renderClock();
    const hs = hallList();
    $('#o-meta').textContent = `${SNAP.teams.length} teams, ${SNAP.teams.filter(t => t.qualified).length} in the auction`;
    if (!hs.includes(hall)) hall = hs[0];
    setHTML($('#halls'), hs.map(h => `<button data-h="${h}" aria-pressed="${h === hall}">Hall ${h} (${teamsIn(h).length}/${CFG.cap})</button>`).join(''));
    $('#halls').hidden = !(tab === 'live' || tab === 'results');
    ({ teams: renderTeams, quiz: renderQuizTab, live: renderLive, results: renderResults, handover: renderHandover, log: renderLog, setup: renderSetup })[tab]();
  }

  /* ---------- teams ---------- */
  const readFile = (input, target) => input.addEventListener('change', async () => { const f = input.files[0]; if (f) target.value = await f.text(); });
  readFile($('#imp-file'), $('#imp-text')); readFile($('#qual-file'), $('#qual-text')); readFile($('#qz-file'), $('#qz-json'));
  $('#imp-go').addEventListener('click', async () => {
    const m = $('#imp-msg');
    try {
      const r = await post('teams/import', { text: $('#imp-text').value });
      m.innerHTML = `<p class="okline">Added ${r.added} team${r.added === 1 ? '' : 's'}.</p>` + (r.skipped.length ? `<ul class="errlist">${r.skipped.slice(0, 15).map(x => `<li>Line ${x.line}: ${esc(x.name)} (${esc(x.reason)})</li>`).join('')}${r.skipped.length > 15 ? `<li>and ${r.skipped.length - 15} more</li>` : ''}</ul>` : '');
      if (r.added) $('#imp-text').value = '';
    } catch (x) { m.innerHTML = errHTML(x); }
  });
  $('#qual-go').addEventListener('click', async () => {
    const m = $('#qual-msg'), n = $('#qual-text').value.split(/\r?\n/).filter(l => l.trim()).length;
    if (!n) { m.innerHTML = '<p class="err">Paste at least one team.</p>'; return; }
    if (!confirm(`Replace the auction list with these ${n} lines?`)) return;
    try {
      const r = await post('qualify', { text: $('#qual-text').value });
      m.innerHTML = `<p class="okline">${r.qualified} team${r.qualified === 1 ? '' : 's'} on the auction list.${r.needHall ? ` ${r.needHall} still need a hall: press "Seat unassigned teams in halls".` : ' All have halls.'}</p>`;
    } catch (x) { m.innerHTML = errHTML(x); }
  });
  $('#t-auto').addEventListener('click', async () => {
    try { const r = await post('halls/auto'); toast(`Seated ${r.seated} team${r.seated === 1 ? '' : 's'} across ${r.halls} hall${r.halls === 1 ? '' : 's'}`, 'good'); } catch (x) { toast(x.message, 'bad', 5000); }
  });
  $('#t-slips').addEventListener('click', () => { slips = !slips; $('#t-slips').textContent = slips ? 'Back to team table' : 'Print PIN slips'; renderTeams(); });

  const qchip = t => t.qstate === 'done' ? '<span class="chip good">done</span>' : t.qstate === 'running' ? '<span class="chip brass">in progress</span>' : '<span class="chip">not started</span>';
  function renderTeams() {
    const ae = document.activeElement; if (ae && ae.tagName === 'SELECT' && ae.closest('#t-tbl')) return;
    const q = $('#t-q').value.trim().toLowerCase(), locked = st().slot >= 0;
    const ts = SNAP.teams.slice().sort((a, b) => a.no - b.no).filter(t => !q || t.name.toLowerCase().includes(q) || t.paddle.toLowerCase().includes(q));
    if (slips) {
      setHTML($('#t-tbl'), `<div class="toolbar noprint"><button class="btn sm primary" onclick="window.print()">Print</button><span class="hint">Cut the slips and hand one to each team.</span></div><div class="slips">${ts.map(t => `<div class="hcard"><h4>${esc(t.name)}</h4><p class="small">Team no. ${t.no}</p><p>PIN <b class="num" style="font-size:30px;letter-spacing:.2em">${esc(t.pin)}</b></p><p class="small">Log in at ${esc(location.origin)}/</p></div>`).join('') || '<p class="mute">No teams.</p>'}</div>`);
      return;
    }
    const rows = ts.map(t => `<tr><td class="nowrap"><b class="num">${esc(t.paddle)}</b></td><td>${esc(t.name)}</td>
      <td>${shownPins.has(t.name) ? `<b class="num">${esc(t.pin)}</b>` : `<button class="btn sm quiet" data-pin="${esc(t.name)}">Show</button>`}</td>
      <td>${qchip(t)}${t.qtotal ? `<div class="hint">${t.qdone}/${t.qtotal} answered</div>` : ''}</td>
      <td class="num">${pts(t.points)}</td><td class="num">${fmt(t.quizJc)}</td>
      <td class="nowrap"><label class="chk"><input type="checkbox" data-q="${esc(t.name)}" ${t.qualified ? 'checked' : ''} ${locked ? 'disabled' : ''}> In auction</label>
        <select class="in" data-hall="${esc(t.name)}" aria-label="Hall for ${esc(t.name)}" style="width:auto;min-height:32px;padding:3px 26px 3px 8px" ${!t.qualified || locked ? 'disabled' : ''}><option value="">no hall</option>${Array.from({ length: CFG.halls }, (_, i) => i + 1).map(h => `<option value="${h}" ${t.hall === h ? 'selected' : ''}>Hall ${h}</option>`).join('')}</select></td>
      <td class="num">${fmt(t.balance)}${t.adj ? `<div class="hint">${t.adj > 0 ? '+' : ''}${fmt(t.adj)} adjusted</div>` : ''}</td>
      <td class="nowrap"><button class="btn sm quiet" data-rev="${esc(t.name)}">Quiz</button> <button class="btn sm quiet" data-adj="${esc(t.name)}">Balance</button> <button class="btn sm quiet" data-kick="${esc(t.name)}">Remove</button></td></tr>`).join('');
    setHTML($('#t-tbl'), `<div class="tbl"><div class="scroll"><table><thead><tr><th>Paddle</th><th>Team</th><th>PIN</th><th>Quiz</th><th>Points</th><th>Quiz JC</th><th>Auction list and hall</th><th>Balance</th><th>Actions</th></tr></thead><tbody>${rows || '<tr><td colspan="9" class="mute">No teams yet. Add them above.</td></tr>'}</tbody></table></div></div>`);
  }
  $('#t-tbl').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.pin) { shownPins.add(b.dataset.pin); renderTeams(); }
    else if (b.dataset.rev) openReview(b.dataset.rev);
    else if (b.dataset.adj) { adjFor = b.dataset.adj; $('#a-title').textContent = 'Adjust balance: ' + adjFor; $('#a-amt').value = ''; $('#a-note').value = ''; $('#dlg-adj').showModal(); }
    else if (b.dataset.kick && confirm(`Remove team "${b.dataset.kick}"? Their quiz answers and live bids are deleted.`)) await act('kick', { name: b.dataset.kick }, 'Team removed');
  });
  $('#t-tbl').addEventListener('change', e => {
    const t = e.target;
    if (t.dataset.q) act('qualify/one', { name: t.dataset.q, on: t.checked });
    else if (t.dataset.hall) act('hall', { name: t.dataset.hall, hall: t.value ? Number(t.value) : null });
  });
  $('#a-x').addEventListener('click', () => $('#dlg-adj').close());
  $('#f-adj').addEventListener('submit', async e => { if (e.submitter && e.submitter.id === 'a-ok') await act('adjust', { name: adjFor, delta: Number($('#a-amt').value), note: $('#a-note').value }, 'Balance updated'); });

  /* ---------- quiz ---------- */
  const rightText = q => q.type === 'mcq' ? q.options[q.answer] : q.type === 'multi' ? q.answer.map(i => q.options[i]).join(', ') :
    q.type === 'numeric' ? String(q.answer) + (q.tolerance ? ` (within ${q.tolerance})` : '') : ((q.answer || []).join(' / ') || '(key points only)');
  const respText = x => x.resp == null ? (x.answered ? '(skipped or no answer)' : '(not reached)') : x.type === 'mcq' ? x.options[x.resp] : x.type === 'multi' ? x.resp.map(i => x.options[i]).join(', ') : String(x.resp);
  async function loadQuiz() { try { QZ = await api('/api/org/quiz', null, H()); if (SNAP && tab === 'quiz') renderQuizTab(); } catch (e) { /* retry on the next tick */ } }
  setInterval(() => { if (SNAP && tab === 'quiz' && !V.con.hidden) loadQuiz(); }, 5000);
  function renderQuizTab() {
    const Q = SNAP.quiz, s = st(), locked = s.slot >= 0, nT = SNAP.teams.length;
    let btns = '';
    if (!locked) btns = Q.status === 'open' ? '<button class="btn signal" data-qz="closed">Close quiz now</button>'
      : `<button class="btn primary" data-qz="open" ${!Q.count || s.stage !== 'quiz' ? 'disabled' : ''}>${Q.status === 'closed' ? 'Reopen quiz' : 'Open quiz to teams'}</button>`;
    setHTML($('#qz-ctl'), `<h3>Quiz: ${{ idle: 'not open yet', open: 'open', closed: 'closed' }[Q.status]}</h3>
      <p class="mute">${Q.count} question${Q.count === 1 ? '' : 's'} loaded. ${Q.started} of ${nT} teams started, ${Q.done} finished.</p>
      ${s.stage !== 'quiz' && !locked ? '<p class="hint">Switch to the Quiz stage in the top bar to open the quiz.</p>' : ''}
      ${locked ? '<p class="hint">The auction has started, so the quiz is locked.</p>' : ''}
      <div class="toolbar">${btns}</div>
      <p class="hint">Whole quiz time: <b>${Math.round(Q.totalSec / 6) / 10} minutes</b> per team, counted from the moment that team presses Start. Teams never see their scores.</p>
      <div class="toolbar" style="margin-top:10px"><button class="btn sm" data-dl="quiz.csv">Download quiz marks (CSV)</button><button class="btn sm quiet" data-qz="clear" ${Q.started || Q.status === 'open' || !Q.count ? 'disabled' : ''}>Remove all questions</button></div>`);
    if (QZ) {
      const stat = id => QZ.stats.find(x => x.id === id) || { n: 0, full: 0, skip: 0, avg: 0 };
      const rows = QZ.questions.map((q, i) => { const k = stat(q.id); return `<tr><td>${i + 1}</td><td class="nowrap">${esc(q.id)}</td><td>${q.type}</td><td class="num">${pts(q.marks)}${q.negative ? `<div class="hint">-${q.negative} wrong</div>` : ''}</td><td>${esc(q.text)}<div class="hint">Right answer: ${esc(rightText(q))}</div></td><td class="num">${k.n}</td><td class="num">${k.full}</td><td class="num">${k.skip}</td><td class="num">${k.avg}</td></tr>`; }).join('');
      setHTML($('#qz-qs'), `<div class="tbl"><h3>Questions and how teams did</h3><div class="scroll"><table><thead><tr><th>#</th><th>Id</th><th>Type</th><th>Marks</th><th>Question</th><th>Answered</th><th>Full marks</th><th>Skipped</th><th>Avg marks</th></tr></thead><tbody>${rows || '<tr><td colspan="9" class="mute">No questions loaded.</td></tr>'}</tbody></table></div></div>`);
    }
    const ts = SNAP.teams.slice().sort((a, b) => b.points - a.points || a.no - b.no);
    setHTML($('#qz-teams'), `<div class="tbl"><h3>Team scores</h3><div class="scroll"><table><thead><tr><th>#</th><th>Team</th><th>Status</th><th>Answered</th><th>Points</th><th>Quiz JC</th><th></th></tr></thead><tbody>${ts.map((t, i) => `<tr><td>${i + 1}</td><td>${esc(t.name)}</td><td>${qchip(t)}</td><td class="num">${t.qtotal ? t.qdone + '/' + t.qtotal : '-'}</td><td class="num">${pts(t.points)}</td><td class="num">${fmt(t.quizJc)}</td><td><button class="btn sm quiet" data-rev="${esc(t.name)}">Review</button></td></tr>`).join('') || '<tr><td colspan="7" class="mute">No teams.</td></tr>'}</tbody></table></div></div>`);
  }
  $('#tab-quiz').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.qz === 'open' || b.dataset.qz === 'closed') {
      if (b.dataset.qz === 'closed' && !confirm('Close the quiz now? Teams still answering are cut off.')) return;
      await act('quiz/status', { status: b.dataset.qz }, b.dataset.qz === 'open' ? 'Quiz is open' : 'Quiz closed');
    } else if (b.dataset.qz === 'clear') { if (confirm('Remove all loaded questions?') && await act('quiz/clear', {}, 'Questions removed')) loadQuiz(); }
    else if (b.dataset.rev) openReview(b.dataset.rev);
  });
  $('#qz-sample').addEventListener('click', () => {
    $('#qz-json').value = JSON.stringify([
      { id: 'q1', type: 'mcq', text: 'Which part drives a DC motor in both directions?', options: ['Zener diode', 'H-bridge driver', 'LDR'], answer: 1, marks: 2, negative: 0.5 },
      { id: 'q2', type: 'multi', text: 'Select every distance sensor.', options: ['HC-SR04', 'VL53L0X', 'LDR', 'IR obstacle'], answer: [0, 1, 3], marks: 4 },
      { id: 'q3', type: 'numeric', text: 'Current in amperes: 12 V across 6 ohms?', answer: 2, tolerance: 0.01, marks: 3, partial: [{ within: 0.5, fraction: 0.5 }] },
      { id: 'q4', type: 'text', text: 'What does PWM stand for?', answer: ['pulse width modulation'], keywords: [{ words: ['pulse'], marks: 1 }, { words: ['width'], marks: 1 }, { words: ['modulation'], marks: 1 }], marks: 3 },
    ], null, 2);
  });
  $('#qz-load').addEventListener('click', async () => {
    const m = $('#qz-msg'); let data;
    try { data = JSON.parse($('#qz-json').value); } catch (x) { m.innerHTML = '<p class="err">That is not valid JSON. Check commas, quotes and brackets.</p>'; return; }
    if (data && !Array.isArray(data) && Array.isArray(data.questions)) data = data.questions;
    try { const r = await post('quiz/load', { questions: data }); m.innerHTML = `<p class="okline">Loaded ${r.count} questions, ${pts(r.marks)} marks in total.</p>`; loadQuiz(); }
    catch (x) { m.innerHTML = errHTML(x); }
  });
  async function openReview(name) {
    revFor = name;
    try { renderReview(await api('/api/org/quiz/team?name=' + encodeURIComponent(name), null, H())); if (!$('#dlg-rev').open) $('#dlg-rev').showModal(); }
    catch (x) { toast(x.message, 'bad'); }
  }
  function renderReview(r) {
    $('#rev-title').textContent = `${r.team} (${r.paddle}): ${pts(r.points)} points = ${fmt(r.jc)} JC`;
    $('#rev-body').innerHTML = r.rows.length ? r.rows.map((x, i) => `<div class="revrow"><div><b>${i + 1}.</b> ${esc(x.text)} <span class="chip">${pts(x.max)} marks</span></div>
      <p class="small" style="margin-top:6px">Answer given: <b>${esc(respText(x))}</b><br>Right answer: ${esc(rightText(x))}</p>
      <p class="small" style="margin-top:6px">Automatic marks: <b>${x.auto == null ? '-' : pts(x.auto)}</b> (${esc(x.note)}). ${x.answered ? `Override: <input class="in" type="number" step="0.25" data-m="${esc(x.id)}" value="${x.manual === undefined ? '' : x.manual}" placeholder="auto" aria-label="Override marks"> <button class="btn sm" data-save="${esc(x.id)}">Save</button>` : ''}</p></div>`).join('')
      : '<p class="mute">This team has not started the quiz.</p>';
  }
  $('#rev-x').addEventListener('click', () => $('#dlg-rev').close());
  $('#rev-body').addEventListener('click', async e => {
    const b = e.target.closest('[data-save]'); if (!b) return;
    const inp = $(`[data-m="${CSS.escape(b.dataset.save)}"]`, $('#rev-body'));
    if (await act('quiz/mark', { name: revFor, qid: b.dataset.save, marks: inp.value === '' ? null : Number(inp.value) }, 'Marks saved')) openReview(revFor);
  });
  $('#rev-reset').addEventListener('click', async () => {
    if (!confirm(`Clear the quiz attempt of "${revFor}"? Their answers are deleted and they may start again while the quiz is open.`)) return;
    if (await act('quiz/reset-team', { name: revFor }, 'Attempt cleared')) $('#dlg-rev').close();
  });

  /* ---------- auction: live ---------- */
  function renderLive() {
    const s = st();
    const ts = teamsIn(hall);
    const sesIdx = s.slot < 0 ? 0 : s.slot, ids = CFG.slots[sesIdx];
    const hb = SNAP.bids.filter(b => b.hall === hall && ids.includes(b.idx));
    const kp = `<div class="kpis"><div class="kpi"><small>Teams in hall ${hall}</small><b>${ts.length}/${CFG.cap}</b></div><div class="kpi"><small>JC spent in hall</small><b>${fmt(ts.reduce((a, t) => a + t.spent, 0))}</b></div><div class="kpi"><small>Bids this session</small><b>${hb.length}</b></div><div class="kpi"><small>Teams bidding</small><b>${new Set(hb.map(b => b.team)).size}</b></div><div class="kpi"><small>Session</small><b>${s.slot < 0 ? 'Not started' : (s.slot + 1) + ' of ' + s.total}</b></div></div>`;
    const rows = ids.map(i => {
      const it = item(i), L = hb.filter(b => b.idx === i).sort((a, b) => b.amt - a.amt || a.t - b.t);
      const res = SNAP.results[`${hall}_${i}`], settled = res && s.slot >= 0 && (!s.open || sesIdx < s.slot);
      const lead = (settled ? res.winners : L.slice(0, it[3])).map(w => `${esc(w.team)} ${fmt(w.amt)}`);
      const cut = L.length >= it[3] ? fmt(L[it[3] - 1].amt + 1) : fmt(it[4]);
      return `<tr><td class="nowrap">Lot ${i + 1}</td><td>${esc(it[1])}<div class="hint">${esc(it[0])}</div></td><td>${it[3]}</td><td>${L.length}</td><td class="num">${L.length ? fmt(L[0].amt) : '-'}</td><td class="num">${settled ? '-' : cut}</td><td>${lead.slice(0, 4).join(', ')}${lead.length > 4 ? ` and ${lead.length - 4} more` : ''}${settled ? '<div class="hint">settled</div>' : ''}</td></tr>`;
    }).join('');
    setHTML($('#tab-live'), `${kp}<div class="tbl"><h3>${s.slot < 0 ? 'First session, not open yet' : 'Session ' + (sesIdx + 1) + ': ' + esc(sessionTitle(CFG, sesIdx))}</h3><div class="scroll"><table><thead><tr><th>Lot</th><th>Item</th><th>For sale</th><th>Bids</th><th>High</th><th>Entry price</th><th>${s.open ? 'Winning now' : 'Winners'}</th></tr></thead><tbody>${rows}</tbody></table></div></div>`);
  }

  /* ---------- results ---------- */
  function renderResults() {
    const ts = teamsIn(hall).slice().sort((a, b) => b.spent - a.spent || a.seat - b.seat);
    const stand = ts.map(t => `<tr><td class="nowrap"><b class="num">${esc(t.paddle)}</b></td><td>${esc(t.name)}</td><td class="num">${owned(t.name)}</td><td class="num">${fmt(t.spent)}</td><td class="num">${fmt(t.balance)}</td></tr>`).join('');
    const s = st(); let sess = '';
    for (let k = 0; k <= s.slot; k++) {
      if (k === s.slot && s.open) continue;
      const rows = CFG.slots[k].map(i => { const r = SNAP.results[`${hall}_${i}`], it = item(i); return `<tr><td class="nowrap">Lot ${i + 1}</td><td>${esc(it[1])}</td><td>${r ? r.winners.length : 0}/${it[3]}</td><td>${r && r.winners.length ? r.winners.map(w => `${esc(padOf(w.team))} ${esc(w.team)} ${fmt(w.amt)}`).join(', ') : '<span class="mute">no sale</span>'}</td></tr>`; }).join('');
      sess += `<div class="tbl"><h3>Session ${k + 1}: ${esc(sessionTitle(CFG, k))}</h3><div class="scroll"><table><thead><tr><th>Lot</th><th>Item</th><th>Sold</th><th>Winners and prices (JC)</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
    }
    setHTML($('#tab-results'), `<div class="toolbar"><button class="btn sm" data-dl="export.csv">Download final results (CSV)</button><button class="btn sm" data-dl="bids.csv">Download bid log (CSV)</button></div><div class="tbl"><h3>Hall ${hall} standings, by spend</h3><div class="scroll"><table><thead><tr><th>Paddle</th><th>Team</th><th>Items</th><th>Spent</th><th>Balance left</th></tr></thead><tbody>${stand || '<tr><td colspan="5" class="mute">No teams in this hall.</td></tr>'}</tbody></table></div></div>${sess || '<div class="empty">Results appear here as sessions close.</div>'}`);
  }

  /* ---------- handover ---------- */
  function kitOf(name) {
    const rows = [];
    for (const r of Object.values(SNAP.results)) { const w = r.winners.find(x => x.team === name); if (w) rows.push({ idx: r.idx, how: 'auction ' + fmt(w.amt) + ' JC' }); }
    for (const b of SNAP.buys) if (b.team === name) rows.push({ idx: b.item, how: 'shop ' + fmt(b.price) + ' JC' });
    return rows.sort((a, b) => a.idx - b.idx);
  }
  function renderHandover() {
    const ts = SNAP.teams.filter(t => t.qualified).sort((a, b) => (a.hall || 99) - (b.hall || 99) || a.seat - b.seat);
    const need = new Map(); const add = (n, q) => need.set(n, (need.get(n) || 0) + q);
    ts.forEach(t => kitOf(t.name).forEach(r => add(item(r.idx)[1], item(r.idx)[2])));
    const stock = [...need.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([n, q]) => `<tr><td>${esc(n)}</td><td class="num">${q}</td></tr>`).join('');
    const doneN = ts.filter(t => t.handed).length;
    let cur = 0, cards = '';
    ts.forEach(t => {
      if (t.hall !== cur) { cur = t.hall; cards += `<h2 class="sec">Hall ${cur || '?'}</h2>`; }
      const k = kitOf(t.name);
      cards += `<div class="hcard ${t.handed ? 'done' : ''}"><h4><b class="num">${esc(t.paddle)}</b> ${esc(t.name)} ${t.handed ? `<span class="chip good">handed over ${hhmmss(t.handed)}</span>` : ''}</h4>
        <ul>${k.map(r => `<li>${esc(item(r.idx)[1])}${item(r.idx)[2] > 1 ? ' x' + item(r.idx)[2] : ''} <span class="hint">${esc(r.how)}</span></li>`).join('')}</ul>
        <p class="small mute" style="margin-top:6px">JC left: ${fmt(t.balance)}</p>
        <label class="chk noprint" style="margin-top:8px"><input type="checkbox" data-ho="${esc(t.name)}" ${t.handed ? 'checked' : ''}> Components handed over</label></div>`;
    });
    setHTML($('#tab-handover'), `<div class="toolbar noprint"><button class="btn sm primary" onclick="window.print()">Print checklists</button><button class="btn sm" data-dl="export.csv">Download final results (CSV)</button><span class="chip ${doneN === ts.length && ts.length ? 'good' : 'brass'}">${doneN} of ${ts.length} handed over</span></div>
      <details class="noprint" style="margin-bottom:14px"><summary class="small" style="cursor:pointer;font-weight:600">Total pieces to bring out of the store</summary><div class="tbl" style="margin-top:8px"><div class="scroll"><table><thead><tr><th>Item</th><th>Pieces</th></tr></thead><tbody>${stock || '<tr><td colspan="2" class="mute">Nothing yet.</td></tr>'}</tbody></table></div></div></details>
      ${cards || '<div class="empty">No teams on the auction list yet.</div>'}`);
  }
  $('#tab-handover').addEventListener('change', e => { if (e.target.dataset.ho) act('handover', { name: e.target.dataset.ho, done: e.target.checked }); });

  /* ---------- activity ---------- */
  function renderLog() {
    const hide = $('#l-nobids').checked;
    const line = e => {
      const w = `${esc(e.paddle || '')} ${esc(e.team || '')}`.trim();
      switch (e.type) {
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
    const S = SNAP.settings, locked = st().slot >= 0;
    const kv = [['Event', CFG.event], ['Halls', `${CFG.halls} halls, ${CFG.cap} teams each`], ['Base JC', `${fmt(S.baseJc)} for every team`], ['Quiz to JC', `${S.jcPerPoint} JC per point`],
      ['Quiz', `${SNAP.quiz.count} questions, ${S.quizCount || 'all'} per team, ${Math.round(S.quizSec / 6) / 10} min for the whole quiz`], ['Essentials (shop)', CFG.items.filter(it => it[0] === 'Essentials').map(it => `${it[1]} ${it[4]} JC`).join(', ') || 'none'],
      ['Sessions', `${CFG.slots.length}, up to ${CFG.perSlot} lots each, ${CFG.roundSec}s, gap ${CFG.gapSec}s`], ['Last-seconds rule', `a bid in the last ${CFG.snipeSec} s resets the clock to ${CFG.snipeSec} s, up to ${CFG.maxExt} times`], ['Minimum raise', `${CFG.inc} JC`], ['Shop items', CFG.shop.length]];
    setHTML($('#st-info'), `<div class="tbl" style="padding:14px 16px;margin-bottom:16px"><dl class="kv">${kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl><p class="hint" style="margin-top:12px">Halls, timing and bidding rules come from environment variables (see the README). Edit items.json (auction lots) and essentials.json (priced essentials sold in the shop) for the catalogue, then restart.</p></div>`);
    const f = $('#f-set'), sig = JSON.stringify(S) + locked;
    if (sig !== setSig && !f.contains(document.activeElement)) {
      setSig = sig; $('#s-base').value = S.baseJc; $('#s-per').value = S.jcPerPoint; $('#s-count').value = S.quizCount; $('#s-sec').value = Math.round(S.quizSec / 6) / 10;
      $$('input,button', f).forEach(x => { x.disabled = locked; });
    }
    setHTML($('#st-danger'), `<div class="danger"><h3 style="margin-bottom:6px">Reset everything</h3><p style="margin-bottom:10px">Deletes every team, quiz answer, bid, result and purchase. The loaded questions and the settings are kept. Do this after your rehearsal. It cannot be undone.</p><form id="f-reset" class="toolbar"><input class="in" id="r-in" placeholder="Type RESET to confirm" aria-label="Type RESET to confirm" autocomplete="off"><button class="btn signal" id="r-go" disabled>Reset</button></form></div>`);
  }
  $('#f-set').addEventListener('submit', async e => {
    e.preventDefault();
    await act('settings', { baseJc: Number($('#s-base').value), jcPerPoint: Number($('#s-per').value), quizCount: Number($('#s-count').value), quizSec: Math.round(Number($('#s-sec').value) * 60) }, 'Settings saved');
    setSig = '';
  });
  $('#tab-setup').addEventListener('input', e => { if (e.target.id === 'r-in') $('#r-go').disabled = e.target.value !== 'RESET'; });
  $('#tab-setup').addEventListener('submit', async e => {
    if (e.target.id !== 'f-reset') return; e.preventDefault();
    if (await act('reset', { confirm: $('#r-in').value }, 'Everything reset')) { shownPins.clear(); hall = 1; slips = false; QZ = null; setSig = ''; }
  });

  start().catch(() => { document.body.innerHTML = '<p style="padding:24px">Cannot reach the server.</p>'; });
})();
