'use strict';
/* NID Cards: a tiny Anki-style MCQ trainer. All state lives in this browser's localStorage. */

const K = {
  settings: 'nid.settings.v1', progress: 'nid.progress.v1', history: 'nid.history.v1',
  session: 'nid.session.v1', browse: 'nid.browse.v1',
};
const MIN = 60e3, DAY = 864e5;
const LEVELS = ['easy', 'medium', 'hard'];
const LABELS = { repeat: 'Repeat (PYQ)', similar_last_year: 'Similar to last year', claude: 'Claude new' };
const LABEL_SHORT = { repeat: 'Repeat', similar_last_year: 'Similar', claude: 'New' };
const MODES = { review: 'Review (spaced)', practice: 'Practice (random)', weak: 'Weak spots', starred: 'Starred' };
const TIMER_PRESETS = [0, 15, 30, 45, 60, 90];
const SIZE_PRESETS = [10, 20, 30, 50, 0];
const STATUS = { new: 'New', due: 'Due', learning: 'Learning', review: 'Review', mastered: 'Mastered' };

const $app = document.getElementById('app');
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { toast('Could not save (storage full?)'); } },
};

let DB, settings, progress, history, session, browseState;
const timer = { id: null, last: 0, pausedByUser: false };
let reveal = { id: null, on: false };

/* ---------- helpers ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const todayKey = (d = new Date()) => d.toLocaleDateString('en-CA');
function fmtIvl(ms) {
  if (ms < 60 * MIN) return Math.max(1, Math.round(ms / MIN)) + 'm';
  if (ms < DAY) return Math.round(ms / (60 * MIN)) + 'h';
  const d = ms / DAY;
  if (d < 30) return Math.round(d) + 'd';
  if (d < 365) return (d / 30).toFixed(1).replace(/\.0$/, '') + 'mo';
  return (d / 365).toFixed(1) + 'y';
}
const rel = ts => { const d = ts - Date.now(); return d <= 0 ? 'now' : 'in ' + fmtIvl(d); };
const pct = (a, b) => b ? Math.round(a / b * 100) : 0;
function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 1800); }
const saveSettings = () => store.set(K.settings, settings);
const saveProgress = () => store.set(K.progress, progress);
const saveHistory = () => store.set(K.history, history);
const saveSession = () => store.set(K.session, session);
const saveBrowse = () => store.set(K.browse, browseState);

/* ---------- spaced repetition (SM-2 style) ---------- */
function P(uid) { return progress[uid] || (progress[uid] = { seen: 0, correct: 0, reps: 0, ivl: 0, ease: 2.5, due: 0, lapses: 0, last: null, lastAt: 0, starred: false }); }
function nextState(p, g) { // g: 0 again, 1 hard, 2 good, 3 easy
  const now = Date.now();
  let { reps, ivl, ease, lapses } = p, due;
  if (g === 0) { lapses++; reps = 0; ivl = 0; ease = Math.max(1.3, ease - 0.2); due = now + MIN; }
  else if (reps === 0) {
    if (g === 1) due = now + 10 * MIN;
    else { ivl = g === 2 ? 1 : 3; reps = 1; if (g === 3) ease += 0.15; due = now + ivl * DAY; }
  } else {
    if (g === 1) { ivl = Math.max(1, ivl * 1.2); ease = Math.max(1.3, ease - 0.15); }
    else if (g === 2) ivl = Math.max(ivl + 1, ivl * ease);
    else { ivl = Math.max(ivl + 1, ivl * ease * 1.3); ease += 0.15; }
    reps++; due = now + ivl * DAY;
  }
  return { reps, ivl, ease, due, lapses };
}
function status(q) {
  const p = progress[q.uid];
  if (!p || !p.seen) return 'new';
  if (p.due <= Date.now()) return 'due';
  if (p.reps === 0) return 'learning';
  return p.ivl >= 7 ? 'mastered' : 'review';
}
const isWeak = p => p && p.seen && (p.last === false || p.correct / p.seen < 0.7);
const acc = q => { const p = progress[q.uid]; return p && p.seen ? p.correct / p.seen : 1; };

