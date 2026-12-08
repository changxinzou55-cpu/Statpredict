const $ = (sel, el = document) => el.querySelector(sel);
const main = $('#main');
const STATS = ['pts', 'reb', 'ast', 'fg3m', 'stl', 'blk', 'tov'];
const LABEL = { pts: 'PTS', reb: 'REB', ast: 'AST', fg3m: '3PM', stl: 'STL', blk: 'BLK', tov: 'TO', min: 'MIN' };
const LONG = { pts: 'Points', reb: 'Rebounds', ast: 'Assists', fg3m: 'Threes made', stl: 'Steals', blk: 'Blocks', tov: 'Turnovers' };

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f1 = (v) => (v == null ? '–' : Number(v).toFixed(1));
const pct = (v, d = 0) => (v == null ? '–' : (v * 100).toFixed(d) + '%');
const signed = (v) => (v > 0 ? '+' : '') + Number(v).toFixed(1);

function img(u, w, h) {
  if (!u) return '';
  let src = u;
  const m = /^https:\/\/a\.espncdn\.com(\/i\/.+)$/.exec(u);
  if (m && w) src = `https://a.espncdn.com/combiner/i?img=${m[1]}&w=${w}&h=${h || w}`;
  return 'img?u=' + encodeURIComponent(src);
}
const logo = (t, size = 28) => (t && t.logo ? `<img class="logo" src="${img(t.logo, size * 2)}" alt="" width="${size}" height="${size}" loading="lazy">` : '');

// ---------- data: one in-memory cache, shown instantly and refreshed quietly ----------
const cache = new Map();
const FRESH_MS = 60000;
const BOOT = window.__BOOT__ || {};
let builtAt = BOOT.built_at || 0;
let footballBuiltAt = BOOT.football_built_at || 0;

async function load(path) {
  const r = await fetch('api/' + path);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).detail || msg; } catch { /* keep status text */ }
    const e = new Error(msg);
    e.status = r.status;
    throw e;
  }
  const data = await r.json();
  cache.set(path, { data, at: Date.now(), pending: null });
  if (path.startsWith('nba/day')) seedDay(data);
  return data;
}
function request(path) {
  const hit = cache.get(path);
  if (hit && hit.pending) return hit.pending;
  const pending = load(path).finally(() => { const c = cache.get(path); if (c) c.pending = null; });
  cache.set(path, { ...(hit || { at: 0 }), pending });
  return pending;
}
// Returns cached data at once when there is any; stale entries are refreshed in the background.
// Fast scoreboard updates use a small feed shared by viewers of the same slate.
const scoreSync = { key: '', hash: '', events: {}, checked: 0, stale: false, timer: 0, epoch: 0, busy: false };
const scoreStatus = document.getElementById('score-status');
function scoreScope(path, data) {
  let league, day;
  if (/^nba\/day(?:\?|$)/.test(path)) { league = 'nba'; day = data.day; }
  else if (/^nba\/game\//.test(path)) { league = 'nba'; day = data.day; }
  else if (/^football\/(league|match)\//.test(path)) {
    league = data.league;
    if (data.date) {
      const parts = new Intl.DateTimeFormat('en-US', {year:'numeric',month:'2-digit',day:'2-digit',timeZone:'America/New_York'}).formatToParts(new Date(data.date));
      const p = Object.fromEntries(parts.map(part => [part.type,part.value]));
      day = [p.year,p.month,p.day].join('-');
    }
  } else return '';
  if (day && Math.abs(Date.now() - Date.parse(day + 'T12:00Z')) > 30 * 86400000) return '';
  return league ? 'api/live-scores/' + encodeURIComponent(league) + (day ? '?day=' + encodeURIComponent(day) : '') : '';
}
function updateIndicator() {
  if (!scoreStatus) return;
  scoreStatus.hidden = !scoreSync.key;
  const time = scoreSync.checked ? new Date(scoreSync.checked * 1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}) : '';
  scoreStatus.dataset.state = scoreSync.stale ? 'stale' : time ? 'ready' : 'checking';
  scoreStatus.textContent = scoreSync.stale ? (time ? 'Feed delayed · last check ' + time : 'Score feed unavailable') : time ? 'Scores checked ' + time : 'Checking scores…';
}
function stopScores() {
  clearTimeout(scoreSync.timer);
  Object.assign(scoreSync, {key:'', hash:'', events:{}, checked:0, stale:false, busy:false, epoch:scoreSync.epoch + 1});
  updateIndicator();
}
async function pollScores() {
  if (!scoreSync.key || scoreSync.busy || document.hidden || scoreSync.hash !== location.hash) return;
  clearTimeout(scoreSync.timer);
  const epoch = scoreSync.epoch;
  const started = performance.now();
  scoreSync.busy = true;
  const abort = new AbortController(), deadline = setTimeout(() => abort.abort(), 9000);
  try {
    const r = await fetch(scoreSync.key, {cache:'no-store',signal:abort.signal});
    if (!r.ok) throw Error('score feed');
    const feed = await r.json();
    if (epoch !== scoreSync.epoch || location.hash !== scoreSync.hash) return;
    const before = JSON.stringify(scoreSync.events);
    scoreSync.stale = feed.stale;
    if (feed.checked_at) {
      scoreSync.checked = feed.checked_at;
      scoreSync.events = feed.events;
      if (JSON.stringify(feed.events) !== before) await route(true);
    }
  } catch { if (epoch === scoreSync.epoch) scoreSync.stale = true; }
  finally {
    clearTimeout(deadline);
    if (epoch === scoreSync.epoch) {
      scoreSync.busy = false;
      updateIndicator();
      const games = Object.values(scoreSync.events);
      const playing = games.some(g => g.state === 'in');
      const pending = games.some(g => g.state === 'pre');
      const interval = scoreSync.stale ? 15000 : playing ? 5000 : pending ? 12000 : 30000;
      // Count from the beginning of a poll so request time doesn't add to every refresh interval.
      scoreSync.timer = setTimeout(pollScores, Math.max(1000, interval - (performance.now() - started)));
    }
  }
}
function withScore(row, football) {
  const fresh = scoreSync.events[row.id];
  if (!fresh || (row.completed && !fresh.completed) || (row.state === 'in' && fresh.state === 'pre')) return row;
  const s = fresh.score;
  const score = s ? (football ? [s.home,s.away] : s) : fresh.state === 'pre' ? null : row.score;
  return {...row, ...fresh, score};
}
async function api(path) {
  const hash = location.hash, data = await cachedApi(path);
  if (hash !== location.hash) return data;
  if (hash && !/^#\/(?:nba\/(?:games|game)(?:[/?]|$)|football(?:[/?]|$))/.test(hash)) return data;
  const key = scoreScope(path, data);
  if (!key) return data;
  if (scoreSync.key !== key || scoreSync.hash !== hash) {
    stopScores(); scoreSync.key = key; scoreSync.hash = hash;
    // First check waits for the page's entrance animation, since a score change redraws the page.
    updateIndicator(); scoreSync.timer = setTimeout(pollScores, 800);
  }
  if (Array.isArray(data.games)) return {...data, games:data.games.map(g => withScore(g,false))};
  if (Array.isArray(data.upcoming) && Array.isArray(data.recent)) {
    const upcoming = data.upcoming.map(g => withScore(g,true));
    const recent = new Map(data.recent.map(g => [g.id,withScore(g,true)]));
    for (const g of upcoming) if (g.completed) recent.set(g.id,g);
    return {...data, upcoming:upcoming.filter(g=>!g.completed), recent:[...recent.values()].sort((a,b) => b.date.localeCompare(a.date))};
  }
  return withScore(data,path.startsWith('football/'));
}
window.addEventListener('hashchange', stopScores);
document.addEventListener('visibilitychange', () => { if (!document.hidden) pollScores(); });
window.addEventListener('online', pollScores);
function cachedApi(path) {
  const hit = cache.get(path);
  if (hit && hit.data) {
    if (!hit.pending && Date.now() - hit.at > FRESH_MS) request(path).then(() => rerender(path)).catch(() => {});
    return Promise.resolve(hit.data);
  }
  return request(path);
}
function prefetch(path) {
  const hit = cache.get(path);
  if (!(hit && (hit.data || hit.pending))) request(path).catch(() => {});
}
function seedDay(d) {
  const now = Date.now();
  cache.set('nba/day?day=' + d.day, { data: d, at: now, pending: null });
  d.games.forEach((g) => cache.set('nba/game/' + g.id, { data: g, at: now, pending: null }));
}
if (BOOT.sports) cache.set('sports', { data: BOOT.sports, at: Date.now(), pending: null });
let currentPaths = [];
function rerender(path) { if (currentPaths.includes(path)) route(true); }
function hrefToApi(href) {
  const h = (href || '').replace(/^.*#/, '');
  let m;
  if (/^\/sports(?:\?|$)/.test(h)) return 'sports';
  if ((m = /^\/sports\/([\w.-]+)\/athletes(?:\/[\w-]+)?(?:\?|$)/.exec(h))) return h.slice(1);
  if ((m = /^\/sports\/([a-z0-9-]+)(?:\?|$)/.exec(h))) {
    const day = new URLSearchParams(h.split('?')[1] || '').get('day');
    return 'sports/' + m[1] + (day ? '?day=' + encodeURIComponent(day) : '');
  }
  if ((m = /^\/nba\/game\/(\w+)/.exec(h))) return 'nba/game/' + m[1];
  if ((m = /^\/nba\/player\/(\w+)/.exec(h))) return 'nba/player/' + m[1];
  if ((m = /^\/football\/match\/(\w+)/.exec(h))) return 'football/match/' + m[1];
  if ((m = /^\/football\?league=([\w.]+)/.exec(h))) return 'football/league/' + m[1];
  if ((m = /^\/nba\/(?:games|players)\?day=([\d-]+)/.exec(h))) return 'nba/day?day=' + m[1];
  return { '/nba/games': 'nba/day', '/nba/teams': 'nba/teams', '/nba/playoffs': 'nba/playoffs', '/nba/accuracy': 'nba/accuracy', '/nba/awards': 'nba/awards', '/nba/trades': 'nba/trades', '/football': 'football/league/eng.1', '/nba/players': 'nba/players' }[h];
}
// Start loading a page as soon as the pointer or finger reaches its link.
['pointerover', 'touchstart', 'focusin'].forEach((ev) => document.addEventListener(ev, (e) => {
  const a = e.target.closest && e.target.closest('a[href^="#/"], button[data-day]');
  if (!a) return;
  const path = a.dataset.day ? 'nba/day?day=' + a.dataset.day : hrefToApi(a.getAttribute('href'));
  if (path && !path.startsWith('sports/')) prefetch(path);
}, { passive: true }));

const dayFmt = (day, opts) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
const dateTimeFmt = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const shortDate = (iso, opts = {}) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...opts });
const eventDateFmt = (event, opts = {}) => event.day
  ? dayFmt(event.day, { month: 'short', day: 'numeric', ...opts }) : shortDate(event.date, opts);
const localTipoff = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

// ---------- probability helpers (same formulas as the server) ----------
function pmf(mean, variance, kmax) {
  mean = Math.max(mean, 1e-6);
  const out = [];
  if (variance <= mean * 1.02) {
    let p = Math.exp(-mean);
    for (let k = 0; k <= kmax; k++) { out.push(p); p *= mean / (k + 1); }
  } else {
    const r = (mean * mean) / (variance - mean), q = mean / (r + mean);
    let p = Math.exp(r * Math.log(r / (r + mean)));
    for (let k = 0; k <= kmax; k++) { out.push(p); p *= ((k + r) / (k + 1)) * q; }
  }
  return out;
}
function probAtLeast(mean, variance, n) {
  if (n <= 0) return 1;
  const p = pmf(mean, variance, n - 1);
  return Math.max(0, 1 - p.reduce((a, b) => a + b, 0));
}

// ---------- shared pieces ----------
function matchupScore(game, actual, forecast, forecastLabel) {
  const showingScore = actual && (game.completed || game.state === 'in');
  const label = showingScore ? (game.completed ? 'Final score' : game.status || 'Live score') : forecastLabel;
  const primary = showingScore ? actual : forecast;
  const secondary = showingScore && forecast ? forecastLabel + ' · ' + forecast.join(' – ') : dateTimeFmt(game.date);
  return `<div class="mu-score"><div class="lbl">${esc(label)}</div>
    <div class="big">${primary ? esc(primary.join(' – ')) : '–'}</div>
    <div class="act muted">${esc(secondary)}</div></div>`;
}

function sourceNote(g) {
  if (!g.pred) return '';
  if (g.source === 'live' && g.state !== 'pre') return 'Pre-game projection.';
  if (g.source === 'live') return 'Prediction updates until tip-off as injuries and results come in.';
  if (g.source === 'locked') return `Prediction locked before tip-off (${dateTimeFmt(g.locked_at)}).`;
  return 'Back-tested: rebuilt using only games played before this one.';
}

function probBar(pHome, away, home) {
  const pa = 1 - pHome;
  return `<div class="prob">
    <div class="bar" role="img" aria-label="${esc(away)} ${pct(pa)}, ${esc(home)} ${pct(pHome)}">
      <i class="${pa >= 0.5 ? 'on' : ''}" style="width:${pa * 100}%"></i><i class="${pHome > 0.5 ? 'on' : ''}" style="width:${pHome * 100}%"></i>
    </div>
    <div class="prob-l"><span>${esc(away)} <b>${pct(pa)}</b></span><span><b>${pct(pHome)}</b> ${esc(home)}</span></div>
  </div>`;
}

function marketLine(g) {
  const m = g.market || {};
  if (m.spread == null && !m.over_under) return null;
  const parts = [];
  if (m.spread != null) parts.push(m.spread === 0 ? 'even' : `${esc(m.spread < 0 ? g.home.abbr : g.away.abbr)} by ${Math.abs(m.spread)}`);
  if (m.over_under) parts.push(`total ${m.over_under}`);
  return parts.join(', ');
}

function gameCard(g) {
  const p = g.pred, done = g.completed, live = g.state === 'in';
  const hasScore = done || live;
  const favHome = p ? p.p_home >= 0.5 : null;
  const leader = g.score && g.score.away !== g.score.home ? (g.score.home > g.score.away ? 'home' : 'away') : null;
  const row = (side) => {
    const t = g[side], isFav = favHome != null && (side === 'home') === favHome;
    const sc = g.score ? g.score[side] : null;
    return `<tr class="${(hasScore ? leader === side : isFav) ? 'fav' : ''}">
      <th scope="row"><div class="team"><span class="team-mark" aria-hidden="true"><span>${esc(t.abbr)}</span>${logo(t, 24)}</span>
        <span class="team-info"><span class="tname">${esc(t.name)}</span>${t.record ? `<span class="rec">${esc(t.record)}</span>` : ''}</span></div></th>
      ${hasScore ? `<td class="n actual-score">${sc ?? '–'}</td>` : ''}
      <td class="n ${hasScore ? 'dim' : ''}">${p ? f1(p[side + '_pts']) : '–'}</td>
    </tr>`;
  };
  let verdict = '';
  if (done && p && g.score) {
    const homeWon = g.score.home > g.score.away;
    verdict = favHome === homeWon ? '<span class="good">Winner called</span>' : '<span class="bad">Winner missed</span>';
  }
  const top = g.top ? ['away', 'home'].flatMap((s) => g.top[s].slice(0, 1).map((x) => `${esc(x.name)} ${f1(x.pts)}`)).join(' · ') : '';
  const mk = marketLine(g);
  const tipoff = g.date && new Date(g.date);
  const when = done ? '<span class="game-status final">Final</span>'
    : live ? `<span class="game-status live">Live</span>${g.status ? `<span>${esc(g.status)}</span>` : ''}`
    : tipoff && !Number.isNaN(tipoff.getTime())
      ? `<time class="when" datetime="${esc(g.date)}">${localTipoff.format(tipoff)}</time>`
      : '<span class="when">Tip-off time TBD</span>';
  return `<li><a class="game" href="#/nba/game/${g.id}">
    <div class="game-top"><div class="game-clock">${when}</div><span class="game-note">${verdict || esc(g.venue || '')}</span></div>
    <table class="sides"><thead><tr><th scope="col"><span class="skip">Team</span></th>${hasScore ? '<th scope="col">Score</th>' : ''}<th scope="col">Predicted</th></tr></thead>
      <tbody>${row('away')}${row('home')}</tbody></table>
    ${p ? probBar(p.p_home, g.away.abbr, g.home.abbr) : '<p class="muted small">No prediction for this game.</p>'}
    ${p || mk || top ? `<dl class="lines">
      ${p ? `<dt>Model</dt><dd>${esc(p.margin >= 0 ? g.home.abbr : g.away.abbr)} by ${f1(Math.abs(p.margin))}, total ${f1(p.total)}</dd>` : ''}
      ${mk ? `<dt>Betting line</dt><dd>${mk}</dd>` : ''}
      ${top ? `<dt>Top scorers</dt><dd>${top}</dd>` : ''}
    </dl>` : ''}
  </a></li>`;
}

