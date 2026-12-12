'use strict';
(() => {
  let CFG, SNAP = null, off = 0, es = null, token = store.get('jido_token');
  let tab = 'live', booted = false, curView = '', lotsKey = null, lastOpen = null, lastSec = null;
  let seenNotice = store.get('jido_notice') || '';
  const dirty = {}, prevWin = {}, seenWon = new Set(), touched = new Map(), busy = new Set();
  const V = { join: $('#v-join'), quiz: $('#v-quiz'), wait: $('#v-wait'), room: $('#v-room') };
  const show = v => { if (v === curView) return; curView = v; for (const k in V) V[k].hidden = k !== v; window.scrollTo(0, 0); if (v === 'room') keepAwake(); };
  const setHTML = (el, html) => { if (el.__h !== html) { el.innerHTML = html; el.__h = html; } };

  const item = i => CFG.items[i], me = () => SNAP.me, st = () => SNAP.state;
  const nowS = () => (st().paused ? st().pausedAt : Date.now() + off);
  const remaining = () => st().endsAt - nowS();
  const openNow = () => st().open && !st().paused && remaining() > 0;
  const ladder = idx => SNAP.bids.filter(b => b.idx === idx).sort((a, b) => b.amt - a.amt || a.t - b.t);
  const resOf = idx => SNAP.results[`${me().hall}_${idx}`];
  const padOf = name => (SNAP.teams.find(t => t.name === name) || {}).paddle || '';

  async function keepAwake() { try { if (navigator.wakeLock) await navigator.wakeLock.request('screen'); } catch (e) { /* optional */ } }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && curView === 'room') keepAwake(); });

  /* ---------- boot and connection ---------- */
  async function boot() {
    try { CFG = await api('/api/config'); } catch (e) { document.body.innerHTML = '<p style="padding:24px">Cannot reach the auction server. Check your connection and reload.</p>'; return; }
    document.title = CFG.event;
    $$('#v-join .evname').forEach(e => { e.textContent = CFG.event.replace(/^JIDO\s*/i, '') || 'Auction'; });
    if (token) connect(); else show('join');
  }
  function connect() {
    if (es) es.close();
    es = new EventSource('/api/events?token=' + encodeURIComponent(token));
    es.onmessage = ev => { SNAP = JSON.parse(ev.data); off = SNAP.now - Date.now(); $('#r-conn').hidden = true; onSnap(); };
    es.onerror = () => {
      $('#r-conn').hidden = false;
      if (es.readyState === 2) { /* server said no: token unknown */
        es = null; token = null; store.del('jido_token'); SNAP = null; curView = ''; show('join');
        $('#j-err').textContent = 'Your session ended. Log in again with your team name and PIN.';
      }
    };
  }

  /* ---------- login ---------- */
  $('#f-join').addEventListener('submit', async e => {
    e.preventDefault();
    const err = $('#j-err'), btn = $('#j-go'); err.textContent = ''; btn.disabled = true;
    try {
      const r = await api('/api/login', { name: $('#j-name').value, pin: $('#j-pin').value.trim() });
      token = r.token; store.set('jido_token', token); connect();
    } catch (x) { err.textContent = x.message; } finally { btn.disabled = false; }
  });
  function logout() { store.del('jido_token'); location.reload(); }
  $('#q-out').addEventListener('click', logout); $('#w-out').addEventListener('click', logout);

  /* ---------- which screen? the organiser's stage decides ---------- */
  function flow() {
    const m = me(), s = st();
    if (s.stage === 'quiz') show('quiz');
    else if (s.stage === 'auction' && m.qualified && m.hall) show('room');
    else show('wait');
  }
  function onSnap() {
    flow();
    const n = st().notice;
    if (curView !== 'room' && n && String(n.id) !== seenNotice) { seenNotice = String(n.id); store.set('jido_notice', seenNotice); toast(n.text, 'good', 9000); snd.tone(740, .12, .07); }
    if (curView === 'quiz') renderQuiz();
    else if (curView === 'wait') renderWait();
    else { renderRoom(); booted = true; }
  }

  /* ---------- quiz: one paper, one clock for the whole quiz ---------- */
  const pts = n => (Math.round(n * 100) / 100).toLocaleString('en-IN');
  let paper = null, paperLoading = false, cur = 0, local = {}, autoSubmitted = false, submitting = false;
  const saveTimers = {}, failed = new Set(); let saveChain = Promise.resolve();
  const minText = sec => { const m = Math.round(sec / 6) / 10; return `${m} minute${m === 1 ? '' : 's'}`; };
  const hasAns = q => { const r = local[q.id]; return r !== undefined && r !== null && r !== '' && !(Array.isArray(r) && !r.length); };

  function renderQuiz() {
    const m = me(), v = m.quiz, body = $('#q-body');
    $('#q-who').textContent = `${m.name} (${m.paddle})`;
    if (v.state === 'running') {
      if (!paper) { if (!paperLoading) loadPaper(); else if (!body.__h) setHTML(body, '<h1>Loading your questions</h1>'); }
      else tickQuiz();
      return;
    }
    paper = null; paperLoading = false; autoSubmitted = false; submitting = false; failed.clear();
    let h;
    if (v.state === 'new') {
      if (!v.count) h = '<h1>The quiz is being prepared</h1><p class="mute">Stay on this page. It will update by itself.</p>';
      else if (v.status === 'idle') h = `<h1>Waiting for the quiz to open</h1><p class="mute">${v.total} questions, ${minText(v.totalSec)} in total. Stay on this page. It will update by itself.</p>${rulesQuiz(v)}`;
      else if (v.status === 'closed') h = '<h1>The quiz has closed</h1><p class="mute">Your team did not take the quiz. Speak to an organiser.</p>';
      else h = `<h1>The quiz is open</h1>${rulesQuiz(v)}<button class="btn primary wide" id="q-start" style="margin-top:16px">Start the quiz</button><p class="err" id="q-err"></p>`;
    } else {
      h = `<h1>Quiz submitted</h1><p class="mute">You answered ${v.answered} of ${v.total} questions. Scores are not shown to teams. Please wait for the organisers.</p>`;
    }
    setHTML(body, h);
  }
  const rulesQuiz = v => `<ul class="rules"><li>${v.total} questions, listed in an order only your team gets.</li><li>One timer of <b>${minText(v.totalSec)}</b> for the whole quiz. It starts when you press Start and cannot be paused.</li><li>Answer in any order and change answers until you submit. Every answer is saved as you go.</li><li>Every question has its own marking, shown with the question.</li><li>Scores are not shown to teams. Your result is turned into JC for the auction by the organisers.</li></ul>`;

  async function loadPaper() {
    paperLoading = true;
    try {
      const p = await api('/api/quiz/paper?token=' + encodeURIComponent(token));
      paper = p; local = Object.assign({}, p.saved); cur = 0; autoSubmitted = false; submitting = false;
      const first = paper.questions.findIndex(q => !hasAns(q)); cur = first < 0 ? 0 : first;
      buildPaper();
    } catch (x) {
      if (x.status === 409) { paperLoading = false; return; }   /* the quiz just ended: the live stream will update the screen */
      setHTML($('#q-body'), `<h1>Could not load your questions</h1><p class="err">${esc(x.message)}</p><p class="mute">Trying again.</p>`);
      setTimeout(() => { paperLoading = false; if (SNAP && curView === 'quiz') renderQuiz(); }, 2000); return;
    }
    paperLoading = false;
  }
  function buildPaper() {
    const body = $('#q-body');
    body.__h = null;
    body.innerHTML = `<div class="qmeta"><span class="chip dark" id="q-prog"></span><span class="qtime num" id="q-time">--:--</span></div>
      <div class="qbar" id="q-bar"><i></i></div><div class="qnav" id="q-nav"></div><div id="q-card"></div>
      <div class="qrow" id="q-ctl"><button class="btn quiet" id="q-prev">Previous</button><button class="btn quiet" id="q-next">Next</button><button class="btn primary" id="q-finish" style="margin-left:auto">Finish and submit</button></div>
      <div class="qconfirm" id="q-confirm" hidden></div><p class="hint" id="q-save" style="margin-top:10px"></p><p class="err" id="q-err"></p>`;
    renderNav(); renderCard(); tickQuiz();
  }
  function renderNav() {
    const n = paper.questions.length, done = paper.questions.filter(hasAns).length;
    $('#q-nav').innerHTML = paper.questions.map((q, i) => `<button class="qn${i === cur ? ' cur' : ''}${hasAns(q) ? ' ans' : ''}" data-go="${i}" aria-label="Question ${i + 1}${hasAns(q) ? ', answered' : ''}">${i + 1}</button>`).join('');
    $('#q-prog').textContent = `Question ${cur + 1} of ${n}  |  answered ${done}`;
    $('#q-prev').disabled = cur === 0; $('#q-next').disabled = cur === n - 1;
  }
  function renderCard() {
    const q = paper.questions[cur], r = local[q.id]; let inp = '';
    if (q.type === 'mcq' || q.type === 'multi') {
      const t = q.type === 'mcq' ? 'radio' : 'checkbox';
      inp = '<div class="opts">' + q.options.map((o, i) => `<label class="opt"><input type="${t}" name="qo" value="${i}"${(q.type === 'mcq' ? r === i : Array.isArray(r) && r.includes(i)) ? ' checked' : ''}><span>${esc(o)}</span></label>`).join('') + '</div>';
      if (q.type === 'mcq') inp += '<button class="btn sm quiet" id="q-clear" style="margin-top:8px">Clear my answer</button>';
    } else if (q.type === 'numeric') inp = `<input class="in" id="q-ans" inputmode="decimal" autocomplete="off" placeholder="Type a number" value="${esc(r || '')}">`;
    else inp = `<input class="in" id="q-ans" maxlength="200" autocomplete="off" placeholder="Type your answer" value="${esc(r || '')}">`;
    $('#q-card').innerHTML = `<div class="qmeta"><span class="chip brass">${pts(q.marks)} mark${q.marks === 1 ? '' : 's'}</span></div><h2 class="qtext">${esc(q.text)}</h2>${q.type === 'multi' ? '<p class="hint" style="margin-bottom:8px">Select all that apply.</p>' : ''}${inp}<p class="hint qscheme">${esc(q.scheme)}</p>`;
  }
  function collect() {
    const q = paper.questions[cur], c = $('#q-card');
    if (q.type === 'mcq') { const x = $('input[name=qo]:checked', c); return x ? +x.value : null; }
    if (q.type === 'multi') { const x = $$('input[name=qo]:checked', c).map(i => +i.value); return x.length ? x : null; }
    const el = $('#q-ans'); return el && el.value.trim() ? el.value : null;
  }
  function pushSave(id) {
    delete saveTimers[id];
    const resp = local[id] === undefined ? null : local[id];
    $('#q-save') && ($('#q-save').textContent = 'Saving...');
    saveChain = saveChain.then(() => api('/api/quiz/answer', { token, qid: id, resp })).then(() => {
      failed.delete(id);
      const e = $('#q-save'); if (e) e.textContent = failed.size ? 'Some answers are not saved yet. Trying again.' : 'All answers saved.';
    }).catch(x => {
      if (x.status === 409) return;   /* time is up or the quiz closed: the live stream will update the screen */
      failed.add(id); const e = $('#q-save'); if (e) e.textContent = 'Could not save. Trying again. Check your connection.';
    });
    return saveChain;
  }
  function setAnswer(delay) {
    const q = paper.questions[cur]; local[q.id] = collect();
    if (local[q.id] === null) delete local[q.id];
    clearTimeout(saveTimers[q.id]); saveTimers[q.id] = setTimeout(() => pushSave(q.id), delay);
    renderNav();
  }
  function flush() {
    for (const id of Object.keys(saveTimers)) { clearTimeout(saveTimers[id]); pushSave(id); }
    return saveChain;
  }
  setInterval(() => { for (const id of [...failed]) pushSave(id); }, 3000);
  function go(i) {
    if (!paper || i < 0 || i >= paper.questions.length || i === cur) return;
    flush(); cur = i; renderNav(); renderCard();
  }
  async function submitQuiz() {
    if (submitting) return; submitting = true;
    $$('#q-body button').forEach(b => { b.disabled = true; });
    try { await flush(); await api('/api/quiz/submit', { token }); }
    catch (x) { submitting = false; const e = $('#q-err'); if (e) e.textContent = x.message; $$('#q-body button').forEach(b => { b.disabled = false; }); }
  }
  function tickQuiz() {
    if (!paper) return;
    const te = $('#q-time'); if (!te) return;
    const r = paper.endsAt - nowS();
    te.textContent = clock(r); te.classList.toggle('hot', r <= 60000);
    $('#q-bar i').style.width = Math.max(0, Math.min(100, r / (paper.totalSec * 1000) * 100)) + '%';
    if (r <= 0 && !autoSubmitted) { autoSubmitted = true; submitQuiz(); }
  }
  setInterval(() => { if (SNAP && curView === 'quiz') tickQuiz(); }, 250);

  const qbody = $('#q-body');
  qbody.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.id === 'q-start') {
      b.disabled = true;
      try { await api('/api/quiz/start', { token }); } catch (x) { const er = $('#q-err'); if (er) er.textContent = x.message; b.disabled = false; }
    } else if (!paper) return;
    else if (b.dataset.go !== undefined) go(+b.dataset.go);
    else if (b.id === 'q-prev') go(cur - 1);
    else if (b.id === 'q-next') go(cur + 1);
    else if (b.id === 'q-clear') { $$('input[name=qo]', $('#q-card')).forEach(i => { i.checked = false; }); setAnswer(0); }
    else if (b.id === 'q-finish') {
      const n = paper.questions.length, done = paper.questions.filter(hasAns).length, left = n - done;
      const c = $('#q-confirm'); c.hidden = false;
      c.innerHTML = `<p><b>Submit your quiz?</b> You answered ${done} of ${n} questions${left ? `, ${left} still empty` : ''}. After you submit, answers cannot be changed.</p><div class="qrow"><button class="btn primary" id="q-yes">Yes, submit</button><button class="btn quiet" id="q-no">Keep working</button></div>`;
    } else if (b.id === 'q-no') $('#q-confirm').hidden = true;
    else if (b.id === 'q-yes') submitQuiz();
  });
  qbody.addEventListener('change', e => { if (paper && e.target.name === 'qo') setAnswer(0); });
  qbody.addEventListener('input', e => { if (paper && e.target.id === 'q-ans') setAnswer(600); });
  qbody.addEventListener('focusout', e => { if (paper && e.target.id === 'q-ans') flush(); });

  /* ---------- waiting screen (design round, or not on the auction list) ---------- */
  function renderWait() {
    const m = me(), s = st(), v = m.quiz; let h;
    $('#w-who').textContent = `${m.name} (${m.paddle})`;
    if (s.stage === 'auction') h = '<h1>The auction is not for your team</h1><p class="mute">Your team is not on the auction list. Thank you for taking part. Please speak to an organiser about what happens next.</p>';
    else {
      h = '<h1>Please wait</h1><p class="mute">The quiz is over and the design round is on. The organisers will announce the teams going to the auction. This page will update by itself.</p>';
    }
    setHTML($('#w-body'), h);
  }

  function renderRoom() {
    const m = me(), s = st();
    $('#r-pad').textContent = m.paddle;
    $('#r-bal').textContent = fmt(m.balance); $('#r-held').textContent = fmt(m.committed); $('#r-free').textContent = fmt(m.free);
    const n = s.notice, nb = $('#r-notice');
    if (n && String(n.id) !== seenNotice) { $('#r-ntext').textContent = n.text; if (nb.hidden) snd.tone(740, .12, .07); nb.hidden = false; } else nb.hidden = true;
    renderBoard(); renderLive(); renderSide();
    if (tab === 'cat') renderCat(); if (tab === 'shop') renderShop(); if (tab === 'kit') renderKit();
    $('#kit-n').textContent = kitRows().length;
    for (const [k, r] of Object.entries(SNAP.results)) {
      const w = r.winners.find(x => x.team === m.name);
      if (w && !seenWon.has(k)) { seenWon.add(k); if (booted) { toast(`You won ${item(r.idx)[1]} for ${fmt(w.amt)} JC`, 'good', 5000); snd.win(); } }
    }
  }
  $('#r-nx').addEventListener('click', () => { seenNotice = String(st().notice.id); store.set('jido_notice', seenNotice); $('#r-notice').hidden = true; });

  /* ---------- clock board ---------- */
  function renderBoard() {
    const s = st(); let t = '--:--', cls = '', callCls = '', call = '', sesS = '', sesT = '', pct = 0;
    if (s.slot < 0) { cls = 'flat'; sesS = 'Not started'; sesT = CFG.event; call = 'Waiting for the organiser<small>Read the conditions of sale below</small>'; }
    else {
      sesS = `Session ${s.slot + 1} of ${s.total}`; sesT = sessionTitle(CFG, s.slot);
      if (s.open) {
        const r = remaining(); t = clock(r); pct = Math.min(100, r / (CFG.roundSec * 1000) * 100);
        if (s.paused) { call = 'Paused<small>The organiser has stopped the clock</small>'; cls = 'flat'; }
        else if (r <= 0) { call = 'Sold!<small>Settling the lots</small>'; cls = 'hot'; callCls = 'hot'; }
        else if (r <= 5000) { call = 'Going twice'; cls = 'hot'; callCls = 'hot'; }
        else if (r <= 10000) { call = 'Going once'; cls = 'hot'; callCls = 'hot'; }
        else call = 'Bidding open';
        if (s.ext && !s.paused) call += `<small>Extended ${s.ext} of ${CFG.maxExt}</small>`;
        const sec = Math.ceil(r / 1000);
        if (!s.paused && r > 0 && r <= 5000 && sec !== lastSec) snd.tick();
        lastSec = sec;
      } else if (s.done) { cls = 'flat'; t = '00:00'; call = 'Auction complete<small>Final hammer. See My kit.</small>'; }
      else {
        cls = 'flat';
        if (s.paused) call = 'Paused<small>The organiser has stopped the clock</small>';
        else if (s.auto) { t = clock(s.closedAt + CFG.gapSec * 1000 - nowS()); call = 'Next session opening<small>Results are on the lots below</small>'; }
        else call = 'Waiting for the organiser<small>The next session opens on their go</small>';
      }
    }
    $('#b-ses-s').textContent = sesS; $('#b-ses').textContent = sesT; $('#b-free').textContent = `Free to bid: ${fmt(me().free)} JC`;
    const te = $('#b-time'); te.textContent = t; te.className = 'time ' + cls;
    setHTML($('#b-call'), call); $('#b-call').className = 'call ' + callCls;
    $('#b-bar').className = 'bar ' + (cls === 'hot' ? 'hot' : ''); $('#b-bar i').style.width = pct + '%';
    document.title = s.open && !s.paused ? `${clock(remaining())} ${CFG.event}` : CFG.event;
  }
  setInterval(() => {
    if (!SNAP || curView !== 'room') return;
    renderBoard();
    const o = openNow(); if (o !== lastOpen) { lastOpen = o; $$('.lot').forEach(updateLot); }
  }, 250);

  /* ---------- live auction ---------- */
  const rules = () => `<ul class="rules">
    <li>Each lot has a number of pieces for sale in your hall. The highest bidders take them, and every winner pays their own bid.</li>
    <li>Equal bids: the earlier bid wins.</li>
    <li>You can raise your own bid by at least ${CFG.inc} JC. Bids cannot be withdrawn.</li>
    <li>A bid that is in a winning place holds that many JC, and you cannot bid more than you have free.</li>
    <li>A bid in the last ${CFG.snipeSec} seconds resets the clock to ${CFG.snipeSec} seconds, up to ${CFG.maxExt} times per session.</li>
    <li>Basics in the Shop have fixed prices and stay open all through the auction.</li></ul>`;
  function lobbyHTML() {
    const s = st();
    if (s.slot < 0) return `<h2>Waiting for the organiser</h2><p class="mute">${s.total} sessions of up to ${CFG.perSlot} lots, ${CFG.roundSec} seconds each. Your balance is ${fmt(me().balance)} JC. Essential components are sold in the Shop at fixed prices, and everything else is auctioned. Open the Catalogue and the Shop to plan your budget.</p><h3 style="margin-top:16px;font-size:18px">Conditions of sale</h3>${rules()}`;
    if (s.done) return `<h2>Final hammer</h2><p class="mute">The auction is over. Your winnings and shop buys are in <b>My kit</b>.</p>`;
    const k = Math.min(s.slot + 1, s.total - 1);
    return `<h2>Up next: session ${k + 1} of ${s.total}</h2><p class="mute">${esc(sessionTitle(CFG, k))}</p><p style="margin-top:8px">${CFG.slots[k].map(i => `Lot ${i + 1} ${esc(item(i)[1])}`).join(', ')}</p><details style="margin-top:12px"><summary class="small" style="cursor:pointer;font-weight:600">Conditions of sale</summary>${rules()}</details>`;
  }
  function renderLive() {
    const s = st(), lobby = $('#lobby'), lots = $('#lots');
    lobby.hidden = !(s.slot < 0 || s.done || !s.open); lots.hidden = s.slot < 0;
    if (!lobby.hidden) setHTML(lobby, lobbyHTML());
    if (s.slot < 0) { lotsKey = null; return; }
    if (lotsKey !== s.slot) {
      lots.innerHTML = ''; CFG.slots[s.slot].forEach(i => lots.appendChild(buildLot(i)));
      lotsKey = s.slot; for (const k in dirty) delete dirty[k];
    }
    $$('.lot', lots).forEach(updateLot);
  }
  function buildLot(idx) {
    const it = item(idx), el = document.createElement('article');
    el.className = 'lot'; el.dataset.idx = idx; el.style.setProperty('--cat', catColor(it[0]));
    el.innerHTML = `<div class="hd"><span class="tag">Lot ${idx + 1}</span><span class="chip" data-r="state"></span></div>
      <div><h3>${esc(it[1])}</h3><p class="meta">${esc(it[0])}. ${it[2] > 1 ? it[2] + ' pieces per lot. ' : ''}${it[3]} lot${it[3] > 1 ? 's' : ''} for sale in your hall, opening at ${fmt(it[4])} JC.</p></div>
      <div class="pips" data-r="pips" aria-hidden="true"></div>
      <div class="stats"><div><small data-r="highl">High bid</small><b data-r="high">-</b></div><div class="need"><small data-r="needl">Entry price</small><b data-r="need">-</b></div><div class="you"><small>Your bid</small><b data-r="mine">-</b></div></div>
      <div class="bidrow"><button class="btn step" data-a="dec" aria-label="Lower bid by 1">-</button><input class="in" data-r="amt" type="number" inputmode="numeric" min="${it[4]}" step="1" aria-label="Your bid in JC"><button class="btn step" data-a="inc" aria-label="Raise bid by 1">+</button></div>
      <div class="quick"><button class="btn sm quiet" data-a="need">Match entry</button><button class="btn sm quiet" data-a="add" data-n="5">+5</button><button class="btn sm quiet" data-a="add" data-n="10">+10</button><button class="btn sm quiet" data-a="add" data-n="25">+25</button></div>
      <button class="btn primary wide" data-a="bid" data-r="go">Bid</button>
      <p class="msg" data-r="msg" aria-live="polite"></p>
      <details class="ladder"><summary data-r="lsum">Standings</summary><ol data-r="ladder"></ol></details>
      <div class="stamp" data-r="stamp" hidden></div>`;
    return el;
  }
  function updateLot(card) {
    const idx = +card.dataset.idx, it = item(idx), stock = it[3], start = it[4], m = me(), s = st();
    const r = k => $(`[data-r=${k}]`, card);
    const L = ladder(idx), res = resOf(idx), closed = !s.open;
    const mine = L.find(b => b.team === m.name), rank = mine ? L.indexOf(mine) : -1, winning = rank >= 0 && rank < stock;
    const cut = L.length >= stock ? L[stock - 1].amt : null;
    const need = cut == null ? start : cut + 1;
    const minBid = mine ? mine.amt + CFG.inc : start;
    const target = winning ? minBid : Math.max(need, minBid);
    card.dataset.need = target;
    if (!closed && booted && prevWin[idx] && !winning) { toast(`Outbid on lot ${idx + 1}: ${it[1]}`, 'bad', 5000); snd.out(); }
    if (!closed) prevWin[idx] = winning;

    const wonRes = res && res.winners.find(w => w.team === m.name);
    let label, cls = '';
    if (closed) { label = wonRes ? 'Won' : mine ? 'Not won' : 'Closed'; cls = wonRes ? 'good' : mine ? 'bad' : ''; }
    else { label = winning ? 'Leading' : mine ? 'Outbid' : 'No bid'; cls = winning ? 'good' : mine ? 'bad' : ''; }
    const chip = r('state'); chip.textContent = label; chip.className = 'chip ' + cls;
    card.classList.toggle('closed', closed && s.slot >= 0);
    card.classList.toggle('win', closed ? !!wonRes : winning);
    card.classList.toggle('out', closed ? (!!mine && !wonRes) : (!!mine && !winning));

    const seats = closed && res ? res.winners : L.slice(0, stock);
    r('pips').innerHTML = Array.from({ length: Math.min(stock, 20) }, (_, k) => `<i class="${seats[k] ? (seats[k].team === m.name ? 'm' : 't') : ''}"></i>`).join('');
    if (closed && res) {
      r('highl').textContent = 'Top price'; r('high').textContent = res.winners.length ? fmt(res.winners[0].amt) : '-';
      r('needl').textContent = 'Lowest winner'; r('need').textContent = res.winners.length >= stock ? fmt(res.winners[res.winners.length - 1].amt) : '-';
    } else {
      r('highl').textContent = 'High bid'; r('high').textContent = L.length ? fmt(L[0].amt) : '-';
      r('needl').textContent = L.length ? 'Entry price' : 'Opening bid'; r('need').textContent = fmt(need);
    }
    r('mine').textContent = mine ? fmt(mine.amt) : '-';

    const list = closed && res ? res.winners : L.slice(0, stock + 3);
    let li = '';
    list.forEach((b, k) => {
      if (k === stock) li += '<li class="cut">cut-off line</li>';
      li += `<li class="${b.team === m.name ? 'me' : ''}"><span>${k + 1}. ${esc(padOf(b.team))} ${esc(b.team)}</span><b class="num">${fmt(b.amt)}</b></li>`;
    });
    r('ladder').innerHTML = li || '<li class="mute">No bids yet.</li>';
    r('lsum').textContent = closed ? 'Winners' : `Standings, ${L.length} bid${L.length === 1 ? '' : 's'}`;

    const sp = r('stamp');
    if (closed && s.slot >= 0) {
      let h, c = 'stamp';
      if (wonRes) { h = `SOLD<small>You paid ${fmt(wonRes.amt)} JC</small>`; c += ' good'; }
      else if (mine) { h = 'OUTBID'; c += ' dim'; }
      else if (res && res.winners.length) { h = 'SOLD<small>to other teams</small>'; c += ' dim'; }
      else { h = 'NO SALE'; c += ' dim'; }
      if (sp.__h !== h) { sp.innerHTML = h; sp.__h = h; sp.className = c; }
      sp.hidden = false;
    } else { sp.hidden = true; sp.__h = ''; }

    const inp = r('amt'), can = openNow() && !busy.has(idx);
    if (!dirty[idx] && document.activeElement !== inp) inp.value = target;
    const v = parseInt(inp.value, 10), freeFor = m.free + (winning ? mine.amt : 0);
    let msg = '', bad = false;
    if (!openNow()) msg = s.paused ? 'Paused by the organiser.' : closed ? 'This session has closed.' : 'Bidding has closed.';
    else if (!Number.isInteger(v) || v < start) { msg = `Bid at least ${fmt(start)} JC.`; bad = true; }
    else if (mine && v < mine.amt + CFG.inc) { msg = `Raise by at least ${CFG.inc} JC. Minimum ${fmt(mine.amt + CFG.inc)}.`; bad = true; }
    else if (v > freeFor) { msg = `You have ${fmt(freeFor)} JC free for this lot.`; bad = true; }
    else if (!winning && v < need) msg = `Below the entry price of ${fmt(need)} JC, so this bid would not win a place yet.`;
    const m2 = r('msg'); m2.textContent = msg; m2.className = 'msg' + (bad ? ' bad' : '');
    const go = r('go');
    go.textContent = Number.isInteger(v) ? (mine ? `Raise to ${fmt(v)} JC` : `Bid ${fmt(v)} JC`) : 'Bid';
    go.disabled = !can || bad;
    go.className = 'btn wide ' + (mine && !winning && !closed ? 'signal' : 'primary');
    $$('input,[data-a]', card).forEach(x => { if (x !== go) x.disabled = !openNow(); });
  }
  const lots = $('#lots');
  lots.addEventListener('click', e => {
    const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
    const card = b.closest('.lot'), idx = +card.dataset.idx, inp = $('[data-r=amt]', card), a = b.dataset.a;
    if (a === 'bid') return doBid(card, idx);
    let v = parseInt(inp.value, 10) || 0;
    if (a === 'inc') v += 1; else if (a === 'dec') v = Math.max(0, v - 1); else if (a === 'add') v += +b.dataset.n; else if (a === 'need') v = +card.dataset.need;
    inp.value = v; dirty[idx] = true; updateLot(card);
  });
  lots.addEventListener('input', e => { if (e.target.matches('[data-r=amt]')) { const c = e.target.closest('.lot'); dirty[+c.dataset.idx] = true; updateLot(c); } });
  lots.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('[data-r=amt]')) { e.preventDefault(); const c = e.target.closest('.lot'); doBid(c, +c.dataset.idx); } });
  async function doBid(card, idx) {
    const amt = parseInt($('[data-r=amt]', card).value, 10);
    if (!Number.isInteger(amt)) return;
    busy.add(idx); updateLot(card);
    try { await api('/api/bid', { token, idx, amt }); snd.bid(); toast(`Bid placed: ${fmt(amt)} JC on lot ${idx + 1}`, 'good', 2200); delete dirty[idx]; }
    catch (x) { toast(x.message, 'bad', 4500); if (x.status === 401) setTimeout(() => location.reload(), 1500); }
    finally { busy.delete(idx); updateLot(card); }
  }

  function renderSide() {
    const m = me();
    const tape = SNAP.tape.slice(-25).reverse().map(e => {
      const who = `<span class="${e.team === m.name ? 'me' : ''}">${esc(e.paddle || padOf(e.team))} ${esc(e.team)}</span>`;
      const what = e.type === 'bid' ? `bid <b>${fmt(e.amt)}</b> on lot ${e.idx + 1}` : e.type === 'sold' ? `won ${esc(item(e.idx)[1])} at <b>${fmt(e.amt)}</b>` : `bought ${esc(item(e.idx)[1])}`;
      return `<li><time>${hhmmss(e.t)}</time>${who} ${what}</li>`;
    }).join('');
    setHTML($('#tape'), tape || '<li class="mute">No bids yet. Be the first.</li>');
    $('#roster-h').textContent = `Hall ${m.hall}, ${SNAP.teams.length} team${SNAP.teams.length === 1 ? '' : 's'}`;
    setHTML($('#roster'), SNAP.teams.map(t => `<li><b>${esc(t.paddle)}</b><span>${esc(t.name)}${t.name === m.name ? ' (you)' : ''}</span></li>`).join(''));
  }

  /* ---------- catalogue, shop, kit ---------- */
  function renderCat() {
    const s = st(), m = me();
    const def = s.slot < 0 ? 0 : s.open ? s.slot : Math.min(s.slot + 1, s.total - 1);
    const html = CFG.slots.map((ids, k) => {
      const live = s.open && k === s.slot, done = k < s.slot || (k === s.slot && !s.open);
      const rows = ids.map(i => {
        const it = item(i), r = SNAP.results[`${m.hall}_${i}`], w = r && r.winners.find(x => x.team === m.name);
        let out = '';
        if (r) out = r.winners.length ? `${r.winners.length} of ${it[3]} sold, top ${fmt(r.winners[0].amt)}${w ? `, you paid ${fmt(w.amt)}` : ''}` : 'No sale';
        return `<tr class="${w ? 'mine' : ''}"><td class="nowrap">Lot ${i + 1}</td><td>${esc(it[1])}<div class="hint">${esc(it[0])}</div></td><td>${it[2]}</td><td>${it[3]}</td><td>${fmt(it[4])}</td><td>${out}</td></tr>`;
      }).join('');
      const open = touched.has(k) ? touched.get(k) : k === def;
      return `<details class="sess" data-k="${k}" ${open ? 'open' : ''}><summary><span class="t">Session ${k + 1}</span><span class="mute small">${esc(sessionTitle(CFG, k))}</span><span class="chip ${live ? 'bad' : done ? 'good' : ''}">${live ? 'Live' : done ? 'Closed' : 'Upcoming'}</span></summary><div class="scroll"><table><thead><tr><th>Lot</th><th>Item</th><th>Pieces</th><th>For sale</th><th>Opens at</th><th>Result in your hall</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
    }).join('');
    setHTML($('#tab-cat'), html);
  }
  $('#tab-cat').addEventListener('toggle', e => { if (e.target.dataset && e.target.dataset.k !== undefined) touched.set(+e.target.dataset.k, e.target.open); }, true);

  function renderShop() {
    const m = me(); let cur = '', html = '';
    CFG.shop.slice().sort((a, b) => (item(a)[0] === 'Essentials' ? 0 : 1) - (item(b)[0] === 'Essentials' ? 0 : 1) || item(a)[0].localeCompare(item(b)[0]) || a - b).forEach(i => {
      const it = item(i);
      if (it[0] !== cur) { cur = it[0]; html += `${html ? '</div>' : ''}<h2 class="sec">${esc(cur)}</h2><div class="shopgrid">`; }
      const sold = SNAP.buys.filter(b => b.item === i).length, left = it[3] - sold, own = SNAP.buys.filter(b => b.item === i && b.team === m.name).length;
      const dis = left <= 0 || it[4] > m.free;
      html += `<div class="item" style="--cat:${catColor(it[0])}"><h4>${esc(it[1])}</h4><p class="hint">${it[2] > 1 ? it[2] + ' pieces per pack. ' : ''}${left} of ${it[3]} left in your hall.${own ? ` You own ${own}.` : ''}</p><button class="btn sm" data-buy="${i}" ${dis ? 'disabled' : ''}>${left <= 0 ? 'Sold out' : `Buy for ${fmt(it[4])} JC`}</button></div>`;
    });
    setHTML($('#tab-shop'), `<p class="mute" style="margin-bottom:4px">Essential components and basics are sold here, each at its own fixed price, and are not auctioned. Buy only what you want. Paid from your free balance of <b>${fmt(m.free)} JC</b>.</p>${html}</div>`);
  }
  $('#tab-shop').addEventListener('click', async e => {
    const b = e.target.closest('[data-buy]'); if (!b || b.disabled) return;
    b.disabled = true; const i = +b.dataset.buy;
    try { await api('/api/buy', { token, item: i }); toast(`Bought ${item(i)[1]}`, 'good', 2200); snd.bid(); } catch (x) { toast(x.message, 'bad', 4500); b.disabled = false; }
  });

  function kitRows() {
    const m = me(), rows = [];
    for (const r of Object.values(SNAP.results)) { const w = r.winners.find(x => x.team === m.name); if (w) rows.push({ idx: r.idx, amt: w.amt, how: 'Auction' }); }
    for (const b of SNAP.buys) if (b.team === m.name) rows.push({ idx: b.item, amt: b.price, how: 'Shop' });
    return rows.sort((a, b) => a.idx - b.idx);
  }
  function renderKit() {
    const m = me(), rows = kitRows(), total = rows.reduce((a, r) => a + r.amt, 0);
    const list = rows.length ? `<ul class="kit">${rows.map(r => `<li><span>${esc(item(r.idx)[1])}${item(r.idx)[2] > 1 ? ` x${item(r.idx)[2]}` : ''}<span class="hint"> ${r.how === 'Shop' ? 'Shop' : 'Lot ' + (r.idx + 1)}</span></span><b class="num">${fmt(r.amt)} JC</b></li>`).join('')}<li><b>Total spent</b><b class="num">${fmt(total)} JC</b></li></ul>` : '<div class="empty">Your kit is empty. Win lots in the auction or buy essentials from the Shop.</div>';
    setHTML($('#tab-kit'), `<div class="toolbar noprint"><button class="btn sm" onclick="window.print()">Print kit list</button></div><h2 class="sec" style="margin-top:0">${esc(m.name)} (${esc(m.paddle)})</h2><p class="mute" style="margin-bottom:12px">Balance ${fmt(m.balance)} JC.</p><h2 class="sec">Won and bought</h2>${list}`);
  }

  /* ---------- tabs, team dialog ---------- */
  $$('.tabs button').forEach(b => b.addEventListener('click', () => {
    tab = b.dataset.tab;
    $$('.tabs button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
    ['live', 'cat', 'shop', 'kit'].forEach(t => { $('#tab-' + t).hidden = t !== tab; });
    if (SNAP) renderRoom(); window.scrollTo(0, 0);
  }));
  const dlg = $('#dlg-me');
  function sndLabel() { $('#m-snd').textContent = snd.on ? 'Sound is on' : 'Sound is off'; }
  $('#r-me').addEventListener('click', () => {
    const m = me();
    $('#m-body').innerHTML = `<div class="ticket" style="margin-top:0"><div class="pad">${esc(m.paddle)}</div><div class="tn">${esc(m.name)}</div><hr><div class="small" style="opacity:.8">Recovery PIN</div><div class="pin">${esc(m.pin)}</div></div><p class="mute">Hall ${m.hall}, seat ${m.seat}. Keep the PIN. It gets you back in on another device.</p><ul class="kit" style="margin-top:10px">${m.adj ? `<li><span>Organiser adjustments</span><b class="num">${m.adj > 0 ? '+' : ''}${fmt(m.adj)}</b></li>` : ''}<li><span>Spent</span><b class="num">-${fmt(m.spent)}</b></li><li><b>Balance</b><b class="num">${fmt(m.balance)} JC</b></li></ul>`;
    sndLabel(); dlg.showModal();
  });
  $('#m-close').addEventListener('click', () => dlg.close());
  $('#m-snd').addEventListener('click', () => { snd.toggle(); sndLabel(); });

  boot();
})();