/* ---------- filtering & queues ---------- */
const filtered = () => DB.questions.filter(q => settings.cats.includes(q.category_code) && settings.levels.includes(q.level) && settings.labels.includes(q.label));
function buildQueue(mode, pool) {
  const now = Date.now(), size = settings.sessionSize || Infinity;
  if (mode === 'review') {
    const due = pool.filter(q => { const p = progress[q.uid]; return p && p.seen && p.due <= now; })
      .sort((a, b) => progress[a.uid].due - progress[b.uid].due).slice(0, size);
    const fresh = shuffle(pool.filter(q => !progress[q.uid] || !progress[q.uid].seen))
      .slice(0, Math.max(0, Math.min(settings.newPerSession, size - due.length)));
    return shuffle([...due, ...fresh]).map(q => q.uid);
  }
  if (mode === 'weak') return shuffle(pool.filter(q => isWeak(progress[q.uid])).sort((a, b) => acc(a) - acc(b)).slice(0, size)).map(q => q.uid);
  if (mode === 'starred') return shuffle(pool.filter(q => progress[q.uid]?.starred)).slice(0, size).map(q => q.uid);
  return shuffle(pool).slice(0, size).map(q => q.uid);
}
function startSession(mode, uids, title) {
  if (!uids.length) { toast('No questions match. Adjust filters.'); return; }
  session = { mode, title: title || MODES[mode], queue: uids, idx: 0, results: [], requeues: {}, startedAt: Date.now(), cur: null };
  timer.pausedByUser = false;
  saveSession();
  if (location.hash === '#/study') route(); else location.hash = '#/study';
}

/* ---------- shared UI bits ---------- */
function metaChips(q, withStatus) {
  return `<span class="chip">${esc(DB.categories[q.category_code])}</span>
    <span class="chip">${esc(q.subcategory)}</span>
    <span class="chip ${q.level}">${q.level}</span>
    <span class="chip ${q.label}">${LABEL_SHORT[q.label]}</span>
    ${withStatus ? `<span class="chip st-${status(q)}">${STATUS[status(q)]}</span>` : ''}
    ${q.time_sensitive ? `<span class="chip" title="Time-sensitive fact">as of ${esc(q.as_of)}</span>` : ''}`;
}
function explainBlock(q) {
  return `<div class="card explain">
    <p>${esc(q.explanation)}</p>
    ${q.pyq_ref ? `<div class="ref">📄 ${esc(q.pyq_ref)}</div>` : ''}
    <div class="ref">${esc(q.id)} · <a href="#/q/${encodeURIComponent(q.id)}">open card</a></div>
  </div>`;
}

/* ---------- router ---------- */
function currentPage() { return (location.hash.slice(2).split('/')[0]) || 'home'; }
function route() {
  stopTimer();
  if (session) saveSession();
  const [page, arg] = location.hash.slice(2).split('/');
  const p = page || 'home';
  document.querySelectorAll('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === p || (p === 'study' && a.dataset.nav === 'home') || (p === 'q' && a.dataset.nav === 'browse')));
  window.scrollTo(0, 0);
  ({ home: viewHome, study: viewStudy, browse: viewBrowse, q: () => viewQuestion(decodeURIComponent(arg || '')), stats: viewStats, settings: viewSettings }[p] || viewHome)();
}

/* ---------- home ---------- */
function viewHome() {
  const pool = filtered(), now = Date.now();
  const c = { review: 0, new: 0, due: 0, weak: 0, starred: 0, practice: pool.length };
  pool.forEach(q => {
    const p = progress[q.uid];
    if (!p || !p.seen) c.new++; else { if (p.due <= now) c.due++; if (isWeak(p)) c.weak++; }
    if (p?.starred) c.starred++;
  });
  c.review = c.due + Math.min(c.new, settings.newPerSession);
  const planned = buildQueue(settings.mode, pool).length;
  const resumable = session && session.idx < session.queue.length;
  const catCount = code => DB.questions.filter(q => q.category_code === code).length;

  $app.innerHTML = `
    ${resumable ? `<div class="card resume"><div><b>Unfinished session</b><div class="muted small">${esc(session.title)} · ${session.idx}/${session.queue.length} done</div></div>
      <div class="row-btns"><a class="btn primary" href="#/study">Resume</a><button class="btn ghost" id="discard">Discard</button></div></div>` : ''}
    <div class="tiles">
      <div class="tile"><b>${c.due}</b><span>Due now</span></div>
      <div class="tile"><b>${c.new}</b><span>New</span></div>
      <div class="tile"><b>${c.weak}</b><span>Weak</span></div>
      <div class="tile"><b>${pool.length}</b><span>In filter</span></div>
    </div>
    <div class="card">
      <h3>Mode</h3>
      <div class="seg" data-set="mode">${Object.entries(MODES).map(([k, v]) => `<button data-v="${k}" class="${settings.mode === k ? 'on' : ''}">${v}<small>${c[k]}</small></button>`).join('')}</div>
      <h3>Timer per question</h3>
      <div class="seg" data-set="timer">${TIMER_PRESETS.map(t => `<button data-v="${t}" class="${settings.timer === t ? 'on' : ''}">${t ? t + 's' : 'Off'}</button>`).join('')}</div>
      <label class="inline">Custom <input type="number" id="customTimer" min="0" max="600" value="${settings.timer}"> seconds</label>
      <h3>Session size</h3>
      <div class="seg" data-set="sessionSize">${SIZE_PRESETS.map(s => `<button data-v="${s}" class="${settings.sessionSize === s ? 'on' : ''}">${s || 'All'}</button>`).join('')}</div>
      <h3>Difficulty</h3>
      <div class="chips">${LEVELS.map(l => `<button class="chip-btn ${settings.levels.includes(l) ? 'on' : ''}" data-list="levels" data-v="${l}">${l}</button>`).join('')}</div>
      <h3>Source</h3>
      <div class="chips">${Object.entries(LABELS).map(([k, v]) => `<button class="chip-btn ${settings.labels.includes(k) ? 'on' : ''}" data-list="labels" data-v="${k}">${v}</button>`).join('')}</div>
      <h3>Categories <span><button class="btn link" id="catAll">All</button><button class="btn link" id="catNone">None</button></span></h3>
      <div class="chips">${Object.entries(DB.categories).map(([k, v]) => `<button class="chip-btn ${settings.cats.includes(k) ? 'on' : ''}" data-list="cats" data-v="${k}">${esc(v)}<small>${catCount(k)}</small></button>`).join('')}</div>
    </div>
    <div class="start-bar"><div><button class="btn primary big" id="start" ${planned ? '' : 'disabled'}>${planned ? `Start ${MODES[settings.mode]} · ${planned} questions` : 'Nothing to study with these filters'}</button></div></div>`;

  $app.querySelectorAll('.seg').forEach(seg => seg.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    const key = seg.dataset.set; settings[key] = key === 'mode' ? b.dataset.v : +b.dataset.v;
    saveSettings(); viewHome();
  }));
  $app.querySelectorAll('[data-list]').forEach(b => b.addEventListener('click', () => {
    const list = settings[b.dataset.list], v = b.dataset.v, i = list.indexOf(v);
    if (i >= 0) list.splice(i, 1); else list.push(v);
    saveSettings(); viewHome();
  }));
  document.getElementById('customTimer').addEventListener('change', e => {
    settings.timer = Math.max(0, Math.min(600, Math.round(+e.target.value || 0))); saveSettings(); viewHome();
  });
  document.getElementById('catAll').onclick = () => { settings.cats = Object.keys(DB.categories); saveSettings(); viewHome(); };
  document.getElementById('catNone').onclick = () => { settings.cats = []; saveSettings(); viewHome(); };
  document.getElementById('start').onclick = () => startSession(settings.mode, buildQueue(settings.mode, filtered()));
  const d = document.getElementById('discard');
  if (d) d.onclick = () => { session = null; localStorage.removeItem(K.session); viewHome(); };
}