// Keep the abbreviation visible until a team logo has loaded successfully.
main.addEventListener('load', (e) => {
  if (e.target.matches('.team-mark img')) e.target.classList.add('loaded');
}, true);

// ---------- sortable tables ----------
function sortable(table, rows, render, initial) {
  let key = initial.key, dir = initial.dir;
  const body = $('tbody', table);
  const draw = () => {
    const get = (r) => { const v = r._sort[key]; return v == null ? -Infinity : v; };
    const sorted = [...rows].sort((a, b) => {
      const x = get(a), y = get(b);
      if (typeof x === 'string' || typeof y === 'string') return dir * String(x).localeCompare(String(y));
      return dir * (x - y);
    });
    body.innerHTML = sorted.map(render).join('') || '<tr><td class="l muted" colspan="20">Nothing to show.</td></tr>';
    table.querySelectorAll('thead th[data-k]').forEach((th) => {
      if (th.dataset.k === key) th.setAttribute('aria-sort', dir < 0 ? 'descending' : 'ascending');
      else th.removeAttribute('aria-sort');
    });
  };
  table.querySelectorAll('thead th[data-k]').forEach((th) => {
    th.innerHTML = `<button type="button">${th.innerHTML}</button>`;
    $('button', th).addEventListener('click', () => {
      const k = th.dataset.k;
      if (k === key) dir = -dir; else { key = k; dir = th.dataset.asc ? 1 : -1; }
      draw();
    });
  });
  draw();
  return { setRows(r) { rows = r; draw(); } };
}

// ---------- NBA: games ----------
async function viewGames(q, token) {
  const want = q.get('day');
  const data = await api(want ? 'nba/day?day=' + encodeURIComponent(want) : 'nba/day');
  if (token !== navToken) return;
  const { day, days, games, today } = data;
  const live = games.filter((g) => !g.completed && g.state === 'in').length;
  const final = games.filter((g) => g.completed).length;
  const evaluated = games.filter((g) => g.completed && g.pred && g.score);
  const hits = evaluated.filter((g) => (g.pred.p_home >= 0.5) === (g.score.home > g.score.away)).length;
  const upcoming = games.length - final - live;
  const counts = [
    live && `${live} live`,
    upcoming && `${upcoming} upcoming`,
    final && `${final} final`,
    evaluated.length && `${hits}/${evaluated.length} winners correct`,
  ].filter(Boolean).join(' · ');
  const index = days.findIndex((d) => d.day >= day);
  const nearest = index < 0 ? days.length : index;
  const selected = days[nearest]?.day === day;
  const previous = days[nearest - 1];
  const next = days[nearest + Number(selected)];
  const start = Math.max(0, Math.min(nearest - 3, days.length - 7));
  const visibleDays = days.slice(start, start + 7);
  const active = document.activeElement;
  const restoreFocus = active?.closest('.schedule-nav') ? active.id || 'selected' : '';
  main.innerHTML = `
    <header class="schedule-head"><div>
      <p class="schedule-league">NBA schedule</p>
      <h1><time datetime="${day}">${dayFmt(day, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}</time></h1>
      <p class="schedule-zone">Schedule dates are in Eastern Time. Tip-off times are local.</p>
      <p class="schedule-counts">${counts || 'No games scheduled'}</p>
    </div><a href="#/nba/players?day=${day}" class="schedule-projections">Player projections <span aria-hidden="true">↗</span></a></header>
    <section class="schedule-nav" aria-label="NBA schedule navigation">
      <div class="schedule-toolbar">
        <div class="schedule-actions">
          <button type="button" id="previous-day" ${previous ? `data-day="${previous.day}"` : 'disabled'} aria-label="Previous game day">‹ <span>Previous</span></button>
          <button type="button" id="current-day" data-day="${today}" aria-label="Today in Eastern Time" ${today === day ? 'disabled' : ''}>Today (ET)</button>
          <button type="button" id="next-day" ${next ? `data-day="${next.day}"` : 'disabled'} aria-label="Next game day"><span>Next</span> ›</button>
        </div>
        <label for="schedule-date">Jump to date <input type="date" id="schedule-date" value="${day}"></label>
      </div>
      ${visibleDays.length ? `<div class="days" role="group" aria-label="Game dates in Eastern Time">${visibleDays.map((d) => `
      <button type="button" data-day="${d.day}" aria-pressed="${d.day === day}" title="${d.games} games">
        <span class="dow ${d.day === today ? 'today-mark' : 'muted'}">${d.day === today ? 'Today (ET)' : dayFmt(d.day, { weekday: 'short' })}</span>
        <span class="dnum">${dayFmt(d.day, { month: 'short', day: 'numeric' })}</span>
      </button>`).join('')}</div>` : ''}
    </section>
    ${games.length ? `<ul class="games">${games.map(gameCard).join('')}</ul>` : '<p class="empty">No games on this date. Choose another date to see its matchups.</p>'}
    <div class="cols" id="home-charts"></div>`;
  Promise.all([api('nba/playoffs').catch(() => null), api('nba/accuracy').catch(() => null)]).then(([po, acc]) => {
    const box = $('#home-charts');
    if (token !== navToken || !box) return;
    box.innerHTML = (po ? `<section><h2 style="margin-top:0">Who wins the title?</h2>${titleBars(po.teams, 6)}<p style="margin-top:8px"><a href="#/nba/playoffs">Playoff picture, bracket and all 30 teams</a></p></section>` : '')
      + (acc && acc.players && acc.players.length ? `<section><h2 style="margin-top:0">Top scorers: predicted against actual</h2>${scorerBars(acc.players, 6)}<p style="margin-top:8px"><a href="#/nba/accuracy">All players and prediction accuracy</a></p></section>` : '');
  });
  const nav = $('.schedule-nav', main);
  const go = (target) => {
    if (target && target !== day) location.hash = '#/nba/games?day=' + target;
  };
  nav.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-day]');
    if (b) go(b.dataset.day);
  });
  $('#schedule-date', nav).addEventListener('change', (e) => go(e.target.value));
  const strip = $('.days', nav);
  const cur = strip && $('button[aria-pressed="true"]', strip);
  if (cur) strip.scrollLeft = cur.offsetLeft - (strip.clientWidth - cur.offsetWidth) / 2;
  if (restoreFocus) {
    const target = restoreFocus === 'selected' ? cur : document.getElementById(restoreFocus);
    (target && !target.disabled ? target : cur || $('#schedule-date', nav)).focus({ preventScroll: true });
  }
}

// ---------- NBA: game detail ----------
function statCell(s, done, dnp) {
  if (done) {
    if (dnp) return '<td>–</td>';
    return `<td><span class="main">${s.a}</span><span class="sub">${f1(s.p)}</span></td>`;
  }
  return `<td><span class="main">${f1(s.p)}</span><span class="sub">${s.lo}–${s.hi}</span></td>`;
}

function boxTable(team, lines, done) {
  const shown = lines.filter((l) => l.min >= 1 || l.played);
  const rows = shown.map((l) => {
    const dnp = done && !l.played;
    const flag = l.flag === 'questionable' ? '<span class="tag">Questionable</span>' : l.flag === 'returning' ? '<span class="tag">Returning</span>' : '';
    return `<tr class="${dnp ? 'dnp' : ''}">
      <th scope="row" class="sticky"><a href="#/nba/player/${l.pid}">${esc(l.name)}</a> <span class="muted small">${esc(l.pos || '')}</span>${done ? '' : flag}${dnp ? '<span class="sub">Did not play</span>' : ''}</th>
      <td>${done ? `<span class="main">${dnp ? '–' : f1(l.act_min)}</span><span class="sub">${f1(l.min)}</span>` : `<span class="main">${f1(l.min)}</span>`}</td>
      ${STATS.map((k) => statCell(l.stats[k], done, dnp)).join('')}
    </tr>`;
  }).join('');
  const tot = (k) => shown.reduce((a, l) => a + l.stats[k].p, 0);
  const act = (k) => shown.reduce((a, l) => a + (l.played ? l.stats[k].a : 0), 0);
  return `<h2>${esc(team.name)}</h2>
  <div class="scroll"><table class="t">
    <caption class="skip">${esc(team.name)} player ${done ? 'results against projections' : 'projections'}</caption>
    <thead><tr><th scope="col" class="sticky">Player</th><th scope="col">MIN</th>${STATS.map((k) => `<th scope="col"><abbr title="${LONG[k]}">${LABEL[k]}</abbr></th>`).join('')}</tr></thead>
    <tbody>${rows}
      <tr class="total"><th scope="row" class="sticky">Team</th><td></td>${STATS.map((k) => (done
        ? `<td><span class="main">${act(k)}</span><span class="sub">${f1(tot(k))}</span></td>` : `<td>${f1(tot(k))}</td>`)).join('')}</tr>
    </tbody></table></div>`;
}

async function viewGame(id, token) {
  const g = await api('nba/game/' + id);
  if (token !== navToken) return;
  const p = g.pred, d = g.detail, done = g.completed;
  const boxReady = done && d && ['away', 'home'].every(side => d.players[side].some(line => line.played));
  const favHome = p && p.p_home >= 0.5;
  const fav = p ? (favHome ? g.home : g.away) : null;
  const rest = (n) => (n == null ? 'season opener' : n === 0 ? 'second night of a back-to-back' : `${n} day${n > 1 ? 's' : ''} of rest`);
  const outList = (side) => {
    const rows = (d && d.out[side]) || [];
    if (!rows.length) return '<span class="muted">No one listed</span>';
    return '<ul class="plain">' + rows.map((r) => `<li><a href="#/nba/player/${r.pid}">${esc(r.name)}</a> – ${r.out ? 'out' : 'questionable'}${r.kind ? `, ${esc(r.kind.toLowerCase())}` : ''}</li>`).join('') + '</ul>';
  };
  const softest = (side) => {
    const f = d.opp_factors[side];
    const k = ['pts', 'reb', 'ast', 'fg3m'].sort((a, b) => Math.abs(f[b] - 1) - Math.abs(f[a] - 1))[0];
    const diff = (f[k] - 1) * 100;
    return `${esc(g[side].abbr)} allow ${Math.abs(diff).toFixed(0)}% ${diff >= 0 ? 'more' : 'fewer'} ${LONG[k].toLowerCase()} than average`;
  };
  const mk = marketLine(g);
  main.innerHTML = `
    <a class="crumb" href="#/nba/games?day=${g.day}">← ${dayFmt(g.day, { weekday: 'long', month: 'short', day: 'numeric' })}</a>
    <h1 class="skip">${esc(g.away.name)} at ${esc(g.home.name)}</h1>
    <section class="matchup" aria-label="Matchup">
      <div class="mu-grid">
        <div class="mu-team">${logo(g.away, 56)}<span class="nm">${esc(g.away.name)}</span><span class="muted small">${esc(g.away.record || '')} · away</span></div>
        ${matchupScore(g, g.score && [g.score.away, g.score.home], p && [Math.round(p.away_pts), Math.round(p.home_pts)], 'Predicted score')}
        <div class="mu-team">${logo(g.home, 56)}<span class="nm">${esc(g.home.name)}</span><span class="muted small">${esc(g.home.record || '')} · home</span></div>
      </div>
      ${p ? probBar(p.p_home, g.away.name, g.home.name) : ''}
      ${p && d ? `<dl class="facts">
        <div><dt>Model pick</dt><dd><b>${esc(fav.name)}</b> by ${f1(Math.abs(p.margin))} (${pct(Math.max(p.p_home, 1 - p.p_home))}), total ${f1(p.total)}</dd></div>
        ${mk ? `<div><dt>Betting line</dt><dd>${mk}</dd></div>` : ''}
        ${p.line_used ? `<div><dt>Stats model alone</dt><dd>${esc(p.model_margin >= 0 ? g.home.abbr : g.away.abbr)} by ${f1(Math.abs(p.model_margin))}</dd></div>` : ''}
        <div><dt>Rest</dt><dd>${esc(g.away.abbr)}: ${rest(d.rest.away)}<br>${esc(g.home.abbr)}: ${rest(d.rest.home)}</dd></div>
        <div><dt>Defence</dt><dd>${softest('away')}<br>${softest('home')}</dd></div>
        ${!done ? `<div class="wide"><dt>${esc(g.away.abbr)} injuries</dt><dd>${outList('away')}</dd></div><div class="wide"><dt>${esc(g.home.abbr)} injuries</dt><dd>${outList('home')}</dd></div>` : ''}
      </dl>` : ''}
    </section>
    <p class="muted small" style="margin-top:8px">${sourceNote(g)} ${boxReady ? 'Each cell shows the actual figure with the projection beneath it.' : done ? 'Final score received. Player results are pending.' : 'Each cell shows the projection with the likely range (8 in 10 games) beneath it.'}</p>
    ${d ? boxTable(g.away, d.players.away, boxReady) + boxTable(g.home, d.players.home, boxReady) : '<p class="empty">No player projections for this game.</p>'}`;
}

// ---------- NBA: players (daily projections + search) ----------
async function viewPlayers(q, token) {
  const want = q.get('day');
  const [meta, idx] = await Promise.all([api(want ? 'nba/day?day=' + encodeURIComponent(want) : 'nba/day'), api('nba/players')]);
  if (token !== navToken) return;
  const day = meta.day;
  const data = { players: [] };
  meta.games.forEach((g) => {
    if (!g.detail) return;
    [['home', 'away'], ['away', 'home']].forEach(([side, other]) => g.detail.players[side].forEach((l) => {
      if (l.min >= 1) data.players.push({ ...l, game_id: g.id, team: g[side].abbr, opp: g[other].abbr, home: side === 'home' });
    }));
  });
  const withGames = meta.days.filter((d) => d.day >= meta.today).slice(0, 8);
  if (!withGames.some((d) => d.day === day)) withGames.unshift({ day });
  const anyActual = data.players.some((p) => p.played != null);
  const rows = data.players.map((p) => ({
    ...p,
    _sort: { name: p.name, team: p.team, min: p.min, ...Object.fromEntries(STATS.map((k) => [k, p.stats[k].p])), pra: p.stats.pts.p + p.stats.reb.p + p.stats.ast.p },
  }));
  const teams = [...new Set(rows.map((r) => r.team))].sort();
  main.innerHTML = `
    <div class="head"><div><h1>Player projections</h1><p class="muted">${dayFmt(day, { weekday: 'long', month: 'long', day: 'numeric' })} · ${rows.length} players${anyActual ? ' · games already played show the pre-game projection' : ''}</p></div></div>
    <div class="controls">
      <label class="f">Date<select id="day">${withGames.map((d) => `<option value="${d.day}" ${d.day === day ? 'selected' : ''}>${d.day === meta.today ? 'Today, ' : ''}${dayFmt(d.day, { weekday: 'short', month: 'short', day: 'numeric' })}</option>`).join('')}</select></label>
      <label class="f">Team<select id="team"><option value="">All teams</option>${teams.map((t) => `<option>${esc(t)}</option>`).join('')}</select></label>
      <label class="f">Find any player<input type="search" id="find" placeholder="Type a name" autocomplete="off"></label>
    </div>
    <ul class="results" id="results" hidden></ul>
    <div class="scroll"><table class="t" id="proj">
      <caption class="skip">Projected stat lines, sortable by column</caption>
      <thead><tr><th scope="col" data-k="name" data-asc="1" class="sticky">Player</th><th scope="col" data-k="team" data-asc="1" class="l hide-sm">Game</th>
        <th scope="col" data-k="min">MIN</th>${STATS.map((k) => `<th scope="col" data-k="${k}"><abbr title="${LONG[k]}">${LABEL[k]}</abbr></th>`).join('')}
        <th scope="col" data-k="pra"><abbr title="Points + rebounds + assists">PRA</abbr></th></tr></thead>
      <tbody></tbody></table></div>
    <p class="muted small" style="margin-top:8px">The small figures are the likely range: about 8 in 10 games land inside it. Select a column heading to sort.</p>`;
  const render = (p) => `<tr>
    <th scope="row" class="sticky"><a href="#/nba/player/${p.pid}">${esc(p.name)}</a> <span class="muted small">${esc(p.pos || '')}</span>${p.flag === 'questionable' ? '<span class="tag">Q</span>' : ''}<span class="sub show-sm">${esc(p.team)} ${p.home ? 'vs' : '@'} ${esc(p.opp)}</span></th>
    <td class="l hide-sm"><a href="#/nba/game/${p.game_id}">${esc(p.team)} ${p.home ? 'vs' : '@'} ${esc(p.opp)}</a></td>
    <td>${f1(p.min)}</td>
    ${STATS.map((k) => `<td><span class="main">${f1(p.stats[k].p)}</span><span class="sub">${p.stats[k].lo}–${p.stats[k].hi}</span></td>`).join('')}
    <td>${f1(p._sort.pra)}</td></tr>`;
  const tbl = sortable($('#proj'), rows, render, { key: 'pts', dir: -1 });
  currentPaths.push('nba/players');
  $('#day').addEventListener('change', (e) => { location.hash = '#/nba/players?day=' + e.target.value; });
  $('#team').addEventListener('change', (e) => tbl.setRows(e.target.value ? rows.filter((r) => r.team === e.target.value) : rows));
  const res = $('#results');
  $('#find').addEventListener('input', (e) => {
    const s = e.target.value.trim().toLowerCase();
    if (s.length < 2) { res.hidden = true; return; }
    const hits = idx.players.filter((p) => (p.name || '').toLowerCase().includes(s)).slice(0, 12);
    res.hidden = false;
    res.innerHTML = hits.length ? hits.map((p) => `<li><a href="#/nba/player/${p.id}"><span>${esc(p.name)}</span><span class="muted">${esc(p.team || 'No team')} · ${esc(p.pos || '')}</span></a></li>`).join('')
      : '<li><a><span class="muted">No player matches that name.</span></a></li>';
  });
}

// ---------- NBA: player detail ----------
function historyChart(log, stat, averageLine, count, options = {}) {
  const games = log.filter((r) => r.played && Number.isFinite(r.stats[stat])).slice(0, count).reverse();
  if (!games.length) return '<p class="muted">No completed games with this statistic.</p>';
  const label = options.label || LONG[stat];
  const unit = options.label ? '' : ' ' + LABEL[stat];
  const narrow = window.innerWidth < 560;
  const L = options.label ? 45 : 31, R = 18, T = 16, B = 30, H = 232;
  const minWidth = L + R + 27 * (games.length - 1);
  const W = narrow ? Math.max(360, minWidth) : 760;
  const peak = Math.max(4, averageLine ?? 0, ...games.map((r) => Math.max(r.stats[stat], r.proj?.[stat] ?? 0)));
  const floor = Math.min(0, averageLine ?? 0, ...games.map((r) => r.stats[stat]));
  const step = options.label ? Math.max(1, Math.ceil((peak - floor) / 6)) : peak >= 40 ? 10 : peak >= 15 ? 5 : peak >= 6 ? 2 : 1;
  const max = Math.ceil((peak + step / 2) / step) * step, min = Math.floor(floor / step) * step;
  const x = (i) => games.length === 1 ? (W + L - R) / 2 : L + i * (W - L - R) / (games.length - 1);
  const y = (value) => options.invert ? T + (H - T - B) * (value - min) / (max - min)
    : T + (H - T - B) * (max - value) / (max - min);
  const every = Math.max(1, Math.ceil((games.length - 1) / (narrow ? 4 : 7)));
  const gameLabel = (r) => `${eventDateFmt(r)} ${options.label ? '·' : r.home ? 'vs' : 'at'} ${r.opp || 'opponent'}`;
  const grid = Array.from({ length: (max - min) / step + 1 }, (_, i) => {
    const v = min + i * step;
    return `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  }).join('');
  const series = games.map((r, i) => `${x(i)},${y(r.stats[stat])}`).join(' ');
  const points = games.map((r, i) => {
    const value = r.stats[stat], projected = r.proj?.[stat], cx = x(i);
    const caption = `${gameLabel(r)}, ${value} ${label.toLowerCase()}${projected == null ? '' : `, projected ${f1(projected)}`}`;
    const date = eventDateFmt(r, { month: 'numeric' });
    const showDate = i === 0 || i === games.length - 1 || (i % every === 0 && i < games.length - 2);
    const point = `<title>${esc(caption)}</title>
      <circle class="history-hit" cx="${cx}" cy="${y(value)}" r="9"/><circle class="history-point" cx="${cx}" cy="${y(value)}" r="3.5"/>
      <text class="history-value" x="${cx}" y="${y(value) - 9}" text-anchor="middle" aria-hidden="true">${value}</text>`;
    return `<g>
      ${projected == null ? '' : `<line class="history-projection" x1="${cx - 4}" x2="${cx + 4}" y1="${y(projected)}" y2="${y(projected)}"/>`}
      ${options.label ? `<g role="img" aria-label="${esc(caption)}">${point}</g>`
        : `<a href="#/nba/game/${esc(r.game_id)}" aria-label="${esc(caption)}">${point}</a>`}
      ${showDate ? `<text x="${cx}" y="${H - 7}" text-anchor="middle">${date}</text>` : ''}</g>`;
  }).join('');
  const latest = games[games.length - 1];
  const average = games.reduce((sum, r) => sum + r.stats[stat], 0) / games.length;
  return `<div class="history-summary"><div><strong>${f1(average)}${unit}</strong><span class="muted"> average over ${games.length} ${options.label ? 'events' : 'games'}</span></div>
    <span class="muted">Latest · ${esc(gameLabel(latest))} · <b>${latest.stats[stat]}${unit}</b></span></div>
    <div class="history-scroll"><svg viewBox="0 0 ${W} ${H}" style="min-width:${minWidth}px" role="group" aria-label="${esc(label)} by event">${grid}
      ${averageLine == null ? '' : `<line class="avg" x1="${L}" x2="${W - R}" y1="${y(averageLine)}" y2="${y(averageLine)}"/>`}
      ${games.length > 1 ? `<polyline class="history-line" pathLength="1" points="${series}"/>` : ''}${points}</svg></div>
    <div class="legend"><span><i></i>Actual</span>
      ${games.some((r) => r.proj?.[stat] != null) ? '<span><i class="history-projection-key"></i>Pre-game projection</span>' : ''}
      ${averageLine == null ? '' : `<span><i class="a"></i>${options.label ? 'Log average' : 'Season average'} · ${f1(averageLine)}</span>`}</div>`;
}

// Whole season: what was projected before each game against what the player did, with the likely range.
function compareChart(rows, i, stat) {
  const narrow = window.innerWidth < 560;
  const W = narrow ? 380 : 720, H = 230, L = 30, B = 22, T = 12, R = 10;
  const max = Math.max(4, ...rows.map((r) => Math.max(r.act[i], r.hi[i], r.proj[i]))) * 1.08;
  const x = (k) => (rows.length === 1 ? (L + W - R) / 2 : L + 6 + k * (W - L - R - 12) / (rows.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const step = max > 40 ? 10 : max > 16 ? 5 : max > 8 ? 2 : 1;
  let grid = '';
  for (let v = 0; v <= max; v += step) grid += `<line class="grid" x1="${L}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 5}" y="${y(v) + 3}" text-anchor="end">${v}</text>`;
  const pts = (f) => rows.map((r, k) => `${x(k).toFixed(1)},${y(f(r)).toFixed(1)}`);
  const band = [...pts((r) => r.hi[i]), ...pts((r) => r.lo[i]).reverse()].join(' ');
  const every = Math.ceil(rows.length / (narrow ? 6 : 12));
  const marks = rows.map((r, k) => `<g><title>${shortDate(r.day + 'T12:00:00Z')} ${r.home ? 'vs' : '@'} ${r.opp}: predicted ${r.proj[i]}, actual ${r.act[i]}</title>
    <circle class="act-dot ${r.act[i] < r.lo[i] || r.act[i] > r.hi[i] ? 'out' : ''}" cx="${x(k)}" cy="${y(r.act[i])}" r="3.5"/>
    ${k % every === 0 ? `<text x="${x(k)}" y="${H - 6}" text-anchor="middle">${new Date(r.day + 'T12:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC', month: 'numeric', day: 'numeric' })}</text>` : ''}</g>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${LONG[stat]}: predicted and actual in each of ${rows.length} games this season">${grid}
    ${rows.length > 1 ? `<polygon class="band" points="${band}"/><polyline class="act-line" points="${pts((r) => r.act[i]).join(' ')}"/><polyline class="proj-line" points="${pts((r) => r.proj[i]).join(' ')}"/>` : ''}${marks}</svg>
    <div class="legend"><span><i class="b"></i>Actual</span><span><i></i>Predicted before the game</span><span><i class="band"></i>Likely range</span><span><i class="dot"></i>Outside the range</span></div>`;
}
function compareBlock(rows, stat) {
  const i = STATS.indexOf(stat), n = rows.length;
  if (!n) return '<p class="muted">No finished games with a prediction yet this season.</p>';
  const mean = (f) => rows.reduce((t, r) => t + f(r), 0) / n;
  const pred = mean((r) => r.proj[i]), act = mean((r) => r.act[i]), miss = mean((r) => Math.abs(r.proj[i] - r.act[i]));
  const inside = rows.filter((r) => r.act[i] >= r.lo[i] && r.act[i] <= r.hi[i]).length;
  return `<div class="tiles">
      <div class="tile"><div class="k">Games compared</div><div class="v">${n}</div><div class="s">this season</div></div>
      <div class="tile"><div class="k">Predicted average</div><div class="v">${pred.toFixed(1)}</div><div class="s">${LONG[stat].toLowerCase()} per game</div></div>
      <div class="tile"><div class="k">Actual average</div><div class="v">${act.toFixed(1)}</div><div class="s">${signed(act - pred)} against prediction</div></div>
      <div class="tile"><div class="k">Average miss</div><div class="v">${miss.toFixed(1)}</div><div class="s">per game, either way</div></div>
      <div class="tile"><div class="k">Inside the range</div><div class="v">${inside} of ${n}</div><div class="s">aim is about 8 in 10</div></div>
    </div>
    <div class="chart">${compareChart(rows, i, stat)}</div>
    <div class="scroll" style="margin-top:12px;max-height:420px;overflow-y:auto"><table class="t wrap-sm"><caption class="skip">${LONG[stat]}: predicted against actual, game by game</caption>
      <thead><tr><th scope="col">Date</th><th scope="col" class="l">Opponent</th><th scope="col">Predicted</th><th scope="col" class="hide-sm">Likely range</th><th scope="col">Actual</th><th scope="col"><abbr title="Actual minus predicted">Diff</abbr></th></tr></thead>
      <tbody>${[...rows].reverse().map((r) => { const d = r.act[i] - r.proj[i], out = r.act[i] < r.lo[i] || r.act[i] > r.hi[i];
        return `<tr><th scope="row"><a href="#/nba/game/${r.game_id}">${shortDate(r.day + 'T12:00:00Z')}</a></th><td class="l">${r.home ? 'vs' : '@'} ${esc(r.opp || '')}</td><td>${f1(r.proj[i])}</td><td class="hide-sm">${r.lo[i]}–${r.hi[i]}</td><td class="main">${r.act[i]}</td><td class="${out ? 'warn' : ''}">${signed(d)}${out ? ' <span class="small hide-sm">outside</span>' : ''}</td></tr>`; }).join('')}</tbody></table></div>
    <p class="muted small" style="margin-top:8px">${rows.some((r) => r.locked) ? 'Games where a prediction was frozen before tip-off use that one. The others' : 'Predictions'} are rebuilt from earlier games only, knowing who was in uniform.</p>`;
}

const COURT_BREAK = (Math.sqrt(23.75 ** 2 - 22 ** 2) + 5.25) * 10;
const THREE_ARC = `M30 ${COURT_BREAK} A237.5 237.5 0 0 0 470 ${COURT_BREAK}`;
const PAINT = 'M170 0 H330 V190 H170 Z';
const RIM = 'M210 52.5 A40 40 0 1 0 290 52.5 A40 40 0 1 0 210 52.5 Z';
const SHOT_REGIONS = {
  above3: { path: `${THREE_ARC} H500 V470 H0 V${COURT_BREAK} Z`, x: 250, y: 352, label: 'Above the break' },
  corner3: { path: `M0 0 H30 V${COURT_BREAK} H0 Z M470 0 H500 V${COURT_BREAK} H470 Z`, x: 94, y: 55, label: 'Corners' },
  mid: { path: `${THREE_ARC} V0 H30 Z ${PAINT}`, x: 250, y: 236, label: 'Mid-range' },
  paint: { path: `${PAINT} ${RIM}`, x: 250, y: 127, label: 'Paint' },
  rim: { path: RIM, x: 250, y: 49, label: 'At rim' },
};

function shotTone(p) {
  if (p == null) return 'empty';
  if (p < 0.30) return 'low';
  if (p < 0.40) return 'fair';
  if (p < 0.50) return 'mid';
  return p < 0.60 ? 'high' : 'top';
}

function shotHeatmap(zones) {
  const byZone = new Map(zones.map((z) => [z.zone, z]));
  const regions = Object.entries(SHOT_REGIONS).map(([id, region]) => {
    const zone = byZone.get(id);
    return `<path class="shot-region tone-${zone ? shotTone(zone.pct) : 'off'}" data-court-zone="${id}" d="${region.path}" fill-rule="evenodd">
      ${zone ? `<title>${esc(zone.label)} · ${zone.att ? `${pct(zone.pct, 1)} (${zone.made}/${zone.att})` : 'No recorded attempts'}</title>` : ''}</path>`;
  }).join('');
  const labels = zones.map((z) => {
    const r = SHOT_REGIONS[z.zone];
    if (!r) return '';
    return `<g class="shot-map-label" text-anchor="middle">
      ${z.zone === 'corner3' ? '<path d="M19 43 H49" class="shot-corner-guide"/>' : ''}
      <rect x="${r.x - 51}" y="${r.y - 26}" width="102" height="51" rx="7"/>
      <text x="${r.x}" y="${r.y - 6}">${r.label}</text>
      <text class="shot-map-pct" x="${r.x}" y="${r.y + 17}">${pct(z.pct, 1)}</text></g>`;
  }).join('');
  return { regions, labels };
}

function shotChart(sh, value, mode) {
  if (!sh) return '<p class="muted">No shooting data available.</p>';
  const shots = sh.shots.filter((s) => !value || s[3] === value);
  const zones = sh.zones.filter((z) => !value || z.value === value);
  const mappedMade = shots.reduce((sum, shot) => sum + shot[2], 0);
  const box = sh.box_score?.[value || 'all'];
  const useBox = box && box[1] > 0;
  const [made, attempted] = useBox ? box : [mappedMade, shots.length];
  const summary = attempted
    ? `<p><strong>${pct(made / attempted, 1)}</strong> · ${made} made on ${attempted} attempts${useBox ? '' : ' with recorded locations'}</p>`
    : '';
  if (!shots.length) return `${summary}<p class="muted">${attempted ? 'Shot locations are unavailable for these attempts.' : 'No attempts recorded for this selection.'}</p>`;

  // ESPN coordinates are in feet with the hoop at (25, 0) and the baseline at y = -5.25.
  const X = (x) => x * 10, Y = (y) => (y + 5.25) * 10;
  const court = `<rect class="ln" x="0" y="0" width="500" height="470"/>
    <rect class="ln" x="170" y="0" width="160" height="190"/>
    <path class="ln" d="M190 190 A60 60 0 0 0 310 190"/>
    <path class="ln" d="M30 0 V${COURT_BREAK} ${THREE_ARC} V0"/>
    <path class="ln" d="M210 ${Y(0)} A40 40 0 0 0 290 ${Y(0)}"/>
    <line class="ln" x1="220" x2="280" y1="40" y2="40"/><circle class="ln" cx="250" cy="${Y(0)}" r="7.5"/>`;
  const visible = shots.filter(([x, y]) => x >= 0 && x <= 50 && y >= -5.25 && y <= 41.75);
  const locations = mode === 'locations';
  const { regions, labels } = shotHeatmap(zones);
  const dots = locations ? visible.sort((a, b) => a[2] - b[2]).map(([x, y, m]) => m
    ? `<circle class="mk" cx="${X(x)}" cy="${Y(y)}" r="4"/>`
    : `<path class="ms" d="M${X(x) - 3.4} ${Y(y) - 3.4}l6.8 6.8m0-6.8l-6.8 6.8"/>`).join('') : '';
  const hasLeague = zones.some((z) => z.league != null);
  const rows = zones.map((z) => {
    const diff = z.pct != null && z.league != null && z.att >= 8 ? z.pct - z.league : null;
    return `<tr><th scope="row" class="l"><button type="button" class="shot-zone-button" data-zone="${esc(z.zone)}" aria-pressed="false"><i class="tone-${shotTone(z.pct)}" aria-hidden="true"></i>${esc(z.label)}</button></th><td>${z.made}/${z.att}</td><td class="main">${pct(z.pct, 1)}</td>
      ${hasLeague ? `<td>${pct(z.league, 1)}</td><td class="${diff == null ? 'muted' : diff > 0.02 ? 'good' : diff < -0.02 ? 'bad' : ''}">${diff == null ? '–' : signed(diff * 100)}</td>` : ''}
      <td class="hide-sm">${pct(z.att / shots.length)}</td><td class="hide-sm">${z.pct == null ? '–' : (z.pct * z.value).toFixed(2)}</td></tr>`;
  }).join('');
  const coverage = !useBox || shots.length > attempted ? `${shots.length} attempts with recorded locations` : `${shots.length} of ${attempted} attempts have recorded locations`;
  const legend = locations ? '<span><i class="dot"></i>Made</span><span><b class="x">×</b> Missed</span>' :
    [['low', '<30%'], ['fair', '30–<40%'], ['mid', '40–<50%'], ['high', '50–<60%'], ['top', '60%+'], ['empty', 'No attempts']]
      .map(([tone, name]) => `<span><i class="tone-${tone}"></i>${esc(name)}</span>`).join('');
  return `<div class="cols shotwrap">
    <div class="chart court ${locations ? 'shot-locations' : 'shot-heatmap'}"><svg viewBox="-4 -4 508 478" role="img" aria-label="${locations ? `Shot chart with ${visible.length} attempts in the offensive half` : 'Half-court field-goal percentage by zone. Select a zone from the table for details.'}">${regions}<g class="shot-court-lines">${court}</g>${dots}${locations ? '' : labels}</svg>
      <div class="legend shot-legend">${legend}</div></div>
    <div class="shot-stats"><div class="shot-detail" aria-live="polite"></div><div class="scroll"><table class="t wrap-sm"><caption class="skip">Field-goal accuracy by court zone</caption>
      <thead><tr><th scope="col">Zone</th><th scope="col">Made/Att</th><th scope="col">FG%</th>${hasLeague ? '<th scope="col">League</th><th scope="col">+/-</th>' : ''}
      <th scope="col" class="hide-sm"><abbr title="Share of the displayed shot selection taken here">Share</abbr></th><th scope="col" class="hide-sm"><abbr title="Points per shot">PPS</abbr></th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      <p class="shot-note muted small">ESPN shot locations · ${coverage}.${visible.length < shots.length ? ` ${shots.length - visible.length} outside the offensive half are included in the table.` : ''}
      ${hasLeague ? 'League difference is shown in percentage points from 8 attempts in a zone.' : ''}</p></div>
  </div>`;
}

function bindShotChart(shooting, filters, animate) {
  const chart = $('#shot-chart'), type = $('#shot-type'), mode = $('#shot-mode');
  type.value = filters.type;
  const selectZone = (id) => {
    const zone = shooting?.zones.find((z) => z.zone === id && (type.value === '0' || z.value === Number(type.value)));
    chart.dataset.zone = zone?.zone || '';
    chart.querySelectorAll('[data-court-zone]').forEach((path) => path.classList.toggle('selected', path.dataset.courtZone === zone?.zone));
    chart.querySelectorAll('[data-zone]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.zone === zone?.zone)));
    const detail = $('.shot-detail', chart);
    if (!detail) return;
    const selectedType = Number(type.value);
    const shots = shooting.shots.filter((s) => !selectedType || s[3] === selectedType);
    const box = shooting.box_score?.[selectedType || 'all'];
    const [made, att] = zone ? [zone.made, zone.att] : box?.[1] ? box : [shots.reduce((sum, s) => sum + s[2], 0), shots.length];
    detail.innerHTML = `<div><span>${esc(zone?.label || type.selectedOptions[0].textContent)}</span>
      <strong>${att ? pct(made / att, 1) : '–'}</strong></div><p>${att ? `${made} made / ${att} attempts` : 'No recorded attempts'}${!zone && !box?.[1] && att ? ' with locations' : ''}</p>`;
  };
  const draw = (motion) => {
    const zone = chart.dataset.zone;
    chart.innerHTML = `<div class="${motion ? 'player-chart-enter' : ''}">${shotChart(shooting, Number(type.value), chart.dataset.mode)}</div>`;
    mode.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === chart.dataset.mode)));
    selectZone(zone);
  };
  chart.dataset.zone = filters.zone;
  chart.dataset.mode = filters.mode;
  type.addEventListener('change', () => draw(true));
  mode.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-mode]');
    if (!button || button.dataset.mode === chart.dataset.mode) return;
    chart.dataset.mode = button.dataset.mode;
    draw(true);
  });
  chart.addEventListener('click', (event) => {
    const target = event.target.closest('[data-zone], [data-court-zone]:not(.tone-off)');
    if (!target) return;
    const zone = target.dataset.zone || target.dataset.courtZone;
    selectZone(chart.dataset.zone === zone ? '' : zone);
  });
  draw(animate);
}

async function viewPlayer(id, token) {
  const p = await api('nba/player/' + id);
  if (token !== navToken) return;
  const previousChart = $('.phead[data-player]', main)?.dataset.player === id ? $('#shot-chart', main) : null;
  const shotFilters = {
    type: previousChart ? $('#shot-type').value : '0',
    mode: previousChart?.dataset.mode || 'zones',
    zone: previousChart?.dataset.zone || '',
  };
  const previousTrend = previousChart ? { stat: $('#trend-stat').value, count: $('#trend-games').value } : null;
  const a = p.averages, nx = p.next, line = nx && nx.line;
  const headshot = p.headshot || (/^\d+$/.test(id) ? `https://a.espncdn.com/i/headshots/nba/players/full/${id}.png` : '');
  const initials = (p.name || '').split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join('');
  const trend = p.trend;
  const seasonLabel = trend.season ? `${trend.season - 1}–${String(trend.season).slice(-2)}` : '';
  const team = p.team;
  const teamColor = /^#?[0-9a-f]{6}$/i.test(team?.color) ? '#' + team.color.replace(/^#/, '') : '';
  const bits = [p.team && p.team.name, p.pos, p.jersey && '#' + p.jersey, p.height, p.age && p.age + ' yrs'].filter(Boolean).map(esc).join(' · ');
  const avgRow = (label, r) => (r ? `<tr><th scope="row">${label}</th><td>${r.gp}</td><td>${f1(r.min)}</td>${STATS.map((k) => `<td>${f1(r[k])}</td>`).join('')}</tr>` : '');
  let nextHtml = '<p class="notice">No upcoming game in the next week for this player\'s team.</p>';
  if (nx) {
    const g = nx.game;
    const where = `${nx.home ? 'vs' : 'at'} ${esc(nx.opp.name)}, ${dateTimeFmt(g.date)}`;
    if (line) {
      const of = nx.opp_factors;
      const notes = [];
      const dp = (of.pts - 1) * 100;
      if (Math.abs(dp) >= 1.5) notes.push(`${esc(nx.opp.abbr)} allow ${Math.abs(dp).toFixed(0)}% ${dp > 0 ? 'more' : 'fewer'} points than average`);
      notes.push(nx.home ? 'home game' : 'road game');
      if (nx.rest === 0) notes.push('second night of a back-to-back');
      if (line.flag === 'questionable') notes.push('listed as questionable, so minutes are uncertain');
      if (line.flag === 'returning') notes.push('coming back from an absence, so minutes are reduced');
      nextHtml = `<p>${where} · <a href="#/nba/game/${g.id}">open game</a><br><span class="muted">${notes.join(' · ')}</span></p>
        <div class="tiles">
          <div class="tile"><div class="k">Minutes</div><div class="v">${f1(line.min)}</div><div class="s">season ${a.season ? f1(a.season.min) : '–'}</div></div>
          ${STATS.map((k) => `<div class="tile"><div class="k">${LONG[k]}</div><div class="v">${f1(line.stats[k].p)}</div><div class="s">range ${line.stats[k].lo}–${line.stats[k].hi} · avg ${f1(line.avg[k])}</div></div>`).join('')}
        </div>
        <div class="calc">
          <label class="f">Stat<select id="c-stat">${STATS.map((k) => `<option value="${k}">${LONG[k]}</option>`).join('')}</select></label>
          <label class="f">Line<input type="number" id="c-line" step="0.5" min="0" inputmode="decimal"></label>
          <div><div class="muted small">Chance of going over</div><output id="c-out" for="c-stat c-line">–</output></div>
        </div>`;
    } else {
      const why = p.injury ? `listed as ${esc(p.injury.status.toLowerCase())}` : 'not expected to play';
      nextHtml = `<p>${where} · <a href="#/nba/game/${g.id}">open game</a></p><p class="notice">No projection: ${why}.</p>`;
    }
  }
  main.innerHTML = `
    <a class="crumb" href="#/nba/players">← Player projections</a>
    <div class="phead${previousChart ? '' : ' player-chart-enter'}" data-player="${esc(id)}" ${teamColor ? `style="--team-color:${teamColor}"` : ''}>
      ${team?.logo ? `<img class="player-team-crest" src="${img(team.logo, 360)}" width="180" height="180" alt="">` : ''}
      <div class="player-portrait"><span aria-hidden="true">${esc(initials)}</span>
        ${headshot ? `<img id="player-photo" alt="${esc(p.name)}" width="184" height="135" decoding="async">` : ''}</div>
      <div class="player-identity"><h1>${esc(p.name)}</h1>${bits ? `<p>${bits}</p>` : ''}</div>
    </div>
    ${p.injury ? `<p class="notice"><b>${esc(p.injury.status)}</b>${p.injury.kind ? ` (${esc(p.injury.kind.toLowerCase())})` : ''}. ${esc(p.injury.comment || '')}</p>` : ''}
    <section aria-labelledby="player-shooting-title">
      <h2 id="player-shooting-title">Shooting by court zone</h2>
      <div class="controls">
        <div id="shot-mode" class="shot-mode" role="group" aria-label="Shooting chart view">
          <button type="button" data-mode="zones" aria-pressed="true">Zone FG%</button>
          <button type="button" data-mode="locations" aria-pressed="false">Shot locations</button>
        </div>
        <label class="f">Shot type<select id="shot-type"><option value="0">All field goals</option><option value="2">Two-pointers</option><option value="3">Three-pointers</option></select></label>
        <span class="muted">${seasonLabel}</span>
      </div>
      <div id="shot-chart"></div>
    </section>
    <section aria-labelledby="player-trend-title">
      <h2 id="player-trend-title">Scoring trend</h2>
      <div class="controls">
        <label class="f">Statistic<select id="trend-stat">${STATS.map((k) => `<option value="${k}">${LONG[k]}</option>`).join('')}</select></label>
        <label class="f">Recent games<select id="trend-games"><option value="5">Last 5</option><option value="10" selected>Last 10</option><option value="20">Last 20</option></select></label>
        <span class="muted">${seasonLabel}</span>
      </div>
      <div class="chart" id="chart"></div>
    </section>
    <h2>Next game</h2>${nextHtml}
    <h2>Predicted against actual</h2>
    <div class="controls"><div id="compare-stat" class="seg" role="group" aria-label="Stat to compare">${STATS.map((k, i) => `<button type="button" data-stat="${k}" aria-pressed="${i === 0}">${LABEL[k]}</button>`).join('')}</div></div>
    <div id="compare"></div>
    <h2>Averages</h2>
    <div class="scroll"><table class="t"><thead><tr><th scope="col">Split</th><th scope="col">GP</th><th scope="col">MIN</th>${STATS.map((k) => `<th scope="col">${LABEL[k]}</th>`).join('')}</tr></thead>
      <tbody>${avgRow('This season', a.season)}${avgRow('Last 5', a.last5)}${avgRow('Last 10', a.last10)}${avgRow('Home', a.home)}${avgRow('Away', a.away)}${avgRow('Last season', a.previous)}${avgRow('Last playoffs', a.playoffs)}</tbody></table></div>
    <h2>Game log</h2>
    <div class="scroll"><table class="t"><caption class="skip">Game log with pre-game projections</caption>
      <thead><tr><th scope="col">Date</th><th scope="col" class="l">Opponent</th><th scope="col">MIN</th>${STATS.map((k) => `<th scope="col">${LABEL[k]}</th>`).join('')}</tr></thead>
      <tbody>${p.log.map((r) => `<tr class="${r.played ? '' : 'dnp'}">
        <th scope="row"><a href="#/nba/game/${r.game_id}">${shortDate(r.day + 'T12:00:00Z')}</a></th>
        <td class="l">${r.home ? 'vs' : '@'} ${esc(r.opp || '')} ${r.won == null ? '' : r.won ? '<span class="good">W</span>' : '<span class="bad">L</span>'}</td>
        ${r.played ? `<td>${f1(r.min)}</td>${STATS.map((k) => `<td><span class="main">${r.stats[k]}</span>${r.proj ? `<span class="sub">${f1(r.proj[k])}</span>` : ''}</td>`).join('')}` : `<td class="l" colspan="${STATS.length + 1}">Did not play</td>`}
      </tr>`).join('') || '<tr><td class="l muted" colspan="10">No games on record.</td></tr>'}</tbody></table></div>
    <p class="muted small" style="margin-top:8px">Under each figure is what the model projected before that game (this season only).</p>`;
  const photo = $('#player-photo');
  if (photo) {
    if (!previousChart) photo.classList.add('photo-enter');
    photo.addEventListener('error', () => { photo.hidden = true; }, { once: true });
    photo.src = img(headshot, 368, 270);
  }
  const crest = $('.player-team-crest', main);
  if (crest) {
    const hideCrest = () => { crest.hidden = true; };
    crest.addEventListener('error', hideCrest, { once: true });
    if (crest.complete && !crest.naturalWidth) hideCrest();
  }
  const trendStat = $('#trend-stat'), trendGames = $('#trend-games');
  if (previousTrend) {
    trendStat.value = previousTrend.stat;
    trendGames.value = previousTrend.count;
  }
  const drawTrend = (motion) => {
    const k = trendStat.value;
    $('#chart').innerHTML = `<div class="${motion ? 'player-chart-enter' : ''}">${historyChart(trend.games, k, trend.average?.[k], Number(trendGames.value))}</div>`;
  };
  drawTrend(!previousChart);
  trendStat.addEventListener('change', () => drawTrend(true));
  trendGames.addEventListener('change', () => drawTrend(true));
  bindShotChart(p.shooting, shotFilters, !previousChart);
  const comparison = $('#compare-stat');
  const drawComparison = (k) => { $('#compare').innerHTML = compareBlock(p.compare || [], k); };
  drawComparison('pts');
  comparison.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-stat]');
    if (!b) return;
    comparison.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b));
    drawComparison(b.dataset.stat);
  });
  if (line) {
    const st = $('#c-stat'), ln = $('#c-line'), out = $('#c-out');
    const calc = () => {
      const k = st.value, v = parseFloat(ln.value);
      if (Number.isNaN(v) || v < 0) { out.textContent = '–'; return; }
      const need = Math.floor(v) + 1;
      out.textContent = `${pct(probAtLeast(line.stats[k].p, nx.variance[k], need))} for ${need}+`;
    };
    const reset = () => { ln.value = Math.max(Math.round(line.stats[st.value].p) - 0.5, 0.5); calc(); };
    st.addEventListener('change', reset);
    ln.addEventListener('input', calc);
    reset();
  }
}