/* ---------- study ---------- */
function viewStudy() {
  if (!session) { $app.innerHTML = `<div class="empty card"><p>No active session.</p><a class="btn primary" href="#/">Start one</a></div>`; return; }
  if (session.idx >= session.queue.length) return viewSummary();
  const q = DB.byUid[session.queue[session.idx]];
  if (!q) { session.idx++; saveSession(); return viewStudy(); }
  if (!session.cur || session.cur.uid !== q.uid) {
    session.cur = {
      uid: q.uid, order: settings.shuffle ? shuffle(['A', 'B', 'C', 'D']) : ['A', 'B', 'C', 'D'],
      answered: false, chosen: null, ok: false, timeout: false,
      total: settings.timer * 1000, remaining: settings.timer * 1000, timed: settings.timer > 0, elapsed: 0,
    };
    saveSession();
  }
  const c = session.cur, p = progress[q.uid], n = session.queue.length;
  const longOpts = Object.values(q.options).some(o => o.length > 38);

  $app.innerHTML = `
    <section class="study ${timer.pausedByUser && !c.answered ? 'paused' : ''}" id="study">
      <div class="study-top">
        <span class="count">${session.idx + 1} / ${n}</span>
        <div class="bar"><i style="width:${(session.idx / n * 100).toFixed(1)}%"></i></div>
        <button class="icon ${p?.starred ? 'on' : ''}" id="btnStar" title="Star (S)">${p?.starred ? '★' : '☆'}</button>
        ${c.timed && !c.answered ? `<button class="icon" id="btnPause" title="Pause (P)">${timer.pausedByUser ? '▶' : '❚❚'}</button>` : ''}
        <button class="icon" id="btnEnd" title="End session">✕</button>
      </div>
      ${c.timed ? `<div class="timer" id="timer"><i id="timerFill"></i><span id="timerText"></span></div>` : ''}
      <div class="chips">${metaChips(q)}</div>
      <h2 class="qtext">${esc(q.question)}</h2>
      <div class="options ${longOpts ? '' : 'two'}">
        ${c.order.map((k, i) => {
          let cls = '';
          if (c.answered) cls = k === q.answer ? 'correct' : k === c.chosen ? 'wrong' : 'dim';
          return `<button class="opt ${cls}" data-k="${k}" ${c.answered ? 'disabled' : ''}><span class="key">${'ABCD'[i]}</span><span>${esc(q.options[k])}</span></button>`;
        }).join('')}
      </div>
      <div id="after"></div>
      <div class="paused-overlay"><button class="btn primary" id="btnResume">Resume</button></div>
    </section>`;

  $app.querySelectorAll('.opt').forEach(b => b.addEventListener('click', () => answer(b.dataset.k)));
  document.getElementById('btnStar').onclick = () => toggleStar(q.uid);
  document.getElementById('btnEnd').onclick = () => { session.queue = session.queue.slice(0, session.idx + (c.answered ? 1 : 0)); if (c.answered) session.idx++; session.cur = null; saveSession(); viewStudy(); };
  const bp = document.getElementById('btnPause'); if (bp) bp.onclick = togglePause;
  document.getElementById('btnResume').onclick = togglePause;

  if (c.answered) renderAfter(q); else startTimer();
  updateTimerUI();
}