// ---------- NBA: trades ----------
async function viewTrades(token) {
  const desk = await api('nba/trades');
  if (token !== navToken) return;
  const sourceLink = (source) => `<a href="${esc(source.url)}" target="_blank" rel="noopener noreferrer">${esc(source.name)}</a>`;
  const cards = (forecasts) => forecasts.map((f) => `
    <article class="trade-card">
      <div class="trade-card-head">
        <div><h3><a href="#/nba/player/${esc(f.pid)}">${esc(f.name)}</a></h3><p class="muted">${esc(f.team)}</p></div>
        <span class="trade-confidence">${esc(f.confidence)} confidence</span>
      </div>
      <dl class="trade-outlook">
        <div><dt>What’s reported</dt><dd>${esc(f.reported)}</dd></div>
        <div class="trade-pick"><dt>StatPredict forecast</dt><dd><strong>${esc(f.prediction)}</strong><p>${esc(f.reason)}</p></dd></div>
      </dl>
      <p class="muted small trade-meta">Issued <time datetime="${f.issued}">${dayFmt(f.issued, { month: 'short', day: 'numeric', year: 'numeric' })}</time>
        · Through <time datetime="${f.through}">${dayFmt(f.through, { month: 'short', day: 'numeric', year: 'numeric' })}</time> · ${f.sources.map(sourceLink).join(' · ')}</p>
    </article>`).join('');
  const active = desk.forecasts.filter((f) => f.active);
  const archive = desk.forecasts.filter((f) => !f.active);
  const stories = desk.reports.map((r) => `
    <li><p class="muted small">${esc(r.source)} · ${esc(r.kind)} · <time datetime="${esc(r.published)}">${shortDate(r.published)}</time></p>
      <a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.title)}</a></li>`).join('');
  main.innerHTML = `
    <div class="schedule-head">
      <div><h1>NBA Trade Desk</h1><p class="schedule-zone">Trade rumors, source reporting, and dated forecasts.</p></div>
      <a href="https://www.nba.com/players/transactions" target="_blank" rel="noopener noreferrer">Official NBA transactions ↗</a>
    </div>
    <div class="trade-layout">
      <section aria-labelledby="trade-forecasts">
        <h2 id="trade-forecasts">Trade forecasts</h2>
        ${active.length ? cards(active) : '<p class="muted">No active forecasts.</p>'}
        ${archive.length ? `<details class="trade-archive"><summary>Past forecasts (${archive.length})</summary>${cards(archive)}</details>` : ''}
      </section>
      <section aria-labelledby="trade-rumors">
        <h2 id="trade-rumors">Rumors &amp; reports</h2>
        ${desk.unavailable_sources.length ? `<p class="notice">Could not refresh ${esc(desk.unavailable_sources.join(' and '))}.</p>` : ''}
        ${stories ? `<ul class="trade-stories">${stories}</ul>` : '<p class="muted">No recent trade stories available.</p>'}
        ${desk.checked_at ? `<p class="muted small trade-meta">Feeds checked ${dateTimeFmt(desk.checked_at)}</p>` : ''}
      </section>
    </div>`;
}

// ---------- NBA: teams ----------
async function viewTeams(token) {
  const d = await api('nba/teams');
  if (token !== navToken) return;
  const rows = d.teams.map((t) => ({ ...t, _sort: { name: t.name, w: t.w / Math.max(t.w + t.l, 1), net: t.net, off: t.off, def: t.def, ppg: t.ppg, apts: -t.allowed[0], areb: -t.allowed[1], aast: -t.allowed[2], a3: -t.allowed[3] } }));
  const rel = (v) => { const x = (v - 1) * 100; return `<span class="${x > 2 ? 'bad' : x < -2 ? 'good' : ''}">${x > 0 ? '+' : ''}${x.toFixed(1)}%</span>`; };
  main.innerHTML = `
    <div class="head"><div><h1>Team ratings</h1><p class="muted">Points per game better or worse than an average team, adjusted for opponents. League average ${d.league_avg} points; home court is worth ${d.home_edge}.</p></div></div>
    <div class="scroll"><table class="t" id="teams"><caption class="skip">Team ratings, sortable</caption>
      <thead><tr><th scope="col" data-k="name" data-asc="1" class="sticky">Team</th><th scope="col" data-k="w">Record</th><th scope="col" data-k="net">Net</th><th scope="col" data-k="off">Offence</th><th scope="col" data-k="def">Defence</th><th scope="col" data-k="ppg">PPG</th>
        <th scope="col" data-k="apts"><abbr title="Points allowed versus league average">Opp PTS</abbr></th><th scope="col" data-k="areb"><abbr title="Rebounds allowed versus league average">Opp REB</abbr></th><th scope="col" data-k="aast"><abbr title="Assists allowed versus league average">Opp AST</abbr></th><th scope="col" data-k="a3"><abbr title="Threes allowed versus league average">Opp 3PM</abbr></th></tr></thead>
      <tbody></tbody></table></div>
    <p class="muted small" style="margin-top:8px">The "Opp" columns show what each defence gives up compared with the league. Player projections are moved by these.</p>`;
  sortable($('#teams'), rows, (t) => `<tr><th scope="row" class="sticky"><div class="team">${logo(t, 22)}<span>${esc(t.name)}</span></div></th>
    <td>${t.w}-${t.l}</td><td class="main">${signed(t.net)}</td><td>${signed(t.off)}</td><td>${signed(t.def)}</td><td>${f1(t.ppg)}</td>
    <td>${rel(t.allowed[0])}</td><td>${rel(t.allowed[1])}</td><td>${rel(t.allowed[2])}</td><td>${rel(t.allowed[3])}</td></tr>`, { key: 'net', dir: -1 });
}

// ---------- NBA: awards ----------
async function viewAwards(token) {
  const d = await api('nba/awards');
  if (token !== navToken) return;
  const yr = (s) => `${s - 1}-${String(s).slice(2)}`;
  const COLS = {
    mvp: [['PTS', 'pts'], ['REB', 'reb'], ['AST', 'ast']],
    roy: [['PTS', 'pts'], ['REB', 'reb'], ['AST', 'ast']],
    dpoy: [['REB', 'reb'], ['STL', 'stl'], ['BLK', 'blk']],
    smoy: [['PTS', 'pts'], ['REB', 'reb'], ['AST', 'ast']],
    mip: [['PTS', 'pts'], ['<abbr title="Points per game last season">Was</abbr>', 'prev_pts'], ['AST', 'ast']],
  };
  const block = (key) => {
    const rows = d.awards[key] || [];
    if (!rows.length) return '';
    const lead = rows[0], cols = COLS[key] || COLS.mvp;
    return `<section><h2>${esc(d.names[key])}</h2>
      <p class="muted" style="margin-top:-4px">Front-runner: <b style="color:var(--text)">${esc(lead.name)}</b> (${esc(lead.team)}), ${pct(lead.chance)} chance.</p>
      <div class="scroll"><table class="t award"><caption class="skip">${esc(d.names[key])} candidates</caption>
        <thead><tr><th scope="col">Player</th><th scope="col">Chance</th><th scope="col" class="hide-sm"><abbr title="Games played">GP</abbr></th>${cols.map((c) => `<th scope="col">${c[0]}</th>`).join('')}<th scope="col" class="hide-sm"><abbr title="Team record, and wins projected over 82 games">Team</abbr></th></tr></thead>
        <tbody>${rows.map((r, i) => `<tr><th scope="row"><span class="rk">${i + 1}</span><a href="#/nba/player/${r.pid}">${esc(r.name)}</a> <span class="muted tm">${esc(r.team)}${r.at_risk ? ' <span class="tag" title="On pace to miss the 65-game minimum">at risk</span>' : ''}</span></th>
          <td class="main"><span class="meter"><i style="width:${Math.round(r.chance / rows[0].chance * 100)}%"></i></span>${pct(r.chance)}</td><td class="hide-sm">${r.gp}</td>${cols.map((c) => `<td>${f1(r[c[1]])}</td>`).join('')}<td class="hide-sm">${r.w}-${r.l} <span class="muted small">→ ${r.proj_w}</span></td></tr>`).join('')}</tbody></table></div></section>`;
  };
  const hist = d.history || [];
  const top3 = hist.filter((h) => h.rank_now && h.rank_now <= 3).length, top3end = hist.filter((h) => h.rank_end && h.rank_end <= 3).length;
  main.innerHTML = `
    <div class="head"><div><h1>Award predictions</h1><p class="muted">${yr(d.season)} season, ${pct(d.played)} played. Chances are rough and will move a lot this early.</p></div></div>
    <div class="cols award-cols">${Object.keys(d.names).map(block).join('')}</div>
    <h2>Would this have worked before?</h2>
    <p class="muted prose">The same method replayed on earlier seasons. At this date the eventual winner was in the model's top three in ${top3} of ${hist.length} cases; by the end of the season, ${top3end} of ${hist.length}. Awards are decided by voters, so defence, story and reputation count in ways box scores do not capture.</p>
    <div class="scroll" style="max-width:860px"><table class="t wrap-sm"><caption class="skip">Where past winners ranked in this model</caption>
      <thead><tr><th scope="col" class="hide-sm">Season</th><th scope="col" class="l">Award</th><th scope="col" class="l">Winner</th><th scope="col"><abbr title="Where this model ranked the eventual winner at this point of that season">At this date</abbr></th><th scope="col"><abbr title="Where this model ranked the eventual winner when that season ended">At season end</abbr></th></tr></thead>
      <tbody>${hist.map((h) => `<tr><th scope="row" class="hide-sm">${yr(h.season)}</th><td class="l">${esc(d.names[h.award])}<span class="sub show-sm">${yr(h.season)}</span></td><td class="l">${esc(h.winner)}</td><td>${h.rank_now || 'outside 25'}</td><td class="main">${h.rank_end || 'outside 25'}</td></tr>`).join('')}</tbody></table></div>
    <div class="prose" style="margin-top:14px"><p class="muted">How it scores: MVP is all-round production scaled by the team's projected wins. Rookie is production among first-year players. Defensive Player weighs blocks, steals, rebounds and the team's defence. Sixth Man is scoring by players who mostly come off the bench. Most Improved is the jump from last season. Players on pace to miss the 65-game minimum are marked "at risk" or left out.</p></div>`;
}

// ---------- NBA: accuracy ----------
function accuracyBlock(s, label) {
  if (!s || !s.games) return `<p class="notice">No finished games to score yet for ${label}.</p>`;
  const w = s.winner;
  const best = (a, b) => (a < b ? 'good' : a > b ? 'bad' : '');
  return `
    <div class="band">
      <div><div class="k">Winners picked</div><div class="v">${pct(w.model, 1)}</div><div class="s">${s.games} games${s.stats_only ? `; stats model alone ${pct(s.stats_only.winner, 1)}` : ''}</div></div>
      <div><div class="k">Win-probability error</div><div class="v">${w.brier?.toFixed(4) ?? '–'}</div><div class="s">Brier score · lower is better</div></div>
      <div><div class="k">Betting favourite</div><div class="v">${pct(w.market, 1)}</div><div class="s">${w.market_games} games with a line</div></div>
      <div><div class="k">Better record</div><div class="v">${pct(w.record, 1)}</div><div class="s">simple rule</div></div>
      <div><div class="k">Always home team</div><div class="v">${pct(w.home, 1)}</div><div class="s">simple rule</div></div>
      <div><div class="k">Margin error</div><div class="v">${s.margin_mae}</div><div class="s">points; line ${s.market_margin_mae ?? '–'}${s.stats_only ? `, stats alone ${s.stats_only.margin_mae}` : ''}</div></div>
      <div><div class="k">Total error</div><div class="v">${s.total_mae}</div><div class="s">points; line ${s.market_total_mae ?? '–'}${s.stats_only ? `, stats alone ${s.stats_only.total_mae}` : ''}</div></div>
    </div>
    <div class="cols">
      <div><h3 style="margin:14px 0 8px">Player stat lines</h3>
        <div class="scroll"><table class="t wrap-sm"><caption class="skip">Average miss per player per game, model against simple baselines</caption>
          <thead><tr><th scope="col">Stat</th><th scope="col">Model</th><th scope="col">Season avg</th><th scope="col">Last 5 avg</th><th scope="col">In range</th></tr></thead>
          <tbody>${s.stats.map((x) => `<tr><th scope="row">${LONG[x.stat]}</th><td class="main ${best(x.mae, Math.min(x.season_avg_mae, x.last5_mae))}">${x.mae.toFixed(2)}</td><td>${x.season_avg_mae.toFixed(2)}</td><td>${x.last5_mae.toFixed(2)}</td><td>${pct(x.in_range)}</td></tr>`).join('')}</tbody></table></div>
        <p class="muted small" style="margin-top:6px">Average miss per player per game (lower is better) over ${s.player_lines.toLocaleString()} lines for players projected 12+ minutes. Minutes miss by ${s.minutes_mae} on average. "In range" is how often the real figure fell inside the range shown; ranges are built to cover at least 80%, and more for low-count stats because they can only be whole numbers.</p></div>
      <div><h3 style="margin:14px 0 8px">Are the win chances honest?</h3>
        <div class="scroll"><table class="t wrap-sm"><caption class="skip">Predicted win chance against how often that side won</caption>
          <thead><tr><th scope="col">Model said</th><th scope="col">Games</th><th scope="col">Average chance</th><th scope="col">Actually won</th></tr></thead>
          <tbody>${s.calibration.map((c) => `<tr><th scope="row">${c.bucket}</th><td>${c.games}</td><td>${pct(c.predicted)}</td><td class="main">${pct(c.actual)}</td></tr>`).join('')}</tbody></table></div>
        <p class="muted small" style="margin-top:6px">When the model gives a side 70-80%, that side should win about that often.</p></div>
    </div>`;
}

async function viewAccuracy(token) {
  const d = await api('nba/accuracy');
  if (token !== navToken) return;
  const yr = (s) => `${s - 1}-${String(s).slice(2)}`;
  const lk = d.locked;
  main.innerHTML = `
    <div class="head"><div><h1>How accurate is it?</h1><p class="muted">Every finished game is re-predicted using only what was known before it, then compared with what happened.</p></div></div>
    <h2 style="margin-top:8px">${yr(d.season)} season so far</h2>
    ${accuracyBlock(d.summary, 'this season')}
    <h2>Locked predictions against real scores</h2>
    <p class="muted">Frozen before tip-off, then compared with the final score. ${lk.games ? `<b style="color:var(--text)">${lk.correct} of ${lk.games}</b> winners correct so far${lk.line_games ? `; the betting favourite won ${lk.line_correct} of ${lk.line_games} of the same games` : ''}.` : 'None has finished yet.'}</p>
    ${d.locked_games.length ? `<div class="scroll"><table class="t wrap-sm"><caption class="skip">Locked predictions and results</caption>
      <thead><tr><th scope="col" class="hide-sm">Date</th><th scope="col" class="l">Game</th><th scope="col">Predicted</th><th scope="col">Actual</th><th scope="col" class="hide-sm"><abbr title="Error in the predicted margin, in points">Margin miss</abbr></th><th scope="col">Winner</th></tr></thead>
      <tbody>${d.locked_games.map((g) => { const miss = Math.abs((g.pred[1] - g.pred[0]) - (g.actual[1] - g.actual[0]));
        return `<tr><th scope="row" class="hide-sm">${shortDate(g.day + 'T12:00:00Z')}</th><td class="l"><a href="#/nba/game/${g.id}">${esc(g.away)} @ ${esc(g.home)}</a><span class="sub show-sm">${shortDate(g.day + 'T12:00:00Z')}</span></td><td>${Math.round(g.pred[0])}–${Math.round(g.pred[1])}</td><td class="main">${g.actual[0]}–${g.actual[1]}</td><td class="hide-sm">${miss.toFixed(1)}</td><td class="${g.hit ? 'good' : 'bad'}">${g.hit ? 'called' : 'missed'}</td></tr>`; }).join('')}</tbody></table></div>` : ''}
    ${d.players && d.players.length ? `<h2>Player predictions against actual</h2>
    <p class="muted">Per-game averages this season for the ${d.players.length} highest scorers with five or more games: what was predicted before each game, what happened, and the average miss.</p>
    <div style="max-width:860px;margin-bottom:12px">${scorerBars(d.players, 12)}</div>
    <div class="scroll" style="max-height:520px;overflow-y:auto"><table class="t" id="pacc"><caption class="skip">Predicted and actual averages by player, sortable</caption>
      <thead><tr><th scope="col" data-k="name" data-asc="1" class="sticky">Player</th><th scope="col" data-k="gp"><abbr title="Games compared">GP</abbr></th>
        <th scope="col" data-k="ppred"><abbr title="Points predicted per game">PTS pred</abbr></th><th scope="col" data-k="pact"><abbr title="Points scored per game">PTS actual</abbr></th><th scope="col" data-k="pdiff"><abbr title="Actual minus predicted">Diff</abbr></th><th scope="col" data-k="pmiss"><abbr title="Average miss per game, either way">Miss</abbr></th>
        <th scope="col" data-k="rpred">REB pred</th><th scope="col" data-k="ract">REB actual</th><th scope="col" data-k="apred">AST pred</th><th scope="col" data-k="aact">AST actual</th></tr></thead>
      <tbody></tbody></table></div>` : ''}
    ${d.previous ? `<h2>${yr(d.previous.season)} season</h2>${accuracyBlock(d.previous.summary, 'last season')}` : ''}
    <h2>How the predictions are made</h2>
    <div class="prose">
      <ul>
        <li><b>Minutes first.</b> Each player's expected minutes come from recent games (the last few count most), how often he has actually played lately, and the injury report. Players ruled out are removed and their minutes go to team-mates.</li>
        <li><b>Production per minute.</b> Points, rebounds, assists and the rest are measured per minute, weighted toward recent games, with last season as a starting point early in the year.</li>
        <li><b>Opponent and venue.</b> Lines move up or down by how much the opposing defence allows in each stat, and slightly for home or away.</li>
        <li><b>Game score.</b> Team strength (offence and defence, adjusted for schedule and rest) is blended with the sum of the player projections. ${d.line_weight ? `When a market spread is available, it supplies ${Math.round(d.line_weight * 100)}% of the projected margin. The projected total is blended separately. "Stats model alone" shows performance without market data.` : ''}</li>
        <li><b>Shooting.</b> Points and threes are built from how many shots a player takes (which is steady) and how well he shoots them (pulled toward his long-run and the league rate, because hot and cold streaks mostly fade).</li>
        <li><b>Ranges.</b> Each projection comes with a range that should hold about 8 games in 10. Single games swing a lot; the range is the honest part of the answer.</li>
      </ul>
      <p class="muted">Limits worth knowing: the betting line is the benchmark and the stats model alone does not beat it. The back-test knows each team's game-day roster but nothing else about the game. Games more than a day or two out have no line yet, so they rest on the stats model alone. Settings were tuned on the ${d.tuned_on ? yr(d.tuned_on) : 'previous'} season, so this season's figures are the fairer test. Trades, rest days announced late and blowouts are not anticipated.</p>
    </div>`;
  if ($('#pacc')) {
    const rows = d.players.map((r) => ({ ...r, _sort: { name: r.name, gp: r.gp, ppred: r.pts.pred, pact: r.pts.act, pdiff: r.pts.act - r.pts.pred, pmiss: r.pts.miss, rpred: r.reb.pred, ract: r.reb.act, apred: r.ast.pred, aact: r.ast.act } }));
    sortable($('#pacc'), rows, (r) => { const df = r.pts.act - r.pts.pred;
      return `<tr><th scope="row" class="sticky"><a href="#/nba/player/${r.pid}">${esc(r.name)}</a> <span class="muted small">${esc(r.team || '')}</span></th><td>${r.gp}</td>
        <td>${f1(r.pts.pred)}</td><td class="main">${f1(r.pts.act)}</td><td class="${Math.abs(df) >= 3 ? 'warn' : ''}">${signed(df)}</td><td>${r.pts.miss.toFixed(1)}</td>
        <td>${f1(r.reb.pred)}</td><td class="main">${f1(r.reb.act)}</td><td>${f1(r.ast.pred)}</td><td class="main">${f1(r.ast.act)}</td></tr>`; }, { key: 'pact', dir: -1 });
  }
}