function renderAfter(q) {
  const c = session.cur, p = P(q.uid);
  const shown = 'ABCD'[c.order.indexOf(q.answer)];
  const verdict = c.timeout ? `<div class="verdict bad">⏱ Time's up</div>` : c.ok ? `<div class="verdict good">✓ Correct</div>` : `<div class="verdict bad">✗ Not quite</div>`;
  let buttons;
  if (session.mode === 'review' && c.ok) {
    const prev = g => fmtIvl(nextState(p, g).due - Date.now());
    buttons = `<div class="rate">
      <button class="again" data-g="0">Again<small>${prev(0)} · 1</small></button>
      <button class="hard" data-g="1">Hard<small>${prev(1)} · 2</small></button>
      <button class="good" data-g="2">Good<small>${prev(2)} · 3 / ↵</small></button>
      <button class="easy" data-g="3">Easy<small>${prev(3)} · 4</small></button></div>`;
  } else {
    buttons = `<div class="rate one"><button class="next" data-g="${c.ok ? 2 : 0}">Next<small>${c.ok ? '' : 'will come back soon · '}Enter</small></button></div>`;
  }
  document.getElementById('after').innerHTML = `<div class="after">
    ${verdict}
    ${c.ok ? '' : `<div>Answer: <b>${shown}. ${esc(q.answer_text)}</b></div>`}
    ${explainBlock(q)}
    ${buttons}
    <div class="kbd-hint">Keys: 1–4 rate · Enter next · S star</div></div>`;
  document.querySelectorAll('.rate button').forEach(b => b.addEventListener('click', () => rate(+b.dataset.g)));
}

function answer(k) {
  const c = session?.cur; if (!c || c.answered) return;
  stopTimer();
  const q = DB.byUid[c.uid], ok = k === q.answer;
  Object.assign(c, { answered: true, chosen: k, ok, timeout: k === null });
  const p = P(q.uid);
  p.seen++; if (ok) p.correct++; p.last = ok; p.lastAt = Date.now();
  if (session.mode !== 'review') {
    if (!ok) Object.assign(p, nextState(p, 0));
    else if (p.seen === 1) Object.assign(p, nextState(p, 2));
  }
  const day = history[todayKey()] || (history[todayKey()] = { n: 0, c: 0 });
  day.n++; if (ok) day.c++;
  session.results.push({ uid: q.uid, ok, ms: Math.round(c.elapsed), retry: session.results.some(r => r.uid === q.uid) });
  saveProgress(); saveHistory(); saveSession();
  viewStudy();
}

function rate(g) {
  const c = session?.cur; if (!c || !c.answered) return;
  if (session.mode === 'review') Object.assign(P(c.uid), nextState(P(c.uid), g));
  if (g === 0 || !c.ok) {
    const r = session.requeues[c.uid] || 0;
    if (r < 3) { session.requeues[c.uid] = r + 1; session.queue.splice(Math.min(session.queue.length, session.idx + 5), 0, c.uid); }
  }
  saveProgress();
  session.idx++; session.cur = null; saveSession();
  window.scrollTo(0, 0);
  viewStudy();
}