// ---------- small charts shared by several pages ----------
const p1 = (v) => (v > 0 && v < 0.001 ? '<0.1%' : pct(v, v < 0.1 ? 1 : 0));
function titleBars(teams, n) {
  const top = [...teams].sort((a, b) => b.title - a.title).slice(0, n);
  return `<div class="chart hbars" role="img" aria-label="Chance of winning the title, top ${top.length} teams">${top.map((t) => `<div class="hb"><div class="team">${logo(t, 20)}<span class="hide-sm">${esc(t.name)}</span><span class="show-in">${esc(t.abbr)}</span></div>
    <div class="hb-bar"><i style="width:${(t.title / top[0].title * 100).toFixed(1)}%"></i></div><b>${p1(t.title)}</b></div>`).join('')}</div>`;
}
// Two bars per player: points predicted before the games, and points actually scored.
function scorerBars(players, n) {
  const top = [...players].sort((a, b) => b.pts.act - a.pts.act).slice(0, n);
  const max = Math.max(...top.map((r) => Math.max(r.pts.act, r.pts.pred)));
  return `<div class="chart hbars" role="img" aria-label="Points per game, predicted and actual, top ${top.length} scorers">${top.map((r) => `<div class="hb two"><a href="#/nba/player/${r.pid}">${esc(r.name)}</a>
      <div class="pair"><div class="hb-bar"><i class="pred" style="width:${(r.pts.pred / max * 100).toFixed(1)}%"></i></div><div class="hb-bar"><i style="width:${(r.pts.act / max * 100).toFixed(1)}%"></i></div></div>
      <div class="nums"><span class="p">${f1(r.pts.pred)}</span><b>${f1(r.pts.act)}</b></div></div>`).join('')}
    <div class="legend"><span><i></i>Predicted points per game</span><span><i class="b"></i>Actual</span></div></div>`;
}

// ---------- NBA: playoffs ----------
async function viewPlayoffs(token) {
  const d = await api('nba/playoffs');
  if (token !== navToken) return;
  const yr = (s) => `${s - 1}-${String(s).slice(2)}`;
  const byTitle = [...d.teams].sort((a, b) => b.title - a.title);
  const fav = byTitle[0], br = d.bracket, bc = br.champion;
  const confFav = (c) => [...d.teams].filter((t) => t.conf === c).sort((a, b) => b.finals - a.finals)[0];
  const ef = confFav('East'), wf = confFav('West');
  const slot = (t, m) => `<div class="bslot ${m.winner === t.id ? 'win' : ''}"><span class="seed">${t.seed}</span>${logo(t, 18)}<span class="nm">${esc(t.abbr)}</span><span class="pc">${pct(m.hi.id === t.id ? m.p_hi : 1 - m.p_hi)}</span></div>`;
  const match = (m) => `<div class="bmatch">${slot(m.hi, m)}${slot(m.lo, m)}</div>`;
  const ROUND = ['First round', 'Semifinals', 'Conference finals'];
  const conf = (c) => `<section><h3 style="margin:0 0 8px">${c.name}</h3><div class="scroll bwrap"><div class="bracket">${c.rounds.map((r, k) => `<div class="bround"><div class="bhead">${ROUND[k]}</div>${r.map(match).join('')}</div>`).join('')}</div></div></section>`;
  const table = (c) => {
    const rows = d.teams.filter((t) => t.conf === c).sort((a, b) => b.proj_w - a.proj_w);
    return `<section><h3 style="margin:0 0 8px">${c}</h3><div class="scroll"><table class="t wrap-sm seeds"><caption class="skip">${c}: projected seeding and playoff chances</caption>
      <thead><tr><th scope="col">Team</th><th scope="col">W-L</th><th scope="col"><abbr title="Projected wins after 82 games">Proj W</abbr></th><th scope="col"><abbr title="Chance of reaching the playoffs, through a top-six finish or the play-in">Playoffs</abbr></th><th scope="col" class="hide-sm hide-md"><abbr title="Chance of reaching the conference finals">Conf finals</abbr></th><th scope="col" class="hide-sm"><abbr title="Chance of reaching the NBA Finals">Finals</abbr></th><th scope="col">Title</th></tr></thead>
      <tbody>${rows.map((t, k) => `<tr class="${k === 5 ? 'cut' : k === 9 ? 'cut2' : ''}"><th scope="row"><div class="team"><span class="rk">${k + 1}</span>${logo(t, 20)}<span class="hide-sm">${esc(t.name)}</span><span class="show-in">${esc(t.abbr)}</span></div></th>
        <td>${t.w}-${t.l}</td><td class="main">${Math.round(t.proj_w)}<span class="muted small">-${82 - Math.round(t.proj_w)}</span></td><td>${p1(t.playoffs)}</td><td class="hide-sm hide-md">${p1(t.cf)}</td><td class="hide-sm">${p1(t.finals)}</td><td class="main">${p1(t.title)}</td></tr>`).join('')}</tbody></table></div></section>`;
  };
  const hist = d.history || [];
  main.innerHTML = `
    <div class="head"><div><h1>Playoff picture and title odds</h1><p class="muted">${yr(d.season)} season, ${d.games_left} regular-season games left. The rest of the schedule, the play-in and the playoffs are played out ${d.sims.toLocaleString()} times from the team ratings.</p></div></div>
    ${d.postseason ? '<p class="notice">The play-in or playoffs have started. These chances are still built from the regular-season standings and do not yet follow the real series results.</p>' : ''}
    <div class="tiles names">
      <div class="tile"><div class="k">Predicted champion</div><div class="v">${esc(fav.name)}</div><div class="s">${p1(fav.title)} chance of the title</div></div>
      <div class="tile"><div class="k">East favourite</div><div class="v">${esc(ef.name)}</div><div class="s">${p1(ef.finals)} to reach the Finals</div></div>
      <div class="tile"><div class="k">West favourite</div><div class="v">${esc(wf.name)}</div><div class="s">${p1(wf.finals)} to reach the Finals</div></div>
    </div>
    <h2>Title chances</h2>
    ${titleBars(d.teams, 12)}
    <p class="muted small" style="margin-top:8px">Even the favourite is far more likely to lose than win at this stage; ${byTitle.filter((t) => t.title >= 0.01).length} teams have at least a 1% chance.</p>
    <h2>Most likely bracket</h2>
    <p class="muted prose">Seeds by projected wins, with the favourite advancing in each best-of-seven series. Percentages are each side's chance of winning that series. Seeds 7 and 8 are shown as projected; in reality seeds 7 to 10 play in for them.</p>
    <div class="cols">${br.conferences.map(conf).join('')}</div>
    <div class="bfinal"><div class="bhead">NBA Finals</div>${match(br.finals)}
      <p class="muted small" style="margin:6px 0 0">${bc.id === fav.id ? `${esc(bc.name)} win this bracket and also have the best overall title chance.` : `${esc(bc.name)} would be favoured in this final, but ${esc(fav.name)} have the better overall title chance (${p1(fav.title)} against ${p1(bc.title)}) because their road to the Finals is easier.`}</p></div>
    <h2>Projected seeding and chances</h2>
    <p class="muted">Ordered by projected wins. The top six in each conference qualify directly (first line); seeds 7 to 10 go to the play-in (second line).</p>
    <div class="cols">${table('East')}${table('West')}</div>
    ${hist.length ? `<h2>Would this have worked before?</h2>
    <p class="muted prose">The same simulation run at this date in earlier seasons. Two seasons is far too few to judge it, so treat the chances as rough.</p>
    <div class="scroll" style="max-width:860px"><table class="t wrap-sm"><caption class="skip">Past champions in this simulation</caption>
      <thead><tr><th scope="col">Season</th><th scope="col" class="l">Champion</th><th scope="col"><abbr title="Title chance this simulation gave the eventual champion at this date">Chance then</abbr></th><th scope="col"><abbr title="Where the eventual champion ranked by title chance at this date">Rank then</abbr></th><th scope="col" class="l hide-sm">Favourite then</th><th scope="col"><abbr title="How many of the real playoff teams were among the 16 this simulation rated most likely">Playoff teams called</abbr></th></tr></thead>
      <tbody>${hist.map((h) => `<tr><th scope="row">${yr(h.season)}</th><td class="l">${esc(h.champion)}</td><td>${p1(h.chance)}</td><td class="main">${h.rank}</td><td class="l hide-sm">${esc(h.favourite)} (${p1(h.favourite_chance)})</td><td>${h.field_called} of ${h.field}</td></tr>`).join('')}</tbody></table></div>` : ''}
    <div class="prose" style="margin-top:14px"><p class="muted">How it works: each team's rating (the Net column on the Teams page) sets its chance in every remaining game, with home court worth ${d.home_edge} points. Each run also nudges every rating up or down a little, because early-season ratings are uncertain. Limits: injuries, trades and teams resting players late in the season are not anticipated, tie-breaks are random, and playoff games are treated like regular-season games.</p></div>`;
}

// ---------- football ----------
function fxRow(m) {
  const p = m.pred, sc = m.score;
  const fav = p ? (p.p_home >= p.p_away && p.p_home >= p.p_draw ? 'home' : p.p_away >= p.p_draw ? 'away' : 'draw') : null;
  let right = '';
  if (m.completed && sc) {
    const o = sc[0] > sc[1] ? 'home' : sc[0] < sc[1] ? 'away' : 'draw';
    right = `<b>${sc[0]} – ${sc[1]}</b>${p ? `<br><span class="small ${o === fav ? 'good' : 'bad'}">${o === fav ? 'called' : 'missed'}</span>` : ''}`;
  } else if (m.state === 'in' && sc) {
    right = `<b class="actual-score">${sc[0]} – ${sc[1]}</b><br><span class="game-status live">Live</span>`;
  } else if (p) right = `<b>${p.scores[0].home} – ${p.scores[0].away}</b><br><span class="small muted">most likely</span>`;
  const tm = (t, side) => `<span class="${fav === side ? 'fav' : ''}">${t.logo ? `<img src="${img(t.logo, 40)}" alt="" width="18" height="18" loading="lazy">` : ''}${esc(t.name)}</span>`;
  return `<li><a href="#/football/match/${m.id}">
    <span class="when muted small">${m.state === 'pre' ? dateTimeFmt(m.date) : shortDate(m.date) + ' · ' + esc(m.status || '')}</span>
    <span class="tm">${tm(m.home, 'home')}${tm(m.away, 'away')}</span>
    <span class="pb">${p ? `<div class="bar" role="img" aria-label="Home ${pct(p.p_home)}, draw ${pct(p.p_draw)}, away ${pct(p.p_away)}"><i class="${fav === 'home' ? 'on' : ''}" style="width:${p.p_home * 100}%"></i><i class="mid" style="width:${p.p_draw * 100}%"></i><i class="${fav === 'away' ? 'on' : ''}" style="width:${p.p_away * 100}%"></i></div>
      <div class="prob-l"><span>1 <b>${pct(p.p_home)}</b></span><span>X <b>${pct(p.p_draw)}</b></span><span>2 <b>${pct(p.p_away)}</b></span></div>` : '<span class="muted small">Not enough history</span>'}</span>
    <span class="r">${right}</span></a></li>`;
}

async function viewFootball(q, token) {
  const lg = q.get('league') || 'eng.1';
  const d = await api('football/league/' + lg);
  if (token !== navToken) return;
  const a = d.accuracy;
  const league = (await cachedApi('sports')).leagues.find(l => l.id === lg);
  if (token !== navToken) return;
  main.innerHTML = `
    ${leagueTrail(league)}
    ${leagueSections(league, false)}
    <div class="head"><div><h1>${esc(league.name)}</h1><p class="muted">Match odds and likely scorers. Kick-off times are in your local time.</p></div></div>
    ${a.matches ? `<div class="band">
      <div><div class="k">Results called</div><div class="v">${pct(a.pick, 1)}</div><div class="s">${a.matches} matches this season</div></div>
      <div><div class="k">Always home win</div><div class="v">${pct(a.home_always, 1)}</div><div class="s">simple rule</div></div>
      <div><div class="k">Probability score</div><div class="v">${a.brier}</div><div class="s">lower is better; guessing by base rates ${a.brier_base_rates}</div></div>
      <div><div class="k">Goals per match</div><div class="v">${(d.home_goals_avg + d.away_goals_avg).toFixed(2)}</div><div class="s">home ${d.home_goals_avg}, away ${d.away_goals_avg}</div></div>
    </div>` : ''}
    <h2>Upcoming matches</h2>
    ${d.upcoming.length ? `<ul class="fx">${d.upcoming.map(fxRow).join('')}</ul>` : '<p class="empty">No matches scheduled in the next three weeks.</p>'}
    <p class="muted small" style="margin-top:6px">1 = home win, X = draw, 2 = away win.</p>
    <div class="cols">
      <div><h2>Recent results</h2>${d.recent.length ? `<ul class="fx">${d.recent.slice(0, 12).map(fxRow).join('')}</ul>` : '<p class="muted">None in the last three weeks.</p>'}</div>
      <div><h2>Table and strength</h2>
        <div class="scroll"><table class="t wrap-sm"><caption class="skip">League table with model strength ratings</caption>
          <thead><tr><th scope="col">Team</th><th scope="col"><abbr title="Played">P</abbr></th><th scope="col" class="hide-sm">W</th><th scope="col" class="hide-sm">D</th><th scope="col" class="hide-sm">L</th><th scope="col"><abbr title="Goal difference">GD</abbr></th><th scope="col">Pts</th><th scope="col"><abbr title="Attack strength: 1.00 is league average, higher is better">Att</abbr></th><th scope="col"><abbr title="Defence: goals conceded versus average, lower is better">Def</abbr></th></tr></thead>
          <tbody>${d.table.map((t, i) => `<tr><th scope="row"><div class="team"><span class="muted" style="width:18px">${i + 1}</span>${t.logo ? `<img src="${img(t.logo, 40)}" alt="" width="18" height="18" style="width:18px;height:18px" loading="lazy">` : ''}<span>${esc(t.name)}</span></div></th><td>${t.p}</td><td class="hide-sm">${t.w}</td><td class="hide-sm">${t.d}</td><td class="hide-sm">${t.l}</td><td>${t.gf - t.ga > 0 ? '+' : ''}${t.gf - t.ga}</td><td class="main">${t.pts}</td><td>${t.att.toFixed(2)}</td><td>${t.dfc.toFixed(2)}</td></tr>`).join('')}</tbody></table></div></div>
    </div>`;
}

async function viewMatch(id, token) {
  const m = await api('football/match/' + id);
  if (token !== navToken) return;
  const p = m.pred, sc = m.score;
  const side = (s) => {
    const t = m[s], r = t.row;
    return `<div class="mu-team">${t.logo ? `<img src="${img(t.logo, 112)}" alt="" width="56" height="56">` : ''}<span class="nm">${esc(t.name)}</span><span class="muted small">${r ? `${r.w}-${r.d}-${r.l} · ${r.pts} pts` : ''} · ${s}</span></div>`;
  };
  const form = (s) => `<div><h3 style="margin:14px 0 8px">${esc(m[s].name)}: last five</h3><div class="scroll"><table class="t"><thead><tr><th scope="col">Date</th><th scope="col" class="l">Opponent</th><th scope="col">Score</th></tr></thead>
    <tbody>${m.form[s].map((x) => `<tr><th scope="row">${shortDate(x.date)}</th><td class="l">${x.home ? 'vs' : '@'} ${esc(x.opp)}</td><td><span class="${x.gf > x.ga ? 'good' : x.gf < x.ga ? 'bad' : ''}">${x.gf > x.ga ? 'W' : x.gf < x.ga ? 'L' : 'D'}</span> ${x.gf}–${x.ga}</td></tr>`).join('') || '<tr><td class="l muted" colspan="3">No earlier matches.</td></tr>'}</tbody></table></div></div>`;
  const scorers = (s) => {
    const rows = (m.players && m.players[s]) || [];
    return `<div><h3 style="margin:14px 0 8px">${esc(m[s].name)}</h3><div class="scroll"><table class="t"><caption class="skip">Chance to score or assist</caption>
      <thead><tr><th scope="col">Player</th><th scope="col">To score</th><th scope="col">To assist</th><th scope="col"><abbr title="Season goals and assists">G/A</abbr></th><th scope="col"><abbr title="Appearances">App</abbr></th></tr></thead>
      <tbody>${rows.map((x) => `<tr><th scope="row">${esc(x.name)} <span class="muted small">${esc(x.pos || '')}</span></th><td class="main">${pct(x.p_goal)}</td><td>${pct(x.p_assist)}</td><td>${x.goals}/${x.assists}</td><td>${x.apps}</td></tr>`).join('') || '<tr><td class="l muted" colspan="5">No squad data.</td></tr>'}</tbody></table></div>
      ${m.injured && m.injured[s].length ? `<p class="muted small" style="margin-top:6px">Left out as injured: ${m.injured[s].map(esc).join(', ')}.</p>` : ''}</div>`;
  };
  main.innerHTML = `
    <a class="crumb" href="#/football?league=${m.league}">← ${esc(m.league_name)}</a>
    <h1 class="skip">${esc(m.home.name)} v ${esc(m.away.name)}</h1>
    <section class="matchup" aria-label="Match">
      <div class="mu-grid">${side('home')}
        ${matchupScore(m, sc, p && [p.xg_home.toFixed(1), p.xg_away.toFixed(1)], 'Expected goals')}
        ${side('away')}</div>
      ${p ? `<div class="prob"><div class="bar" role="img" aria-label="Home ${pct(p.p_home)}, draw ${pct(p.p_draw)}, away ${pct(p.p_away)}"><i class="on" style="width:${p.p_home * 100}%"></i><i class="mid" style="width:${p.p_draw * 100}%"></i><i style="width:${p.p_away * 100}%"></i></div>
        <div class="prob-l"><span>${esc(m.home.name)} <b>${pct(p.p_home)}</b></span><span>Draw <b>${pct(p.p_draw)}</b></span><span><b>${pct(p.p_away)}</b> ${esc(m.away.name)}</span></div></div>
      <dl class="facts">
        <div><dt>Most likely scores</dt><dd>${p.scores.map((s) => `${s.home}–${s.away} (${pct(s.p)})`).join(', ')}</dd></div>
        <div><dt>Over 2.5 goals</dt><dd>${pct(p.over25)}</dd></div>
        <div><dt>Both teams score</dt><dd>${pct(p.btts)}</dd></div>
        ${m.venue ? `<div><dt>Venue</dt><dd>${esc(m.venue)}</dd></div>` : ''}
      </dl>` : '<p class="muted">Not enough history to predict this match.</p>'}
    </section>
    <p class="muted small" style="margin-top:8px">${m.source === 'backtest' ? 'Back-tested: rebuilt using only matches played before this one.' : 'Based on results over the last two seasons, with recent matches counting most.'}</p>
    ${m.players ? `<h2>Who scores?</h2><p class="muted">Each player's share of his team's expected goals, from his goals, shots and playing time this season. Line-ups are not known in advance, so regular starters are assumed to play.</p><div class="cols">${scorers('home')}${scorers('away')}</div>` : ''}
    <h2>Form</h2><div class="cols">${form('home')}${form('away')}</div>`;
}

// ---------- all sports ----------
let sportsRefreshTimer = 0;

const sportHref = sport => '#/sports?sport=' + encodeURIComponent(sport);
const athletesHref = (id, team, aid) => '#/sports/' + id + '/athletes'
  + (aid ? '/' + encodeURIComponent(aid) : '') + (team ? '?team=' + encodeURIComponent(team) : '');
const leagueTrail = league => `<div class="league-trail"><a href="#/sports">Type of sports</a>
  <span aria-hidden="true">/</span><a href="${sportHref(league.sport)}">${esc(league.sport)}</a></div>`;
const nbaSections = { games: 'Games', players: 'Players', teams: 'Teams', playoffs: 'Playoffs',
  awards: 'Awards', trades: 'Trades', accuracy: 'Accuracy' };

function leagueSections(league, isPlayers) {
  return `<nav class="sports-league-links controls" aria-label="${esc(league.name)} sections">
    <a href="${esc(league.href)}" ${isPlayers ? '' : 'aria-current="page"'}>Schedule &amp; predictions</a>
    <a href="${athletesHref(league.id)}" ${isPlayers ? 'aria-current="page"' : ''}>Players</a></nav>`;
}

async function viewSports(q, token) {
  const d = await cachedApi('sports');
  if (token !== navToken) return;
  const names = [...new Set(d.leagues.map(l => l.sport))];
  const selected = q.get('sport');
  const competitions = d.leagues.filter(l => l.sport === selected);
  const tile = (href, name, detail = '') => `<li><a class="game sport-tile" href="${esc(href)}">
    <span><strong>${esc(name)}</strong>${detail ? `<span class="muted small">${esc(detail)}</span>` : ''}</span>
    <span aria-hidden="true">→</span></a></li>`;
  if (competitions.length) {
    main.innerHTML = `<a class="crumb" href="#/sports">← Type of sports</a>
      <div class="head"><div><h1>${esc(selected)}</h1><p class="muted">Choose a league or competition</p></div></div>
      <ul class="sports-directory sports-leagues">${competitions.map(l => tile(l.href, l.name)).join('')}</ul>`;
    return;
  }
  main.innerHTML = `<div class="head"><div><h1>Type of sports</h1>
    <p class="muted">${names.length} sports · ${d.leagues.length} leagues and competitions</p></div></div>
    <ul class="sports-directory sports-leagues">${names.map(name => {
      const count = d.leagues.filter(l => l.sport === name).length;
      return tile(sportHref(name), name, `${count} ${count === 1 ? 'competition' : 'competitions'}`);
    }).join('')}</ul>
    <details class="notice"><summary>Data coverage</summary><p>${esc(d.coverage_note)}</p></details>`;
}

function athletePortrait(p, isCard = false) {
  const initials = p.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('');
  return `<div class="player-portrait"><span aria-hidden="true">${esc(initials)}</span>
    ${p.photo ? `<img src="${img(p.photo, isCard ? 130 : 368, isCard ? 94 : 270)}"
      alt="${isCard ? '' : esc(p.name)}" loading="${isCard ? 'lazy' : 'eager'}" decoding="async" data-athlete-photo>` : ''}</div>`;
}

main.addEventListener('error', event => {
  if (event.target.matches('[data-athlete-photo], .athlete-team-crest')) event.target.hidden = true;
}, true);