function toggleStar(uid) {
  const p = P(uid); p.starred = !p.starred; saveProgress();
  const b = document.getElementById('btnStar');
  if (b) { b.textContent = p.starred ? '★' : '☆'; b.classList.toggle('on', p.starred); }
  toast(p.starred ? 'Starred' : 'Unstarred');
}
function togglePause() {
  timer.pausedByUser = !timer.pausedByUser;
  document.getElementById('study')?.classList.toggle('paused', timer.pausedByUser);
  const b = document.getElementById('btnPause'); if (b) b.textContent = timer.pausedByUser ? '▶' : '❚❚';
}
function startTimer() {
  stopTimer();
  const c = session?.cur; if (!c || c.answered) return;
  timer.last = performance.now();
  timer.id = setInterval(() => {
    const now = performance.now(), dt = now - timer.last; timer.last = now;
    if (timer.pausedByUser || document.hidden) return;
    c.elapsed += dt;
    if (c.timed) {
      c.remaining -= dt; updateTimerUI();
      if (c.remaining <= 0) { c.remaining = 0; answer(null); }
    }
  }, 100);
}
function stopTimer() { if (timer.id) { clearInterval(timer.id); timer.id = null; } }
function updateTimerUI() {
  const c = session?.cur, f = document.getElementById('timerFill'), t = document.getElementById('timerText');
  if (!c || !f || !c.timed) return;
  const frac = Math.max(0, c.remaining / c.total);
  f.style.width = (frac * 100) + '%';
  t.textContent = c.answered && !c.timeout ? `answered in ${(c.elapsed / 1000).toFixed(1)}s` : Math.ceil(c.remaining / 1000) + 's';
  document.getElementById('timer').classList.toggle('warn', frac < 0.25 && !c.answered);
}

function viewSummary() {
  const first = session.results.filter(r => !r.retry);
  const ok = first.filter(r => r.ok).length;
  const wrong = [...new Set(first.filter(r => !r.ok).map(r => r.uid))];
  const avg = first.length ? first.reduce((s, r) => s + r.ms, 0) / first.length / 1000 : 0;
  const mins = Math.round((Date.now() - session.startedAt) / MIN);
  $app.innerHTML = `
    <div class="card">
      <div class="muted small">${esc(session.title)} · finished</div>
      <div class="score">${ok} / ${first.length}</div>
      <div class="muted">${pct(ok, first.length)}% first-try accuracy · ${avg.toFixed(1)}s avg per question · ${mins} min</div>
    </div>
    ${wrong.length ? `<div class="card wrong-list"><h3>Missed (${wrong.length})</h3>${wrong.map(u => { const q = DB.byUid[u]; return q ? `<a href="#/q/${encodeURIComponent(q.id)}"><span>${q.id}</span>${esc(q.question)}</a>` : ''; }).join('')}</div>` : ''}
    <div class="row-btns">
      ${wrong.length ? `<button class="btn primary" id="retry">Retry missed (${wrong.length})</button>` : ''}
      <button class="btn" id="done">Done</button>
    </div>`;
  const r = document.getElementById('retry'); if (r) r.onclick = () => startSession('practice', shuffle(wrong), 'Retry missed');
  document.getElementById('done').onclick = () => { session = null; localStorage.removeItem(K.session); location.hash = '#/'; };
}