async function viewAthletes(id, q, token) {
  const team = q.get('team');
  const [d, catalog] = await Promise.all([api(athletesHref(id, team).slice(2)), cachedApi('sports')]);
  if (token !== navToken) return;
  const league = catalog.leagues.find(l => l.id === id);
  const previous = $('#athlete-search')?.dataset.scope === athletesHref(id, team) ? $('#athlete-search').value : '';
  main.innerHTML = `${leagueTrail(league)}${leagueSections(league, true)}
    <div class="head"><div><h1>${esc(league.name)} players</h1><p class="muted">${esc(d.source)}${d.note ? ' · ' + esc(d.note) : ''}</p></div></div>
    <div class="controls">
      ${d.teams.length ? `<label class="f">Team <select id="athlete-team"><option value="">Choose a team</option>
        ${d.teams.map(t => `<option value="${esc(t.id)}" ${t.id === team ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>` : ''}
      ${d.athletes.length ? `<label class="f">Find a player <input type="search" id="athlete-search" data-scope="${esc(athletesHref(id, team))}"
        value="${esc(previous)}" autocomplete="off"></label>` : ''}
    </div>
    <div id="athlete-list"></div>`;
  $('#athlete-team')?.addEventListener('change', e => { location.hash = athletesHref(id, e.target.value); });
  const list = $('#athlete-list'), search = $('#athlete-search');
  if (!d.athletes.length) {
    list.innerHTML = `<p class="empty">${!team && d.teams.length ? 'Choose a team to see its athletes.' : 'No verified athlete records are currently available for this selection.'}</p>`;
    return;
  }
  const pageSize = 40;
  let limit = pageSize;
  const draw = () => {
    const query = search.value.trim().toLowerCase();
    const matches = d.athletes.filter(p => [p.name, p.team_name, p.position].filter(Boolean).join(' ').toLowerCase().includes(query));
    list.innerHTML = matches.length ? `<ul class="sports-directory sports-leagues athlete-directory">${matches.slice(0, limit).map(p =>
      `<li><a class="game athlete-card" href="${athletesHref(id, team, p.id)}">${athletePortrait(p, true)}
        <span><strong>${esc(p.name)}</strong><span class="muted small">${[p.team_name, p.position].filter(Boolean).map(esc).join(' · ')}</span></span>
        <span aria-hidden="true">→</span></a></li>`).join('')}</ul>
      ${matches.length > limit ? `<button id="more-athletes" type="button">Show more players (${limit} of ${matches.length})</button>` : ''}`
      : '<p class="empty">No players match your search.</p>';
    $('#more-athletes')?.addEventListener('click', () => {
      const firstNew = limit;
      limit += pageSize;
      draw();
      list.querySelectorAll('.athlete-card')[firstNew]?.focus();
    });
  };
  search.addEventListener('input', () => { limit = pageSize; draw(); });
  draw();
}

function athleteSeasonTables(season) {
  return Object.entries(season || {}).map(([group, stats]) => `<div class="scroll">
    <table class="t"><caption>${esc(group)}</caption><thead><tr>${Object.keys(stats).map(k => `<th scope="col">${esc(k)}</th>`).join('')}</tr></thead>
    <tbody><tr>${Object.values(stats).map(value => `<td>${esc(value ?? '–')}</td>`).join('')}</tr></tbody></table></div>`).join('');
}

async function viewAthlete(id, aid, q, token) {
  const teamId = q.get('team');
  const [d, catalog] = await Promise.all([api(athletesHref(id, teamId, aid).slice(2)), cachedApi('sports')]);
  if (token !== navToken) return;
  const p = d.athlete, team = d.team, league = catalog.leagues.find(l => l.id === id);
  const color = /^#?[0-9a-f]{6}$/i.test(team?.color) ? '#' + team.color.replace(/^#/, '') : '';
  const identity = [team?.name || p.team_name, p.position, p.jersey && '#' + p.jersey, p.height, p.age && p.age + ' yrs'].filter(Boolean);
  const shoot = d.shooting?.shots.length;
  const season = athleteSeasonTables(p.season_stats);
  const metrics = d.metrics.slice().sort((a, b) => athleteMetricRank(a.key) - athleteMetricRank(b.key));
  main.innerHTML = `${leagueTrail(league)}${leagueSections(league, true)}
    <a class="crumb" href="${athletesHref(id, teamId)}">← ${esc(team?.name || league.name)} players</a>
    <div class="phead" ${color ? `style="--team-color:${color}"` : ''}>
      ${team?.logo ? `<img class="player-team-crest athlete-team-crest" src="${img(team.logo, 360)}" width="180" height="180" alt="">` : ''}
      ${athletePortrait(p)}
      <div class="player-identity"><h1>${esc(p.name)}</h1><p>${[...identity, league.name].map(esc).join(' · ')}</p></div>
    </div>
    ${p.photo ? '' : '<p class="muted small">Photo unavailable from the athlete data source.</p>'}
    ${shoot ? `<section aria-labelledby="player-shooting-title">
      <h2 id="player-shooting-title">Shooting by court zone</h2>
      <div class="controls">
        <div id="shot-mode" class="shot-mode" role="group" aria-label="Shooting chart view">
          <button type="button" data-mode="zones" aria-pressed="true">Zone FG%</button>
          <button type="button" data-mode="locations" aria-pressed="false">Shot locations</button>
        </div>
        <label class="f">Shot type<select id="shot-type"><option value="0">All field goals</option><option value="2">Two-pointers</option><option value="3">Three-pointers</option></select></label>
        <span class="muted small">Shot locations across ${d.shooting.games} of the last ${Math.min(d.games.length, 5)} games</span>
      </div><div id="shot-chart"></div></section>` : ''}
    ${d.sport === 'Basketball' && !shoot ? '<p class="muted small">Shot locations are unavailable for this player’s recent games.</p>' : ''}
    ${metrics.length ? `<h2>Recent performance</h2><div class="band athlete-metrics">
      ${metrics.slice(0, 4).map(m => `<div><div class="k">${esc(m.key)}</div><div class="v">${m.recent}</div>
        <div class="s">Average over last ${Math.min(m.sample, 5)} with data</div></div>`).join('')}</div>
      <div class="controls"><label class="f">Statistic<select id="athlete-stat">
        ${metrics.map((m, i) => `<option value="${i}">${esc(m.key)}</option>`).join('')}</select></label>
        <label class="f">Events<select id="athlete-events"><option value="5">Last 5</option><option value="10" selected>Last 10</option>
          <option value="20">Last 20</option></select></label></div><div class="chart" id="athlete-history"></div>` : ''}
    ${season ? `<h2>Season statistics</h2><div class="athlete-season">${season}</div>` : ''}
    ${d.games.length ? `<h2>Event log</h2><div class="scroll"><table class="t">
      <caption class="skip">Recorded player statistics by event</caption><thead><tr>
        <th scope="col">Date</th><th scope="col" class="l">Opponent or event</th><th scope="col">Result</th>
        ${d.columns.map(k => `<th scope="col">${esc(k)}</th>`).join('')}</tr></thead>
      <tbody>${d.games.map(row => `<tr><th scope="row">${esc(eventDateFmt(row, {year: 'numeric'}))}</th>
        <td class="l">${esc(row.opponent)}</td><td>${esc([row.result, row.score].filter(Boolean).join(' ') || '–')}</td>
        ${d.columns.map(k => `<td>${esc(row.stats[k] ?? '–')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
      : '<p class="empty">No verified event-by-event statistics are available for this player.</p>'}
    <p class="muted small">Source · ${esc(d.source)}${d.note ? ' · ' + esc(d.note) : ''}</p>`;
  if (shoot) bindShotChart(d.shooting, { type: '0', mode: 'zones', zone: '' }, true);
  if (metrics.length) {
    const chart = $('#athlete-history'), stat = $('#athlete-stat'), count = $('#athlete-events');
    const draw = () => {
      const m = metrics[stat.value];
      const log = d.games.map(row => ({ date: row.date, day: row.day, opp: row.opponent,
        played: true, stats: { [m.key]: row.numeric?.[m.key] } }));
      chart.innerHTML = historyChart(log, m.key, m.average, Number(count.value),
        { label: m.key, invert: m.key === 'Finish position' });
    };
    stat.addEventListener('change', draw);
    count.addEventListener('change', draw);
    draw();
  }
}

function athleteMetricRank(key) {
  const primary = /^(points|goals|total goals|tries|disposals|hits|home runs|passing yards|rushing yards|receiving yards|total tackles|finish position|sets won|win)$/i;
  const secondary = /^(assists|rebounds|shots|tackles|score to par|games won|meters run|runs batted in|strikeouts)$/i;
  const name = key.split(' · ').at(-1);
  return primary.test(name) ? 0 : secondary.test(name) ? 1 : 2;
}

function sportsChances(event, mode) {
  const pred = event.prediction;
  if (!pred) return `<p class="muted small">${esc(event.prediction_note)}</p>`;
  const names = Object.fromEntries(event.participants.map(p => [p.id, p.name]));
  names.draw = 'Draw';
  const sorted = [...pred.chances].sort((a, b) => b.p - a.p);
  const bars = sorted.slice(0, mode === 'field' ? 5 : 3).map(c => `<div class="sports-chance">
    <span>${esc(c.name || names[c.id] || c.id)}${mode === 'pair' && c.id !== 'draw' ? `<br><span class="muted">${pred.sample[c.id] || 0} earlier matches</span>` : ''}</span><div class="sports-track"><i style="width:${c.p * 100}%"></i></div><b>${pct(c.p, 1)}</b></div>`).join('');
  return `<div class="sports-probabilities">${bars}</div>${mode === 'field' ? `<details><summary>All ${sorted.length} entrants</summary>
    <div class="scroll"><table class="t wrap-sm"><thead><tr><th scope="col">Entrant</th><th scope="col">Win chance</th><th scope="col">Earlier events</th></tr></thead>
    <tbody>${sorted.map(c => `<tr><th scope="row">${esc(c.name || names[c.id] || c.id)}</th><td>${pct(c.p, 1)}</td><td>${pred.sample[c.id] || 0}</td></tr>`).join('')}</tbody></table></div></details>` : ''}`;
}

function sportsCard(event, mode) {
  const names = Object.fromEntries(event.participants.map(p => [p.id, p.name]));
  names.draw = 'Draw';
  const pred = event.prediction;
  const pick = pred && [...pred.chances].sort((a, b) => b.p - a.p)[0];
  const winners = event.outcome.map(id => names[id] || id).join(', ');
  const title = mode === 'pair' ? event.participants.map(p => p.name).join(' vs ') : event.name;
  const status = event.state === 'in' ? 'live' : event.completed ? 'final' : '';
  const result = event.completed ? `Winner · ${winners}` : event.state === 'in' ? 'In progress' : 'Scheduled';
  const label = event.source === 'saved' ? 'Saved before start' : event.source === 'historical' ? 'Historical reconstruction' : 'Pre-event forecast';
  return `<li><article class="sports-event game"><div class="sports-event-meta"><span>${esc(event.day ? eventDateFmt(event, {weekday: 'short'}) : dateTimeFmt(event.date))}</span><span class="game-status ${status}">${esc(event.status)}</span></div>
    <h3>${esc(title)}</h3>${mode === 'pair' ? `<p class="muted small">${esc(event.name)}${event.group_name ? ' · ' + esc(event.group_name) : ''}</p>` : ''}
    <p class="sports-result ${event.completed && pick ? (event.outcome.includes(pick.id) ? 'good' : 'bad') : ''}">${esc(result)}</p>
    ${mode === 'pair' && event.state !== 'pre' ? `<p class="small">${event.participants.map(p => `${esc(p.name)} ${esc(p.display_score)}`).join(' · ')}</p>` : ''}
    ${pred ? `<p class="small muted">${label}${event.saved_at ? ' · ' + esc(dateTimeFmt(new Date(event.saved_at * 1000).toISOString())) : ''}</p>` : ''}
    ${sportsChances(event, mode)}
    ${pred ? `<p class="small muted sports-model">${esc(pred.method)} · ${pred.history_events} earlier events</p>` : ''}</article></li>`;
}

function sportsResults(events, mode) {
  if (!events.length) return '<p class="muted">No completed results available in this history window.</p>';
  const rows = events.map(event => {
    const names = Object.fromEntries(event.participants.map(p => [p.id, p.name]));
    names.draw = 'Draw';
    const pick = event.prediction && [...event.prediction.chances].sort((a, b) => b.p - a.p)[0];
    const called = pick && event.outcome.includes(pick.id);
    const name = mode === 'field' ? event.name : event.participants.map(p => p.name).join(' vs ');
    return `<tr><th scope="row">${esc(eventDateFmt(event))}</th><td class="l">${esc(name)}</td>
      <td class="l">${pick ? esc(pick.name || names[pick.id] || pick.id) : 'Insufficient history'}${pick ? `<br><span class="small muted">${event.source === 'saved' ? 'Saved before start' : 'Historical reconstruction'}</span>` : ''}</td>
      <td>${pick ? pct(pick.p, 1) : '–'}</td><td class="l">${esc(event.outcome.map(id => names[id] || id).join(', '))}</td>
      <td class="${pick ? called ? 'good' : 'bad' : 'muted'}">${pick ? called ? 'Called' : 'Missed' : '–'}</td></tr>`;
  }).join('');
  return `<div class="scroll"><table class="t wrap-sm"><caption class="skip">Predicted winners compared with final results</caption><thead><tr>
    <th scope="col">Date</th><th scope="col" class="l">Event</th><th scope="col" class="l">Predicted winner</th><th scope="col">Win chance</th><th scope="col" class="l">Actual winner</th><th scope="col">Pick</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

async function viewSportLeague(id, q, token) {
  const path = 'sports/' + id + (q.get('day') ? '?day=' + encodeURIComponent(q.get('day')) : '');
  const [d, list] = await Promise.all([api(path), cachedApi('sports')]);
  if (token !== navToken) return;
  const league = list.leagues.find(l => l.id === id);
  const cards = events => `<ul class="games sports-events">${events.map(e => sportsCard(e, d.mode)).join('')}</ul>`;
  const accuracy = (a, label) => `<div><div class="k">${label}</div><div class="v">${pct(a.pick_rate, 1)}</div>
    <div class="s">${a.correct} / ${a.events} winners · Brier ${a.brier ?? '–'}</div></div>`;
  main.innerHTML = `${leagueTrail(league)}${leagueSections(league, false)}
    <div class="head"><div><h1>${esc(d.name)}</h1><p class="muted">${esc(d.sport)} · ${d.mode === 'field' ? 'Event winner probabilities' : 'Match winner probabilities'}</p></div></div>
    <form class="controls sports-date"><label>Schedule date (US Eastern) <input type="date" id="sports-day" value="${esc(d.day || '')}"></label><button type="submit">Go</button><a href="#/sports/${id}">Latest schedule</a></form>
    <p class="small ${d.stale || d.history_stale ? 'warn' : 'muted'}" role="status">${d.stale ? 'Score feed delayed. ' : ''}${d.history_stale ? 'History feed delayed. ' : ''}${d.checked_at ? 'Scores checked ' + esc(dateTimeFmt(new Date(d.checked_at * 1000).toISOString())) : 'Score feed unavailable.'} · Refreshes every minute while this page is open.</p>
    <h2>${d.day ? esc(dayFmt(d.day, {month: 'short', day: 'numeric', year: 'numeric'})) : 'Latest schedule from ESPN'}</h2>
    ${d.schedule_limited ? '<p class="small warn">The feed reached its event limit. This schedule may be partial.</p>' : ''}
    ${d.events.length ? cards(d.events) : '<p class="empty">No events supplied for this schedule. Try another date or league.</p>'}
    <h2>Prediction accuracy</h2><p class="muted small">Latest ${d.recent.length} completed events available in this feed. Historical reconstructions use earlier results and estimated finish times.</p>
    <div class="band">${accuracy(d.accuracy.saved, 'Saved pre-event picks')}${accuracy(d.accuracy.historical, 'Historical reconstructions')}</div>
    <h2>Recent results</h2>${sportsResults(d.recent, d.mode)}
    <details class="notice"><summary>Model and data coverage</summary><p>${esc(d.method_note)}</p>
    <p>${d.history_events} completed events available since ${esc(d.history_from)}.${d.history_limited ? ' The feed reached its event limit, so history is partial.' : ''}</p>
    <p>${d.history_checked_at ? 'History checked ' + esc(dateTimeFmt(new Date(d.history_checked_at * 1000).toISOString())) + '.' : 'History unavailable.'} Source · ${esc(d.source)}.</p></details>`;
  $('.sports-date').addEventListener('submit', e => {
    e.preventDefault();
    const day = $('#sports-day').value;
    location.hash = '#/sports/' + id + (day ? '?day=' + day : '');
  });
  const hash = location.hash;
  sportsRefreshTimer = setTimeout(() => refreshSports(hash), 60000);
}

function refreshSports(hash = location.hash) {
  clearTimeout(sportsRefreshTimer);
  if (!/^#\/sports\/[a-z0-9-]+(?:\?|$)/.test(hash) || hash !== location.hash) return;
  if (document.hidden) {
    sportsRefreshTimer = setTimeout(() => refreshSports(hash), 60000);
    return;
  }
  cache.delete(hrefToApi(hash));
  route(true);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshSports(); });
window.addEventListener('online', () => refreshSports());

// ---------- router ----------
const routes = [
  [/^\/sports$/, (m, q, token) => viewSports(q, token), 'sports', 'Type of sports'],
  [/^\/sports\/([\w.-]+)\/athletes$/, (m, q, token) => viewAthletes(m[1], q, token), 'sports', 'Players'],
  [/^\/sports\/([\w.-]+)\/athletes\/([\w-]+)$/, (m, q, token) => viewAthlete(m[1], m[2], q, token), 'sports', 'Player'],
  [/^\/sports\/([a-z0-9-]+)$/, (m, q, token) => viewSportLeague(m[1], q, token), 'sports', 'Sports predictions'],
  [/^\/nba\/games$/, (m, q, token) => viewGames(q, token), 'games', 'Games'],
  [/^\/nba\/game\/(\w+)$/, (m, q, token) => viewGame(m[1], token), 'games', 'Game'],
  [/^\/nba\/players$/, (m, q, token) => viewPlayers(q, token), 'players', 'Player projections'],
  [/^\/nba\/player\/(\w+)$/, (m, q, token) => viewPlayer(m[1], token), 'players', 'Player'],
  [/^\/nba\/trades$/, (m, q, token) => viewTrades(token), 'trades', 'Trades'],
  [/^\/nba\/teams$/, (m, q, token) => viewTeams(token), 'teams', 'Team ratings'],
  [/^\/nba\/playoffs$/, (m, q, token) => viewPlayoffs(token), 'playoffs', 'Playoffs'],
  [/^\/nba\/awards$/, (m, q, token) => viewAwards(token), 'awards', 'Awards'],
  [/^\/nba\/accuracy$/, (m, q, token) => viewAccuracy(token), 'accuracy', 'Accuracy'],
  [/^\/football$/, (m, q, token) => viewFootball(q, token), 'football', 'Football'],
  [/^\/football\/match\/(\w+)$/, (m, q, token) => viewMatch(m[1], token), 'football', 'Match'],
];
let navToken = 0, retryTimer = null;
// Score cells on the page, grouped by the game or match they link to, so a redraw can flash the ones that changed.
function scoresByLink() {
  const out = new Map();
  main.querySelectorAll('a[href] .actual-score').forEach((el) => {
    const href = el.closest('a[href]').getAttribute('href');
    out.set(href, [...(out.get(href) || []), el.textContent]);
  });
  return out;
}

const bar = $('#bar');
async function route(quiet) {
  clearTimeout(retryTimer);
  clearTimeout(sportsRefreshTimer);
  const token = ++navToken;
  const raw = location.hash.replace(/^#/, '') || '/sports';
  const [path, qs] = raw.split('?');
  const q = new URLSearchParams(qs || '');
  const hit = routes.find((r) => r[0].test(path));
  if (!hit) { location.hash = '#/sports'; return; }
  const topLink = $('.nav a');
  if (path === '/sports' && !q.has('sport')) topLink.setAttribute('aria-current', 'page');
  else topLink.removeAttribute('aria-current');
  if (!main.innerHTML) main.innerHTML = '<p class="empty">Loading…</p>';
  // Entrance animations play when the reader navigates, not when data refreshes in the background.
  main.classList.remove('enter');
  const scoresBefore = quiet === true ? scoresByLink() : null;
  const keepScroll = quiet === true ? window.scrollY : null;
  const slow = setTimeout(() => { bar.hidden = false; }, 120);
  currentPaths = [hrefToApi('#' + raw) || (path === '/nba/games' ? 'nba/day' : '')];
  if (path === '/nba/games' && !q.get('day')) currentPaths = ['nba/day'];
  try {
    await hit[1](hit[0].exec(path), q, token);
    if (token !== navToken) return;
    if (path.startsWith('/nba/')) {
      main.insertAdjacentHTML('afterbegin', `${leagueTrail({sport: 'Basketball'})}
        <nav class="controls sports-league-links" aria-label="NBA sections">
          ${Object.entries(nbaSections).map(([id, title]) => `<a href="#/nba/${id}" ${hit[2] === id ? 'aria-current="page"' : ''}>${title}</a>`).join('')}
        </nav>`);
    }
    const h1 = $('h1', main);
    document.title = (h1 ? h1.textContent : hit[3]) + ' · StatPredict';
    window.scrollTo(0, keepScroll ?? 0);
    if (scoresBefore) {
      main.querySelectorAll('a[href] .actual-score').forEach((el) => {
        const old = scoresBefore.get(el.closest('a[href]').getAttribute('href'));
        const position = [...el.closest('a[href]').querySelectorAll('.actual-score')].indexOf(el);
        if (old && old[position] !== undefined && old[position] !== el.textContent) el.classList.add('bump');
      });
    } else {
      void main.offsetWidth;  // restart the animations when the same page is opened again
      main.classList.add('enter');
    }
  } catch (e) {
    if (token !== navToken) return;
    if (e.status === 503) {
      let extra = '';
      try {
        const s = await (await fetch('api/status')).json();
        if (s.ingest && s.ingest.total) extra = ` Fetching ${s.ingest.stage}: ${s.ingest.done} of ${s.ingest.total}.`;
        else if (s.building) extra = ` Scoring past games: ${s.progress} done.`;
        if (s.error) extra += ' ' + s.error;
      } catch { /* status is optional */ }
      if (token !== navToken) return;
      main.innerHTML = `<p class="empty">Loading game data from ESPN. The first load takes a few minutes.${esc(extra)}</p>`;
      retryTimer = setTimeout(route, 4000);
    } else {
      main.innerHTML = `<div class="empty"><p>${e.status === 404 ? esc(e.message) + '.' : 'Could not load this page: ' + esc(e.message)}</p><p><a href="#/sports">Back to Type of sports</a></p></div>`;
    }
  } finally {
    clearTimeout(slow);
    if (token === navToken) bar.hidden = true;
  }
}

const EVERY = BOOT.refresh_seconds || 120;
let refreshedAt = BOOT.refreshed_at || 0;
function stamp(t) {
  if (t) refreshedAt = t;
  const el = $('#updated');
  if (!refreshedAt) { el.textContent = ''; return; }
  const when = new Date(refreshedAt * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const behind = Date.now() / 1000 - refreshedAt > EVERY * 3;
  el.textContent = behind ? `NBA model update pending · last refresh ${when}.`
    : `NBA prediction model updated ${when}.`;
  el.classList.toggle('warn', behind);
}
let polling = false;
async function footer() {
  if (polling) return;
  polling = true;
  try {
    const s = await (await fetch('api/status', { cache: 'no-store' })).json();
    // A newer version of the app was published: load it, once.
    if (s.version && BOOT.version && s.version !== BOOT.version && sessionStorage.getItem('sp-reloaded') !== s.version) {
      sessionStorage.setItem('sp-reloaded', s.version);
      location.reload();
      return;
    }
    stamp(s.nba && s.nba.refreshed_at);
    const nbaChanged = s.built_at && s.built_at !== builtAt;
    const footballChanged = s.football?.built_at && s.football.built_at !== footballBuiltAt;
    if (nbaChanged || footballChanged) {
      cache.forEach((v, key) => {
        if ((nbaChanged && key.startsWith('nba/')) || (footballChanged && key.startsWith('football/'))) v.at = 0;
      });
      if ((footballChanged && /^#\/football(?:[/?]|$)/.test(location.hash)) ||
          (nbaChanged && /^#\/nba\//.test(location.hash))) route(true);
    }
    if (s.built_at) builtAt = s.built_at;
    if (s.football?.built_at) footballBuiltAt = s.football.built_at;
  } catch { /* footer is optional */ } finally { polling = false; }
}
// Check for new model data separately from the live scoreboard.
function tick() {
  const behind = refreshedAt && Date.now() / 1000 - refreshedAt > EVERY * 3;
  if (!document.hidden) footer();
  setTimeout(tick, behind ? 5000 : 20000);
}
if (BOOT.session_url) $('#session-link').href = BOOT.session_url;
else $('#session-link').parentElement.hidden = true;
stamp(BOOT.refreshed_at);
$('a.skip')?.addEventListener('click', (e) => {
  e.preventDefault();
  window.scrollTo(0, 0);
  main.focus({ preventScroll: true });
});
window.addEventListener('hashchange', () => route());
route();
// Coming back to the tab (or back online) checks at once instead of waiting for the next tick.
document.addEventListener('visibilitychange', () => { if (!document.hidden) footer(); });
window.addEventListener('online', footer);
window.addEventListener('pageshow', (e) => { if (e.persisted) footer(); });
if (!BOOT.day) footer();
setTimeout(tick, refreshedAt && Date.now() / 1000 - refreshedAt > EVERY * 3 ? 3000 : 20000);