/* ---------- browse ---------- */
function browseList() {
  const s = browseState, term = s.q.trim().toLowerCase();
  return DB.questions.filter(q =>
    (!s.cat || q.category_code === s.cat) && (!s.level || q.level === s.level) && (!s.label || q.label === s.label) &&
    (!s.status || (s.status === 'starred' ? progress[q.uid]?.starred : s.status === 'wrong' ? progress[q.uid]?.last === false : status(q) === s.status)) &&
    (!term || [q.id, q.question, q.subcategory, q.explanation, ...Object.values(q.options)].join(' ').toLowerCase().includes(term)));
}
function viewBrowse() {
  const s = browseState;
  const opt = (v, label, cur) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${esc(label)}</option>`;
  $app.innerHTML = `
    <div class="card">
      <div class="filters">
        <input type="search" id="bq" placeholder="Search questions, answers, explanations, IDs…" value="${esc(s.q)}">
        <select id="bcat">${opt('', 'All categories', s.cat)}${Object.entries(DB.categories).map(([k, v]) => opt(k, v, s.cat)).join('')}</select>
        <select id="bstatus">${opt('', 'Any status', s.status)}${Object.entries(STATUS).map(([k, v]) => opt(k, v, s.status)).join('')}${opt('wrong', 'Wrong last time', s.status)}${opt('starred', 'Starred', s.status)}</select>
        <select id="blevel">${opt('', 'Any difficulty', s.level)}${LEVELS.map(l => opt(l, l, s.level)).join('')}</select>
        <select id="blabel">${opt('', 'Any source', s.label)}${Object.entries(LABELS).map(([k, v]) => opt(k, v, s.label)).join('')}</select>
        <button class="btn ghost" id="bclear">Clear filters</button>
      </div>
    </div>
    <div class="list-head"><span class="muted" id="bcount"></span><button class="btn primary" id="bpractice">Practice these</button></div>
    <div id="blist"></div>`;
  const renderList = () => {
    const list = browseList();
    document.getElementById('bcount').textContent = `${list.length} question${list.length === 1 ? '' : 's'}`;
    document.getElementById('bpractice').disabled = !list.length;
    document.getElementById('blist').innerHTML = list.map(q => `
      <a class="qrow" href="#/q/${encodeURIComponent(q.id)}">
        <div class="top"><span class="qid">${q.id}</span><span>${esc(q.question)}</span></div>
        <div class="chips"><span class="chip ${q.level}">${q.level}</span><span class="chip ${q.label}">${LABEL_SHORT[q.label]}</span><span class="chip st-${status(q)}">${STATUS[status(q)]}</span>${progress[q.uid]?.starred ? '<span class="chip">★</span>' : ''}</div>
      </a>`).join('') || '<div class="empty">No matches.</div>';
  };
  const bind = (id, key, ev = 'change') => document.getElementById(id).addEventListener(ev, e => { s[key] = e.target.value; saveBrowse(); renderList(); });
  bind('bq', 'q', 'input'); bind('bcat', 'cat'); bind('bstatus', 'status'); bind('blevel', 'level'); bind('blabel', 'label');
  document.getElementById('bclear').onclick = () => { browseState = { q: '', cat: '', level: '', label: '', status: '' }; saveBrowse(); viewBrowse(); };
  document.getElementById('bpractice').onclick = () => {
    const list = browseList();
    startSession('practice', shuffle(list).slice(0, settings.sessionSize || Infinity).map(q => q.uid), 'Practice: browse selection');
  };
  renderList();
}

/* ---------- single question ---------- */
function viewQuestion(id) {
  const q = DB.byId[id];
  if (!q) { $app.innerHTML = `<div class="empty card">Question ${esc(id)} not found. <a href="#/browse">Back to browse</a></div>`; return; }
  if (reveal.id !== id) reveal = { id, on: false };
  const list = browseList(); let i = list.findIndex(x => x.id === id);
  const nav = i >= 0 ? list : DB.questions; if (i < 0) i = nav.findIndex(x => x.id === id);
  const prev = nav[i - 1], next = nav[i + 1];
  const p = progress[q.uid];
  $app.innerHTML = `
    <div class="qnav">
      <a class="btn ghost" href="#/browse">← Browse</a>
      <span class="mid">${i + 1} / ${nav.length}</span>
      <div class="row-btns">
        <a class="btn ${prev ? '' : 'disabled'}" ${prev ? `href="#/q/${encodeURIComponent(prev.id)}"` : ''} aria-label="Previous">‹</a>
        <a class="btn ${next ? '' : 'disabled'}" ${next ? `href="#/q/${encodeURIComponent(next.id)}"` : ''} aria-label="Next">›</a>
      </div>
    </div>
    <div class="card">
      <div class="chips">${metaChips(q, true)}</div>
      <h2 class="qtext">${esc(q.question)}</h2>
      <div class="options">
        ${['A', 'B', 'C', 'D'].map(k => `<div class="opt ${reveal.on ? (k === q.answer ? 'correct' : 'dim') : ''}"><span class="key">${k}</span><span>${esc(q.options[k])}</span></div>`).join('')}
      </div>
      <div style="margin-top:14px">${reveal.on ? explainBlock(q) : `<button class="btn primary" id="reveal">Reveal answer (Space)</button>`}</div>
    </div>
    <div class="card">
      <h3>Your progress on this card</h3>
      <div class="kv">
        <div><b>${STATUS[status(q)]}</b><span>Status</span></div>
        <div><b>${p?.seen || 0}</b><span>Attempts</span></div>
        <div><b>${p?.seen ? pct(p.correct, p.seen) + '%' : '–'}</b><span>Accuracy</span></div>
        <div><b>${p?.seen ? rel(p.due) : '–'}</b><span>Next review</span></div>
      </div>
      <div class="row-btns" style="margin-top:14px">
        <button class="btn primary" id="qpractice">Practice this card</button>
        <button class="btn" id="qstar">${p?.starred ? '★ Starred' : '☆ Star'}</button>
        ${p?.seen ? `<button class="btn danger" id="qreset">Reset progress</button>` : ''}
      </div>
    </div>`;
  const r = document.getElementById('reveal'); if (r) r.onclick = () => { reveal.on = true; viewQuestion(id); };
  document.getElementById('qpractice').onclick = () => startSession('practice', [q.uid], `Card ${q.id}`);
  document.getElementById('qstar').onclick = () => { toggleStar(q.uid); viewQuestion(id); };
  const rs = document.getElementById('qreset'); if (rs) rs.onclick = () => { if (confirm('Reset progress for this card?')) { const s = progress[q.uid]?.starred; delete progress[q.uid]; if (s) P(q.uid).starred = true; saveProgress(); viewQuestion(id); } };
}

/* ---------- stats ---------- */
function viewStats() {
  const all = DB.questions, now = Date.now();
  const agg = qs => {
    let seen = 0, att = 0, cor = 0, due = 0, mastered = 0;
    qs.forEach(q => { const p = progress[q.uid]; if (p && p.seen) { seen++; att += p.seen; cor += p.correct; if (p.due <= now) due++; if (p.reps && p.ivl >= 7) mastered++; } });
    return { total: qs.length, seen, att, cor, due, mastered };
  };
  const t = agg(all);
  const today = history[todayKey()] || { n: 0, c: 0 };
  const days = [...Array(14)].map((_, i) => { const d = new Date(now - (13 - i) * DAY); return { k: todayKey(d), lbl: d.getDate(), ...(history[todayKey(d)] || { n: 0, c: 0 }) }; });
  const maxN = Math.max(1, ...days.map(d => d.n));
  let streak = 0; for (let i = 0; ; i++) { if ((history[todayKey(new Date(now - i * DAY))] || {}).n) streak++; else if (i > 0 || !today.n) { if (i === 0) continue; break; } if (i > 400) break; }
  const row = (label, a, attrs = '') => `<tr ${attrs}><td>${esc(label)}</td><td class="num">${a.seen}/${a.total}</td>
    <td class="hide-sm"><div class="meter"><i style="width:${pct(a.seen, a.total)}%"></i></div></td>
    <td class="num">${a.att ? pct(a.cor, a.att) + '%' : '–'}</td><td class="num">${a.due}</td></tr>`;
  const head = `<tr><th></th><th class="num">Seen</th><th class="hide-sm">Coverage</th><th class="num">Accuracy</th><th class="num">Due</th></tr>`;
  $app.innerHTML = `
    <div class="tiles">
      <div class="tile"><b>${t.seen}/${t.total}</b><span>Seen</span></div>
      <div class="tile"><b>${t.att ? pct(t.cor, t.att) : 0}%</b><span>Accuracy</span></div>
      <div class="tile"><b>${t.due}</b><span>Due now</span></div>
      <div class="tile"><b>${t.mastered}</b><span>Mastered (≥7d)</span></div>
      <div class="tile"><b>${today.n}</b><span>Answered today</span></div>
      <div class="tile"><b>${streak}</b><span>Day streak</span></div>
    </div>
    <div class="card"><h3>Last 14 days</h3>
      <div class="days">${days.map(d => `<div title="${d.k}: ${d.n} answered, ${pct(d.c, d.n)}%"><i style="height:${d.n / maxN * 100}%"></i><span>${d.lbl}</span></div>`).join('')}</div>
    </div>
    <div class="card"><h3>By category <span class="muted small">tap to browse</span></h3>
      <table>${head}${Object.entries(DB.categories).map(([k, v]) => row(v, agg(all.filter(q => q.category_code === k)), `class="click" data-cat="${k}"`)).join('')}</table>
    </div>
    <div class="card"><h3>By difficulty</h3><table>${head}${LEVELS.map(l => row(l, agg(all.filter(q => q.level === l)))).join('')}</table></div>
    <div class="card"><h3>By source</h3><table>${head}${Object.entries(LABELS).map(([k, v]) => row(v, agg(all.filter(q => q.label === k)))).join('')}</table></div>`;
  $app.querySelectorAll('tr[data-cat]').forEach(tr => tr.onclick = () => { browseState = { q: '', cat: tr.dataset.cat, level: '', label: '', status: '' }; saveBrowse(); location.hash = '#/browse'; });
}

/* ---------- settings ---------- */
function viewSettings() {
  $app.innerHTML = `
    <div class="card">
      <h3>Appearance</h3>
      <div class="seg" data-set="theme">${['auto', 'light', 'dark'].map(t => `<button data-v="${t}" class="${settings.theme === t ? 'on' : ''}">${t}</button>`).join('')}</div>
      <h3>Study</h3>
      <label class="switch">Shuffle option order every time <input type="checkbox" id="sshuffle" ${settings.shuffle ? 'checked' : ''}></label>
      <label class="switch">New cards per review session <input type="number" id="snew" min="0" max="500" value="${settings.newPerSession}"></label>
    </div>
    <div class="card">
      <h3>Your data</h3>
      <p class="muted small">Progress is saved in this browser only (localStorage) and works offline once loaded. Export a backup to move it to another device.</p>
      <div class="row-btns">
        <button class="btn" id="export">Export progress</button>
        <label class="btn">Import progress<input type="file" id="import" accept="application/json" hidden></label>
        <button class="btn danger" id="reset">Reset all progress</button>
      </div>
    </div>
    <div class="card help">
      <h3>Keyboard shortcuts</h3>
      <ul>
        <li><kbd>1</kbd>–<kbd>4</kbd> or <kbd>A</kbd>–<kbd>D</kbd>: choose an option</li>
        <li>After answering: <kbd>1</kbd> Again · <kbd>2</kbd> Hard · <kbd>3</kbd>/<kbd>Enter</kbd> Good · <kbd>4</kbd> Easy</li>
        <li><kbd>P</kbd> pause timer · <kbd>S</kbd> star card</li>
        <li>Card view: <kbd>←</kbd>/<kbd>→</kbd> previous/next · <kbd>Space</kbd> reveal</li>
      </ul>
      <h3>About</h3>
      <p class="muted small">${DB.questions.length} questions · data version ${esc(DB.version)}. "Repeat" = asked in a past paper (memory-based); "Similar" = same pattern as last year's question; "New" = written fresh.</p>
    </div>`;
  $app.querySelector('[data-set="theme"]').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; settings.theme = b.dataset.v; saveSettings(); applyTheme(); viewSettings(); });
  document.getElementById('sshuffle').onchange = e => { settings.shuffle = e.target.checked; saveSettings(); };
  document.getElementById('snew').onchange = e => { settings.newPerSession = Math.max(0, Math.round(+e.target.value || 0)); saveSettings(); };
  document.getElementById('export').onclick = () => {
    const blob = new Blob([JSON.stringify({ app: 'nid-cards', exportedAt: new Date().toISOString(), settings, progress, history }, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `nid-cards-progress-${todayKey()}.json`; a.click(); URL.revokeObjectURL(a.href);
  };
  document.getElementById('import').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!data.progress) throw new Error('bad file');
      if (!confirm('Replace current progress with the imported file?')) return;
      progress = data.progress; history = data.history || {}; if (data.settings) settings = { ...defaults(), ...data.settings };
      saveProgress(); saveHistory(); saveSettings(); applyTheme(); toast('Progress imported'); viewSettings();
    } catch { toast('Could not read that file'); }
  };
  document.getElementById('reset').onclick = () => {
    if (!confirm('Erase ALL progress, stars and history on this device?')) return;
    progress = {}; history = {}; session = null;
    saveProgress(); saveHistory(); localStorage.removeItem(K.session); toast('Progress reset');
  };
}

/* ---------- keyboard ---------- */
document.addEventListener('keydown', e => {
  if (e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase(), page = currentPage();
  if (page === 'study' && session?.cur && session.idx < session.queue.length) {
    const c = session.cur;
    if (!c.answered) {
      if (k === 'p') { togglePause(); return; }
      if (timer.pausedByUser) return;
      if (k === 's') { toggleStar(c.uid); return; }
      if (k.length === 1) {
        let i = '1234'.indexOf(k); if (i < 0) i = 'abcd'.indexOf(k);
        if (i >= 0) { e.preventDefault(); answer(c.order[i]); }
      }
    } else {
      if (k === 's') { toggleStar(c.uid); return; }
      if (k === 'enter' || k === ' ') { e.preventDefault(); rate(c.ok ? 2 : 0); return; }
      if (k.length === 1 && '1234'.includes(k)) { e.preventDefault(); rate(session.mode === 'review' && c.ok ? +k - 1 : (c.ok ? 2 : 0)); }
    }
  } else if (page === 'q') {
    if (k === 'arrowleft' || k === 'arrowright') {
      const a = document.querySelectorAll('.qnav a.btn[aria-label]')[k === 'arrowleft' ? 0 : 1];
      if (a?.getAttribute('href')) location.hash = a.getAttribute('href');
    } else if (k === ' ') { const r = document.getElementById('reveal'); if (r) { e.preventDefault(); r.click(); } }
  }
});

/* ---------- boot ---------- */
function defaults() {
  return { timer: 30, cats: Object.keys(DB.categories), levels: [...LEVELS], labels: Object.keys(LABELS), mode: 'review', sessionSize: 20, newPerSession: 15, shuffle: true, theme: 'auto' };
}
function applyTheme() { document.documentElement.dataset.theme = settings.theme; }

async function init() {
  try {
    const r = await fetch('questions.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status);
    DB = await r.json();
  } catch {
    $app.innerHTML = '<div class="empty card">Could not load questions.json. Check your connection and reload.</div>';
    return;
  }
  DB.byUid = {}; DB.byId = {};
  DB.questions.forEach(q => { DB.byUid[q.uid] = q; DB.byId[q.id] = q; });
  settings = { ...defaults(), ...store.get(K.settings, {}) };
  progress = store.get(K.progress, {});
  history = store.get(K.history, {});
  session = store.get(K.session, null);
  browseState = { q: '', cat: '', level: '', label: '', status: '', ...store.get(K.browse, {}) };
  applyTheme();
  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => { if (document.hidden && session) saveSession(); });
  window.addEventListener('pagehide', () => { if (session) saveSession(); });
  route();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
init();
