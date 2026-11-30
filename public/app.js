/* HLTV Game Log widget
 * Connects directly to HLTV's public scorebot socket.io endpoint from the
 * browser (no token needed) and renders the live game log, minimap and
 * score bar for one match at a time, picked fresh from the list each launch.
 */
import './socketio.min.js'; // exposes global `io`

const SB_URL = 'https://scorebot-lb.hltv.org';
const WPN = 'https://www.hltv.org/img/static/scoreboard/weapons/';
const MINIMAP_BASE = 'https://www.hltv.org/img/static/stats/minimaps/';
const LS_KEY = 'gamelog.matches';
const LS_ACTIVE = 'gamelog.active';
const MAX_LOG = 6000;       // entries kept per match
const RENDER_ROWS = 400;    // rows rendered (newest first)

/* ---------- theme: forced dark (light theme removed — it never looked right) ---------- */
document.documentElement.dataset.theme = 'dark';
localStorage.removeItem('gamelog.theme');
// keep the native title bar dark in the desktop shell
fetch('/api/theme?theme=dark', { method: 'POST' }).catch(() => {});

/* ---------- map geometry (from HLTV's GameLogView) ---------- */
const MAPS = {
  de_cache:   { xo: -2000, yo: 3300, s: 5.55,     img: 'de_cache/cs2.svg',   cy: -173 },
  de_cbble:   { xo: -3615, yo: 2712, s: 4.724792, img: 'de_cbble/cs2.svg',   cy: 0 },
  de_dust2:   { xo: -2400, yo: 3383, s: 4.4,      img: 'de_dust2/cs2.svg',   cy: -52 },
  de_inferno: { xo: -2087, yo: 3870, s: 4.9,      img: 'de_inferno/cs2.svg', cy: -54 },
  de_mirage:  { xo: -3230, yo: 1713, s: 5,        img: 'de_mirage/cs2.svg',  cy: -161 },
  de_nuke:    { xo: -3453, yo: 2887, s: 7,        img: 'de_nuke/cs2.svg',    cy: -273 },
  de_overpass:{ xo: -4831, yo: 1781, s: 5.2,      img: 'de_overpass/cs2.svg',cy: -15 },
  de_train:   { xo: -2600, yo: 2392, s: 4.7,      img: 'de_train/cs2.svg',   cy: -125 },
  de_vertigo: { xo: -3168, yo: 1762, s: 4,        img: 'de_vertigo/cs2.svg', cy: -142 },
  de_ancient: { xo: -2900, yo: 2400, s: 4.9,      img: 'de_ancient/cs2.svg', cy: -116 },
  de_anubis:  { xo: -2820, yo: 3400, s: 5.22,     img: 'de_anubis/cs2.svg',  cy: -27 },
};
const SITES = {
  de_cache:   { A: [-279.02, 1719.12], B: [-70.46, -1301.03] },
  de_cbble:   { A: [-2694, -1658],     B: [203, -917] },
  de_dust2:   { A: [1132.55, 2488.63], B: [-1565.21, 2650.93] },
  de_inferno: { A: [2001.84, 480.39],  B: [410.03, 2758.92] },
  de_mirage:  { A: [-457.91, -2180.24],B: [-2056.32, 289.64] },
  de_nuke:    { A: [686.52, -763.40],  B: [661.22, -1096.96] },
  de_overpass:{ A: [-2278.11, 691.46], B: [-1130.08, 63.63] },
  de_train:   { A: [550.94, -5.05],    B: [42.41, -1281.17] },
  de_vertigo: { A: [-317.62, -612.97], B: [-2256.15, 791.55] },
  de_ancient: { A: [-1418.91, 873.20], B: [856.03, 56.85] },
  de_anubis:  { A: [1253.26, 1975.85], B: [-1043.66, 694.92] },
};
const WIN_TEXT = {
  CTs_Win: ['Enemy eliminated', 'ctplayer'],
  Terrorists_Win: ['Enemy eliminated', 'tplayer'],
  Round_Draw: ['Draw', 'spectator'],
  Bomb_Defused: ['Bomb defused', 'ctplayer'],
  Target_Bombed: ['Target bombed', 'tplayer'],
  Target_Saved: ['Target saved', 'ctplayer'],
};
const MAP_LABEL = { de_dust2: 'Dust2', de_mirage: 'Mirage', de_inferno: 'Inferno', de_nuke: 'Nuke',
  de_cache: 'Cache', de_cbble: 'Cbble', de_overpass: 'Overpass', de_train: 'Train',
  de_vertigo: 'Vertigo', de_ancient: 'Ancient', de_anubis: 'Anubis' };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sideClass = (side) => side === 'TERRORIST' ? 'tplayer' : side === 'CT' ? 'ctplayer' : 'spectator';
const killClass = (side) => side === 'TERRORIST' ? 'kt' : side === 'CT' ? 'kct' : '';

/* ---------- round clock / bomb state derived from the log ----------
   HLTV's scoreboard payload often carries roundTimeRemainingMS=0 and
   bombPlanted=false, so the topbar clock/bomb icon must be driven by the
   log stream instead: RoundStart resets 1:55, BombPlanted starts 0:40. */
const ROUND_MS = 115000;
const BOMB_MS = 40000;
const FREEZE_MS = 20000; // CS2 freezetime — HLTV shows this countdown at round start

function bombPlantedNow(mc) {
  let planted = false;
  for (const e of mc.log) {
    if (e.type === 'BombPlanted') planted = true;
    else if (e.type === 'BombDefused' || e.type === 'RoundEnd'
      || e.type === 'RoundStart' || e.type === 'MatchStarted' || e.type === 'Restart') planted = false;
  }
  return planted;
}

function clockNow(mc) {
  const rt = mc.sb?.roundTimeRemainingMS | 0;
  const nowT = Date.now();
  if (bombPlantedNow(mc)) {
    // bomb timer counts down from 0:40; unknown plant time (joined mid-round) → fallback
    if (mc.bombAt) {
      return { txt: fmtClock(Math.max(0, BOMB_MS - (nowT - mc.bombAt))), bomb: true };
    }
    return { txt: rt > 0 ? fmtClock(rt) : '--:--', bomb: true };
  }
  // freeze time: only while the scoreboard payload itself reports freezePeriod
  // (covers both rounds we saw start live and mid-freeze joins); anchored on
  // first observation per round — RoundStart clears the anchor when live
  if (mc.sb?.currentRoundState === 'freezePeriod') {
    if (mc.freezeEnd == null) mc.freezeEnd = nowT + FREEZE_MS;
    if (nowT < mc.freezeEnd) return { txt: fmtClock(mc.freezeEnd - nowT), bomb: false };
  }
  if (mc.clockBase != null) {
    return { txt: fmtClock(Math.max(0, mc.clockBase - (nowT - (mc.clockAt || nowT)))), bomb: false };
  }
  if (rt > 0) return { txt: fmtClock(rt), bomb: false };
  return { txt: '--:--', bomb: false };
}

/* ---------- connection ---------- */
class MatchConnection {
  constructor(listId, onChange) {
    this.listId = listId;
    this.onChange = onChange; // (kind) => void, kind in: log|score|status
    this.log = [];            // chronological [{type, data}]
    this.sb = null;           // latest scoreboard
    this.positions = null;    // latest positions payload (raw, for diagnostics)
    this.posPlayers = [];     // normalized live players for the radar
    this.posBomb = null;      // live bomb [x, y] in game coords (or null)
    this.clockBase = null;    // ms remaining in the round, captured at clockAt
    this.clockAt = 0;
    this.freezeEnd = null;    // timestamp when freeze time ends (20s round-start countdown)
    this.bombAt = 0;          // Date.now() when BombPlanted arrived live
    this.status = 'connecting'; // connecting|live|waiting|off
    this.error = null;
    this.token = '';          // HLTV per-page scorebot token (gates positions)
    this._firstLog = false;
    this._backoff = 1000;
    this._destroyed = false;
    // heal zombie sockets: connected but silent for 2 minutes → one reconnect
    this._watchdog = setInterval(() => {
      if (this._destroyed || !this.socket || !this.socket.connected) return;
      if (Date.now() - (this._lastDataAt || 0) > 120000) {
        this._lastDataAt = Date.now(); // wait a full window before retrying
        try { this.socket.close(); } catch {}
      }
    }, 30000);
    this._connect();
    this._fetchToken();
  }
  /* log/scoreboard work with an empty token, so we connect right away and
     upgrade once the shell scraped a real one from the match page */
  async _fetchToken() {
    if (this._tokenRequested) return;
    this._tokenRequested = true;
    try {
      const r = await fetch('/api/token?id=' + this.listId);
      const d = await r.json();
      if (this._destroyed) return;
      if (d && (d.pictures || d.team1)) this.meta = d; // avatars + team names/logos
      if (d && d.token && d.token !== this.token) {
        this.token = d.token;
        // reconnect only if a handshake already went out without the token;
        // while still connecting, the upcoming 'connect' emits the fresh one
        if (this.socket && this._emittedToken != null && this._emittedToken !== this.token) {
          try { this.socket.close(); } catch {}
        }
        return;
      }
    } catch {}
    // the scrape can fail transiently (challenge on the hidden window) —
    // retry a couple of times before giving up on the positions stream
    if ((this._tokenRetries || 0) < 2) {
      this._tokenRetries = (this._tokenRetries || 0) + 1;
      this._tokenRequested = false;
      setTimeout(() => this._fetchToken(), 60000);
    }
  }
  _setStatus(s, err) {
    if (this.status === s && this.error === (err || null)) return;
    this.status = s;
    this.error = err || null;
    this.onChange('status');
  }
  _connect() {
    if (this._destroyed) return;
    this._setStatus(this.status === 'live' ? 'connecting' : this.status);
    try { this.socket?.close(); } catch {}
    const sock = io(SB_URL, { autoConnect: false, withCredentials: true, timeout: 12000 });
    this.socket = sock;
    sock.on('connect', () => {
      this._backoff = 1000;
      const msg = JSON.stringify({ token: this.token, listId: this.listId });
      sock.emit('readyForMatch', msg);
      sock.emit('readyForDemo', msg); // server only streams positions for valid tokens
      this._emittedToken = this.token;
      this._firstLog = true;
      this._lastDataAt = Date.now();
      if (this.status !== 'live') this._setStatus('waiting');
    });
    sock.on('disconnect', (r) => {
      if (this._destroyed) return;
      this._setStatus('connecting');
      setTimeout(() => this._reconnectIfCurrent(sock), this._backoff);
    });
    sock.on('connect_error', (e) => {
      if (this._destroyed) return;
      this.error = String(e?.message || e);
      this.onChange('status');
    });
    sock.on('log', (raw) => this._onLog(raw, false));
    sock.on('fullLog', (raw) => this._onLog(raw, true));
    sock.on('scoreboard', (d) => {
      this.sb = d;
      // resync the round clock when the payload actually carries a time
      const rt = d.roundTimeRemainingMS | 0;
      if (rt > 0) { this.clockBase = rt; this.clockAt = Date.now(); }
      this._lastDataAt = Date.now();
      this._setStatus('live');
      this.onChange('score');
    });
    sock.on('positions', (d) => {
      this.positions = d;
      this._ingestPositions(d);
      this.positionsEvents = (this.positionsEvents || 0) + 1;
      this._lastDataAt = Date.now();
      this.onChange('positions');
    });
    sock.open();
  }
  _ingestPositions(d) {
    if (!d || typeof d !== 'object') return;
    // capture the raw wire format once per connection — if the parsers below
    // miss, the sample in data/debug.txt shows the real shape to fix against
    if (!this._posSampled) {
      this._posSampled = true;
      try {
        fetch('/api/debug', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'positions-sample', payload: JSON.stringify(d)?.slice(0, 2500) }),
        }).catch(() => {});
      } catch {}
    }
    const fromArray = (pl) => ({
      // legacy array wire format:
      // [steamId, name, side, x, y, z, alive, hp, weapon, track, diedAtTick, hasBomb, nick, ...]
      id: String(pl[0] ?? pl[12] ?? '?'),
      name: pl[12] || pl[1] || '?',
      side: pl[2] || '',
      x: Number(pl[3]), y: Number(pl[4]),
      alive: !!pl[6],
      hp: (pl[7] ?? 0) | 0,
      weapon: typeof pl[8] === 'string' ? pl[8] : '',
      hasBomb: !!pl[11],
    });
    const fromObject = (p, i) => ({
      id: String(p.id ?? p.steamId ?? i),
      name: p.nick || p.name || '?',
      side: p.side || (p.team === 0 ? 'TERRORIST' : p.team === 1 ? 'CT' : ''),
      x: Number(p.x), y: Number(p.y),
      alive: p.alive != null ? !!p.alive : !p.dead,
      hp: (p.hp ?? 0) | 0,
      weapon: typeof p.weapon === 'string' ? p.weapon : (p.weapon?.name || ''),
      hasBomb: !!(p.hasBomb ?? p.hasC4),
    });
    // shape 1 (HLTV scorebot): { playerUpdated: [...], bombUpdated: [...], map }
    if (Array.isArray(d.playerUpdated)) {
      this.posPlayers = d.playerUpdated.map(fromObject);
      const b = Array.isArray(d.bombUpdated) ? d.bombUpdated[d.bombUpdated.length - 1] : null;
      this.posBomb = b && b.x != null && b.y != null ? [Number(b.x), Number(b.y)] : null;
      return;
    }
    // shape 2 (array snapshots): { snapshots: [{ map, players: [...], bomb }] }
    if (Array.isArray(d.snapshots)) {
      const snap = d.snapshots[d.snapshots.length - 1] || {};
      this.posPlayers = (snap.players || []).map(fromArray);
      this.posBomb = Array.isArray(snap.bomb) && snap.bomb.length >= 2 ? [Number(snap.bomb[0]), Number(snap.bomb[1])] : null;
      return;
    }
    // shape 3 (flat): { map, players: [...], bomb: [...] }
    if (Array.isArray(d.players)) {
      this.posPlayers = d.players.map(fromObject);
      this.posBomb = Array.isArray(d.bomb) && d.bomb.length >= 2 ? [Number(d.bomb[0]), Number(d.bomb[1])] : null;
      return;
    }
  }
  _reconnectIfCurrent(sock) {
    if (this._destroyed || this.socket !== sock) return;
    this._backoff = Math.min(this._backoff * 1.6, 15000);
    this._connect();
  }
  _onLog(raw, reset) {
    let entries;
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const arr = Array.isArray(parsed) ? parsed : parsed.log || [];
      entries = arr.map((e) => {
        const type = Object.keys(e)[0];
        return { type, data: e[type] };
      });
    } catch {
      return;
    }
    // raw payload is newest-first; reverse into chronological order
    entries.reverse();
    if (reset || this._firstLog) {
      this.log = entries;
      this._firstLog = false;
    } else {
      this.log.push(...entries);
      if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
      // live clock/bomb bookkeeping (historical fullLog replays are skipped)
      for (const e of entries) {
        if (e.type === 'RoundStart' || e.type === 'MatchStarted' || e.type === 'Restart') {
          // scorebot fires RoundStart when the round goes LIVE (freeze has
          // already run) — start the 1:55 clock here and show a freeze
          // countdown only while the scoreboard payload reports freezePeriod
          this.freezeEnd = null;
          this.clockBase = ROUND_MS;
          this.clockAt = Date.now();
          this.bombAt = 0;
        } else if (e.type === 'BombPlanted') {
          this.bombAt = Date.now();
        }
      }
    }
    this._applyAssists(this.log.length - Math.min(this.log.length, entries.length * 2 + 30));
    this.onChange('log');
  }
  _applyAssists(fromIdx) {
    for (let i = Math.max(0, fromIdx); i < this.log.length; i++) {
      const e = this.log[i];
      if (e.type === 'Assist' && e.data.killEventId != null) {
        for (let j = i - 1; j >= Math.max(0, i - 40); j--) {
          const k = this.log[j];
          if (k.type === 'Kill' && k.data.eventId === e.data.killEventId) {
            if (!k.assist) k.assist = e.data;
            break;
          }
        }
      }
    }
  }
  destroy() {
    this._destroyed = true;
    if (this._watchdog) clearInterval(this._watchdog);
    try { this.socket?.close(); } catch {}
  }
}

/* ---------- app state ---------- */
const matches = new Map(); // id -> MatchConnection
let activeId = null;

const $ = (sel) => document.querySelector(sel);
const stageWrap = $('#stageWrap');
const stageEl = $('#stage');
const logEl = $('#log');
const minimapEl = $('#minimap');
const scorebarEl = $('#scorebar');
const connStateEl = $('#connState');
const mapNameEl = $('#mapName');
const bombStateEl = $('#bombState');
const playerBarEl = $('#playerBar');
const logModuleEl = $('#logModule');
const liveAreaEl = $('#liveArea');
const sbColHostEl = $('#sbCol');
/* ---------- kill-feed placement ----------
   Wide windows: Game log sits below the scoreboard in #sbCol.
   Narrow/compact windows: the scoreboard column is hidden, so the module
   moves back above the minimap inside #liveArea. */
function placeLogModule() {
  const wide = !document.body.classList.contains('compact') && window.innerWidth > 700;
  const host = wide ? sbColHostEl : liveAreaEl;
  if (logModuleEl.parentElement === host) return;
  if (wide) sbColHostEl.appendChild(logModuleEl);
  else liveAreaEl.insertBefore(logModuleEl, $('#liveMain'));
  if (activeId) renderMinimap(matches.get(activeId));
}
const sbSectionEl = $('#sbSection');
const sbBodyEl = $('#sbBody');

/* ---------- persistence ----------
   Single-match app with no memory: every launch starts on the empty hint.
   Leftover keys from older versions are wiped so nothing is restored. */
function loadStore() {
  localStorage.removeItem(LS_KEY);
  localStorage.removeItem(LS_ACTIVE);
  activeId = null;
  setActive(null);
}
function saveStore() { /* nothing to persist — selection is per-session only */ }

function addMatch(raw) {
  let id = String(raw || '').trim();
  const m = id.match(/matches\/(\d+)/);
  if (m) id = m[1];
  if (!/^\d{4,9}$/.test(id)) {
    alert('无法识别比赛 ID，请粘贴 HLTV 比赛 URL 或纯数字 ID');
    return null;
  }
  if (!matches.has(id)) matches.set(id, new MatchConnection(id, (kind) => onMatchEvent(id, kind)));
  setActive(id);
  return id;
}

/* one match at a time: switching closes the previous connection */
function setActive(id) {
  activeId = id;
  for (const [mid, mc] of [...matches]) {
    if (mid !== id) {
      mc.destroy();
      matches.delete(mid);
    }
  }
  saveStore();
  stageWrap.classList.toggle('empty', !id);
  logModuleEl.classList.toggle('hidden', !id);
  sbColHostEl.classList.toggle('no-sb', !id);
  if (id) {
    renderMatch(matches.get(id));
  } else {
    // no match open — the live panels have nothing to show
    sbSectionEl.classList.add('hidden');
    playerBarEl.classList.add('hidden');
    sbSig = ''; pbSig = '';
  }
  // patch the active highlight in place — a full list re-render here would
  // race with the user's next click (rows shift → phantom group-head clicks).
  // A live match renders twice (live collection + event group): patch all copies.
  mlBody.querySelectorAll('.ml-row.active').forEach((el) => el.classList.remove('active'));
  mlBody.querySelectorAll('.ml-group.active-group').forEach((g) => g.classList.remove('active-group'));
  const row = id ? mlBody.querySelector(`.ml-row[data-id="${id}"]`) : null;
  if (row) {
    mlBody.querySelectorAll(`.ml-row[data-id="${id}"]`).forEach((el) => el.classList.add('active'));
    const g = row.closest('.ml-group');
    if (g) g.classList.add('active-group');
  }
}

/* ---------- event plumbing ---------- */
function onMatchEvent(id, kind) {
  if (id !== activeId) {
    // background matches keep collecting; nothing to draw
    return;
  }
  if (kind === 'positions') {
    // ~1 event/s; render directly (rAF throttling stalls in hidden windows)
    renderPositions();
    return;
  }
  renderMatch(matches.get(id));
}

/* ---------- names: the scoreboard uses placeholder names for matches that
   haven't started yet, so prefer the names from the synced match list ---------- */
const PLACEHOLDER_NAME = /^(CT|TERRORIST|T)$/i;
// scoreboard data arrives even before the match starts, but with placeholder
// team names (CT/TERRORIST) — treat that as "not started" so we show the
// 未开始 placeholder instead of a fake 0:0 scoreboard
function sbUsable(sb) {
  return !!sb && !!sb.ctTeamName
    && !PLACEHOLDER_NAME.test(sb.ctTeamName)
    && !PLACEHOLDER_NAME.test(sb.terroristTeamName || 'TERRORIST');
}
// HLTV now also pushes scoreboards with REAL team names before the first
// round — fall back to the match list schedule: if the match isn't live and
// its start time is in the future, it hasn't started yet
function isPreMatch(mc) {
  const entry = listEntry(mc.listId);
  return !!(entry && !entry.live && entry.unix && entry.unix > Date.now() + 60e3);
}
function listEntry(id) {
  return matchList.find((m) => m.id === id) || null;
}
function teamName(mc, which) {
  const raw = which === 'ct' ? mc.sb?.ctTeamName : mc.sb?.terroristTeamName;
  if (raw && !PLACEHOLDER_NAME.test(raw)) return raw;
  const entry = listEntry(mc.listId);
  if (entry) {
    const n = which === 'ct' ? entry.team1 : entry.team2;
    if (n) return n;
  }
  return raw || (which === 'ct' ? 'CT' : 'T');
}
/* team logo URL from the synced match list; matched by name so half-swap
   side changes still resolve correctly */
let logosByName = new Map();
function rebuildLogoIndex() {
  logosByName = new Map();
  for (const m of matchList) {
    if (m.team1 && m.logo1) logosByName.set(m.team1.toLowerCase(), m.logo1);
    if (m.team2 && m.logo2) logosByName.set(m.team2.toLowerCase(), m.logo2);
  }
}
function logoFor(mc, which) {
  const name = teamName(mc, which);
  const key = (name || '').toLowerCase();
  // Match by team name, never by CT/T position — the scoreboard's sides can
  // be the reverse of the match page's team1/team2. Prefer logos scraped from
  // the match page (mc.meta): for upcoming matches the synced list often has
  // an empty logo while the detail page still has the real emblem.
  const meta = mc.meta || {};
  if (key && meta.team1 && meta.team1.toLowerCase() === key && meta.logo1) return meta.logo1;
  if (key && meta.team2 && meta.team2.toLowerCase() === key && meta.logo2) return meta.logo2;
  const entry = listEntry(mc.listId);
  if (entry) {
    if (entry.team1 === name && entry.logo1) return entry.logo1;
    if (entry.team2 === name && entry.logo2) return entry.logo2;
  }
  // last resort: match by team name across all synced matches
  return logosByName.get(key) || '';
}
/* <img> with a letter-badge fallback when the logo URL is missing/broken */
function logoHtml(url, name, cls) {
  const initial = (name || '?').charAt(0).toUpperCase();
  if (!url) return `<span class="logo-fb">${esc(initial)}</span>`;
  return `<img class="${cls}" src="${esc(url)}" data-i="${esc(initial)}" loading="lazy"`
    + ` onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'logo-fb',textContent:this.dataset.i}))">`;
}

/* ---------- score bar ---------- */
function fmtClock(ms) {
  ms = Math.max(0, ms | 0);
  const m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000);
  return `${m}:${String(s).padStart(2, '0')}`;
}
let clockTimer = null;
function renderScorebar(mc) {
  clearInterval(clockTimer);
  const sb = mc.sb;
  if (!sbUsable(sb) || isPreMatch(mc)) {
    // keep the bar visible with placeholders so the layout matches live matches
    scorebarEl.classList.remove('hidden');
    connStateEl.textContent = mc.error ? `连接错误：${mc.error}`
      : mc.status === 'waiting' ? '已连接 · 等待 HLTV 推送（未开始 / 局间 / 刚结束）'
      : mc.status === 'live' ? '已连接，等待数据…' : '连接中…';
    connStateEl.className = mc.error ? 'err' : 'ok';
    const ctName = teamName(mc, 'ct');
    const tName = teamName(mc, 't');
    // TBD matches fall back to CT/T placeholder names — show 待定 instead
    const disp = (n) => (n && !PLACEHOLDER_NAME.test(n)) ? n : '待定';
    const entry = listEntry(mc.listId);
    const timeStr = entry && entry.unix ? `${fmtRowTime(entry)} 开赛` : '';
    scorebarEl.innerHTML = `
      <div class="sb-team ct">
        ${logoHtml(logoFor(mc, 'ct'), ctName, 'sb-team-logo-bar')}
        <span class="sb-name">${esc(disp(ctName))}</span>
        <span class="sb-score ns">-</span>
      </div>
      <div class="sb-mid">
        <span class="sb-clock ns">未开始</span>
        <span class="sb-round">${esc(timeStr)}</span>
      </div>
      <div class="sb-team t">
        <span class="sb-score ns">-</span>
        ${logoHtml(logoFor(mc, 't'), tName, 'sb-team-logo-bar')}
        <span class="sb-name">${esc(disp(tName))}</span>
      </div>`;
    return;
  }
  scorebarEl.classList.remove('hidden');
  connStateEl.textContent = mc.status === 'live' ? '● 实时' : (mc.error ? `⚠ ${mc.error}` : '… 连接中');
  connStateEl.className = mc.error ? 'err' : 'ok';
  const info0 = clockNow(mc);
  const phase = sb.currentRoundState === 'freezePeriod' ? 'freeze' : info0.bomb ? 'bomb' : '';
  const ctName = teamName(mc, 'ct');
  const tName = teamName(mc, 't');
  // The bar above the minimap shows the two teams' own emblems, not the
  // tournament logo (which used to sit in front of the T-side team name).
  scorebarEl.innerHTML = `
    <div class="sb-team ct">
      ${logoHtml(logoFor(mc, 'ct'), ctName, 'sb-team-logo-bar')}
      <span class="sb-name">${esc(ctName)}</span>
      <span class="sb-score">${sb.counterTerroristScore ?? 0}</span>
    </div>
    <div class="sb-mid">
      <span class="sb-clock ${phase}" id="clockText">${info0.bomb ? C4_SVG : ''}${info0.txt}</span>
      <span class="sb-round">ROUND ${sb.currentRound ?? '-'}</span>
    </div>
    <div class="sb-team t">
      <span class="sb-score">${sb.terroristScore ?? 0}</span>
      ${logoHtml(logoFor(mc, 't'), tName, 'sb-team-logo-bar')}
      <span class="sb-name">${esc(tName)}</span>
    </div>`;
  clockTimer = setInterval(() => {
    const info = clockNow(mc);
    const el = $('#clockText');
    if (el) el.innerHTML = (info.bomb ? C4_SVG : '') + info.txt;
    const tt = document.querySelector('#sbBody .topbarBg .timeText span');
    if (tt) tt.textContent = info.txt;
    if (!el && !tt) clearInterval(clockTimer);
  }, 1000);
}

/* ---------- game log ---------- */
// normalize a scorebot weapon token (scoreboard "AK47"/"SMOKE", positions
// pl[8] "KNIFE", kill-event names…) to HLTV's snake_case image key
function normWeapon(w) {
  if (!w) return '';
  if (typeof w === 'object') w = w.name || w.key || '';
  if (typeof w !== 'string') return '';
  w = w.toLowerCase().replace(/^weapon[_-]/, '').replace(/[^a-z0-9]/g, '');
  return w;
}
// scorebot tokens don't map 1:1 to HLTV's image filenames — try candidates in
// order; a final miss hides the img and reports the URL to /api/debug
// (event=weapon-img-miss) so the real names can be learned from live traffic
const WPN_FALLBACK = {
  knife: ['knife', 'knife_ct', 'knife_t'],
  smoke: ['smokegrenade', 'smoke'],
  flash: ['flashbang', 'flash'],
  he: ['hegrenade', 'he'],
  inc: ['incgrenade', 'incendiarygrenade', 'molotov'],
  molotov: ['molotov', 'molotovgrenade', 'incgrenade'],
  decoy: ['decoygrenade', 'decoy'],
  galil: ['galil', 'galilar'],
  taser: ['taser', 'zeus'],
  sawedoff: ['sawedoff', 'sawed_off'],
};
// HLTV's cart column rule: show the held GUN; knife/grenade moments fall back
// to the last gun the player held (a rifle/pistol/awp — never knife or nades)
const WPN_NON_GUN = /(knife|smoke|flash|hegrenade|^he$|inc|molotov|decoy|taser|zeus|^c4$|grenade)/;
document.addEventListener('error', (e) => {
  const el = e.target;
  if (!el || !el.classList || !el.classList.contains('wpn-img')) return;
  const fb = (el.dataset.fb || '').split(',').filter(Boolean);
  if (fb.length) {
    el.dataset.fb = fb.slice(1).join(',');
    el.src = `${WPN}${fb[0]}.png`;
    return;
  }
  el.classList.remove('wpn-img');
  el.style.display = 'none';
  try {
    fetch('/api/debug', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'weapon-img-miss', payload: el.getAttribute('src') }),
    }).catch(() => {});
  } catch {}
}, true);
function weaponImgHtml(wpn, side) {
  const key = normWeapon(wpn);
  if (!key) return '<span></span>';
  const cands = (WPN_FALLBACK[key] || [key]).slice();
  if (key === 'knife') cands.push(side === 'CT' ? 'knife_ct' : 'knife_t');
  const seen = new Set();
  const list = cands.filter((c) => !seen.has(c) && seen.add(c));
  return `<img class="wpn-img" src="${WPN}${list[0]}.png" data-fb="${list.slice(1).join(',')}" title="${esc(key)}">`;
}
function weaponIcon(name, cls = 'playerWeapon') {
  return `<img class="${cls}" src="${WPN}${esc(name)}.png" alt="" loading="lazy"
    onerror="this.style.display='none'">`;
}
function attrIcons(k) {
  let s = '';
  if (k.killerBlind) s += `<img class="kill-attribute" title="击杀者被闪" src="${WPN}shooter_blind.png" onerror="this.style.display='none'">`;
  if (k.attackerInAir) s += `<img class="attackerInAir" title="空中击杀" src="${WPN}attacker_in_air.png" onerror="this.style.display='none'">`;
  if (k.noscope) s += `<img class="kill-attribute" title="无瞄准镜" src="${WPN}noscope.png" onerror="this.style.display='none'">`;
  if (k.throughSmoke) s += `<img class="kill-attribute" title="穿烟击杀" src="${WPN}through_smoke.png" onerror="this.style.display='none'">`;
  if (k.penetrated) s += `<img class="kill-attribute" title="穿墙击杀" src="${WPN}penetration.png" onerror="this.style.display='none'">`;
  return s;
}
function logRowHTML(e) {
  const d = e.data;
  switch (e.type) {
    case 'Kill': {
      const assist = e.assist
        ? `<span class="kp-plus">+</span><span class="kp-name ${sideClass(e.assist.assisterSide)}" title="Assist">${esc(e.assist.assisterNick)}</span>`
        : '';
      const flash = d.flasherNick
        ? `<span class="kp-plus">+</span><img class="kp-att" src="${WPN}flashbang.png" title="Flash assist" onerror="this.style.display='none'"><span class="kp-name ${sideClass(d.flasherSide)}">${esc(d.flasherNick)}</span>`
        : '';
      const hs = d.headShot ? `<img class="kp-att" title="爆头" src="${WPN}headshot.png" onerror="this.style.display='none'">` : '';
      return `<div class="kill-pill"><span class="kp-row">`
        + `<span class="kp-name ${sideClass(d.killerSide)}">${esc(d.killerNick)}</span>`
        + assist + flash
        + weaponIcon(d.weapon, 'kp-weapon')
        + hs
        + attrIcons(d)
        + `<span class="kp-name ${sideClass(d.victimSide)}">${esc(d.victimNick)}</span>`
        + `</span></div>`;
    }
    case 'RoundEnd': {
      const [txt, cls] = WIN_TEXT[d.winType] || [esc(d.winType), 'spectator'];
      const win = d.winner === 'TERRORIST' ? `<span class="tplayer">T</span>` : `<span class="ctplayer">CT</span>`;
      return `<div class="pill round-pill"><span class="kp-row">Round over - Winner: ${win} `
        + `(<span class="tplayer">${d.terroristScore}</span> - <span class="ctplayer">${d.counterTerroristScore}</span>) - `
        + `<span class="${cls}">${txt}</span></span></div>`;
    }
    case 'RoundStart':
      return `<div class="pill start-pill">Round started</div>`;
    case 'BombPlanted':
      return `<div class="pill bomb-pill"><span class="kp-row"><span class="tplayer">${esc(d.playerNick)}</span> `
        + `<img class="kp-att" src="${WPN}bombplant.png" onerror="this.style.display='none'">`
        + `planted the bomb on ${esc(d.bombSite)} (<span class="tplayer">${d.tPlayers}</span>on<span class="ctplayer">${d.ctPlayers}</span>)</span></div>`;
    case 'BombDefused':
      return `<div class="pill round-pill"><span class="kp-row"><span class="ctplayer">${esc(d.playerNick)}</span> `
        + `<img class="kp-att" src="${WPN}defusekit.png" onerror="this.style.display='none'">defused the bomb</span></div>`;
    case 'Suicide':
      return `<div class="pill"><span class="kp-row"><span class="${sideClass(d.side)}">${esc(d.playerNick)}</span> committed suicide</span></div>`;
    case 'PlayerJoin':
      return `<div class="pill join-pill">${esc(d.playerNick)} joined the game</div>`;
    case 'PlayerQuit':
      return `<div class="pill join-pill"><span class="${sideClass(d.playerSide)}">${esc(d.playerNick)}</span> quit the game</div>`;
    case 'Fact': {
      const nick = d.playerNick && !new RegExp(`(^|[^\\w])${d.playerNick.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w])`, 'i').test(d.headline)
        ? `${d.playerNick}: ` : '';
      const details = d.details && !['on-pace', 'comeback'].includes(d.type) ? ` <span class="fact-details">- ${esc(d.details)}</span>` : '';
      return `<div class="pill fact-pill"><span class="kp-row">${esc(nick)}${esc(d.headline)}${details}</span></div>`;
    }
    case 'MatchStarted':
    case 'Restart':
    case 'Assist':
      return null; // not rendered (map change tracked elsewhere)
    default:
      return `<div class="pill start-pill">${esc(e.type)}</div>`;
  }
}
function renderLog(mc) {
  if (!mc.log.length) {
    const entry = listEntry(mc.listId);
    const unix = entry?.unix || 0;
    let msg = '暂无 log 数据';
    if (unix && unix > Date.now() + 60e3) {
      const mins = Math.round((unix - Date.now()) / 60000);
      msg = `比赛尚未开始 · ${fmtRowTime(entry)} 开赛（约 ${mins >= 60 ? Math.floor(mins / 60) + ' 小时 ' + (mins % 60) + ' 分' : mins + ' 分钟'} 后）`;
    } else if (mc.status === 'off') {
      msg = '连接已断开，正在重连…';
    } else if (mc.status === 'waiting') {
      msg = '已连接 HLTV 实时通道；暂时没有数据推送（未开赛、局间休息或刚结束时会出现，HLTV 开始推送后自动刷新）';
    } else {
      msg = '已连接实时通道，等待比赛数据推送…';
    }
    logEl.innerHTML = `<div class="map-offline">${esc(msg)}</div>`;
    return;
  }
  const n = mc.log.length;
  const frag = [];
  for (let i = n - 1, rows = 0; i >= 0 && rows < RENDER_ROWS; i--) {
    const html = logRowHTML(mc.log[i]);
    if (html === null) continue;
    frag.push(`<div class="logRow">${html}</div>`);
    rows++;
  }
  logEl.innerHTML = frag.join('') || '<div class="map-offline">暂无 log 数据</div>';
}

/* ---------- minimap ---------- */
function proj(g, map, width) {
  const m = MAPS[map];
  if (!m) return null;
  const rs = width / 1024;
  const x = ((g[0] + Math.abs(m.xo)) / m.s) * rs;
  const y = Math.abs(((g[1] - Math.abs(m.yo)) / m.s - m.cy) * rs);
  return [x, y];
}
function currentRoundEntries(mc) {
  // events after the last RoundStart / MatchStarted / Restart
  let cut = 0;
  for (let i = mc.log.length - 1; i >= 0; i--) {
    const t = mc.log[i].type;
    if (t === 'RoundStart' || t === 'MatchStarted' || t === 'Restart') { cut = i; break; }
  }
  return mc.log.slice(cut + 1);
}
function renderMatch(mc) {
  if (!mc || mc.listId !== activeId) return;
  renderScorebar(mc);
  renderLog(mc);
  renderMinimap(mc);
  renderPlayerBar(mc);
  renderScoreboard(mc);
}
let mmMarkers = []; // uniqueId of already-drawn kill markers
let mmMap = ''; let mmWidth = 0; let mmBomb = {};
let mmSig = '';    // signature of the marker layer (rebuilt only on change)
let mmFor = '';    // which match the minimap layers belong to

function renderMinimap(mc) {
  if (mmFor !== mc.listId) { mmFor = mc.listId; mmMap = ''; mmSig = ''; } // force rebuild, avoid cross-match leftovers
  const map = mc.sb?.mapName || mc.log.map((e) => e.type === 'MatchStarted' && e.data?.map).find(Boolean) || '';
  mapNameEl.textContent = map ? (MAP_LABEL[map] || map) : 'Minimap';
  // panel backdrop: the map overview image (same source as the scoreboard
  // topbar), dimmed behind the radar so the minimap panel always shows the
  // corresponding map even around the square radar canvas
  if (MAPS[map]) {
    if (minimapEl.dataset.bgMap !== map) {
      minimapEl.dataset.bgMap = map;
      minimapEl.style.backgroundImage =
        `linear-gradient(rgba(9,12,15,.40), rgba(9,12,15,.40)), url('/api/hltvimg?name=${map}.png')`;
    }
  } else if (minimapEl.dataset.bgMap) {
    minimapEl.dataset.bgMap = '';
    minimapEl.style.backgroundImage = '';
  }
  // bomb state: only valid while the round is still running
  const ent = currentRoundEntries(mc);
  const bomb = { planted: false, defused: false, exploded: false, site: null };
  for (const e of ent) {
    if (e.type === 'BombPlanted') { bomb.planted = true; bomb.site = e.data.bombSite; bomb.defused = false; bomb.exploded = false; }
    if (e.type === 'BombDefused') { bomb.planted = false; bomb.defused = true; }
    if (e.type === 'RoundEnd' && e.data.winType === 'Target_Bombed') { bomb.exploded = true; bomb.planted = false; }
    if (e.type === 'RoundEnd' && e.data.winType !== 'Target_Bombed') { bomb.planted = false; }
  }
  bombStateEl.className = bomb.defused ? 'defused' : (bomb.exploded ? 'exploded' : bomb.planted ? 'planted' : '');
  bombStateEl.textContent = bomb.defused ? '炸弹已拆除' : bomb.exploded ? '炸弹爆炸' : bomb.planted ? `炸弹已安放 (${bomb.site})` : '';
  mmBomb = bomb;

  // faded map behind the whole stage, like HLTV's page background
  const bg = $('#logBg');
  if (bg && bg.dataset.map !== map && MAPS[map]) {
    bg.dataset.map = map;
    bg.innerHTML = `<img src="${MINIMAP_BASE}${MAPS[map].img}" alt="" onerror="this.remove()">`;
  } else if (bg && !MAPS[map] && bg.dataset.map) {
    bg.dataset.map = ''; bg.innerHTML = '';
  }

  if (!MAPS[map]) {
    minimapEl.innerHTML = `<div class="map-offline">${map ? `暂不支持地图 ${esc(map)}` : '等待比赛数据…'}</div>`;
    mmMap = ''; mmMarkers = []; mmSig = ''; resetDots();
    return;
  }
  const width = Math.min(minimapEl.clientWidth || 360, minimapEl.clientHeight || 360);
  mmWidth = width;
  const m = MAPS[map];
  if (mmMap !== map) {
    // map change: rebuild base layers, drop all markers and dots
    mmMap = map; mmMarkers = []; mmSig = ''; resetDots();
    minimapEl.innerHTML = `<div class="mm-wrap" style="width:${width}px;height:${width}px">`
      + `<img class="map-img" src="${MINIMAP_BASE}${m.img}" width="${width}" onerror="this.replaceWith('地图图片加载失败')">`
      + `<div class="mm-markers"></div><div class="mm-dots"></div></div>`;
  }
  const wrap = minimapEl.querySelector('.mm-wrap');
  if (!wrap) return;
  wrap.style.width = wrap.style.height = width + 'px';
  const imgEl = wrap.querySelector('.map-img');
  if (imgEl) imgEl.setAttribute('width', width);

  // marker layer: rebuild only when the round event set actually changed
  // (scoreboard spam arrives ~1/s and must not re-render kill icons)
  const sig = map + '|' + ent.length + '|' + (bomb.planted ? bomb.site : '') + (bomb.defused ? 'd' : '') + (bomb.exploded ? 'x' : '');
  if (sig !== mmSig) {
    mmSig = sig;
    const parts = [];
    for (const e of ent) {
      if (e.type !== 'Kill') continue;
      const k = e.data;
      const uid = 'k' + k.eventId;
      const isNew = !mmMarkers.includes(uid);
      if (isNew) mmMarkers.push(uid);
      if (k.victimX == null) continue;
      const ageCls = isNew ? ' fading' : ' old';
      const vp = proj([k.victimX, k.victimY], map, width);
      if (vp) {
        parts.push(`<div class="mm-marker${ageCls}" style="left:${vp[0]}px;top:${vp[1]}px">`
          + `<svg class="mm-cross pop ${k.victimSide === 'TERRORIST' ? 'terrorist' : 'counter-terrorist'}" viewBox="0 0 8.64 8.64"><polygon points="8.49,0.93 5.1,4.32 8.49,7.71 8.49,8.49 7.71,8.49 4.32,5.1 0.93,8.49 0.15,8.49 0.15,7.71 3.54,4.32 0.15,0.93 0.15,0.15 0.93,0.15 4.32,3.54 7.71,0.15 8.49,0.15"></polygon></svg></div>`);
      }
      const kp = k.killerX != null ? proj([k.killerX, k.killerY], map, width) : null;
      if (kp && k.weapon) {
        parts.push(`<div class="mm-marker${ageCls}" style="left:${kp[0]}px;top:${kp[1]}px">`
          + `<img class="mm-weapon pop" src="${WPN}${(k.killerSide === 'TERRORIST' ? 't/' : 'ct/')}${esc(k.weapon)}.png" onerror="this.style.display='none'"></div>`);
      }
    }
    if (mmMarkers.length > 200) mmMarkers = mmMarkers.slice(-100);
    // bomb marker at the site while planted
    if (bomb.planted && !bomb.defused && !bomb.exploded && bomb.site && SITES[map]) {
      const bp = proj(SITES[map][bomb.site] || SITES[map].A, map, width);
      if (bp) parts.push(`<div class="mm-marker" style="left:${bp[0]}px;top:${bp[1]}px"><span class="mm-bomb-pulse"></span></div>`);
    }
    wrap.querySelector('.mm-markers').innerHTML = parts.join('');
  }
  renderPositions();
}

/* ---------- live player dots: avatar chips tweened with rAF ---------- */
const dotState = new Map(); // steamId -> {el, hpEl, gx, gy, x, y}
let dotLayer = null;

function resetDots() {
  for (const ds of dotState.values()) ds.el.remove();
  dotState.clear();
  dotLayer = null;
}

function faceHtml(url, nick, cls) {
  const initial = esc((nick || '?').charAt(0).toUpperCase());
  if (!url) return `<span class="${cls}-fb">${initial}</span>`;
  return `<img class="${cls}" src="${esc(url)}" data-i="${initial}" loading="lazy"`
    + ` onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'${cls}-fb',textContent:this.dataset.i}))">`;
}

function renderPositions() {
  const mc = matches.get(activeId);
  if (!mc || !mc.posPlayers || !mc.posPlayers.length || !mmMap) return;
  const wrap = minimapEl.querySelector('.mm-wrap');
  if (!wrap) return;
  if (!dotLayer || dotLayer.parentNode !== wrap) dotLayer = wrap.querySelector('.mm-dots');
  if (!dotLayer) return;
  const seen = new Set();
  for (const pl of mc.posPlayers) {
    // weapon bookkeeping runs for every snapshot, alive or dead — the
    // scoreboard table reads it (HLTV's scoreboard payload has no weapon field)
    if (!mc.weaponBySteam) mc.weaponBySteam = {};
    if (!mc.weaponByNick) mc.weaponByNick = {};
    if (pl.weapon) {
      mc.weaponBySteam[pl.id] = pl.weapon;
      if (pl.name) mc.weaponByNick[pl.name] = pl.weapon;
      // remember the last held GUN per player (for the HLTV-style fallback)
      const wkey = normWeapon(pl.weapon);
      if (wkey && !WPN_NON_GUN.test(wkey)) {
        if (!mc.lastGunBySteam) mc.lastGunBySteam = {};
        mc.lastGunBySteam[pl.id] = wkey;
      }
    }
    if (!pl.alive) continue; // dead players leave their kill X behind instead
    if (!Number.isFinite(pl.x) || !Number.isFinite(pl.y)) continue;
    const sid = pl.id;
    seen.add(sid);
    let ds = dotState.get(sid);
    if (!ds) {
      const el = document.createElement('div');
      el.className = 'mm-dot ' + (pl.side === 'TERRORIST' ? 't' : 'ct');
      el.title = pl.name;
      el.innerHTML = '<span class="mm-dot-core"></span>'
        + `<span class="mm-dot-name">${esc(pl.name || '')}</span>`
        + '<span class="mm-dot-c4" hidden>' + C4_SVG + '</span>';
      ds = { el, gx: pl.x, gy: pl.y, x: 0, y: 0, nick: pl.name, hp: pl.hp, hasBomb: pl.hasBomb };
      const pt = proj([ds.gx, ds.gy], mmMap, mmWidth) || [0, 0];
      ds.x = pt[0]; ds.y = pt[1]; // new dots appear at their real spot, no fly-in
      el.style.transform = `translate(${pt[0]}px,${pt[1]}px)`;
      dotState.set(sid, ds);
      dotLayer.appendChild(ds.el);
    } else {
      ds.gx = pl.x; ds.gy = pl.y;
    }
    ds.hp = pl.hp;
    ds.el.title = pl.name + (pl.hp ? ` · ${pl.hp} HP` : '');
    const c4 = ds.el.querySelector('.mm-dot-c4');
    if (c4) c4.hidden = !pl.hasBomb;
  }
  for (const [sid, ds] of [...dotState]) {
    if (!seen.has(sid)) { ds.el.remove(); dotState.delete(sid); }
  }
  // the scoreboard renders weapons from this snapshot map — when a new
  // snapshot teaches us a weapon the table didn't have, refresh it once
  // (buy/drop only changes a few times per round, so this is cheap)
  const wpnSig = JSON.stringify(mc.weaponBySteam);
  if (wpnSig !== mc._wpnSig) {
    mc._wpnSig = wpnSig;
    if (mc.sb) renderScoreboard();
  }
  // live bomb position (game coordinates from the positions stream)
  let bombEl = wrap.querySelector('.mm-bomb-live');
  if (mmBomb.planted && !mmBomb.defused && !mmBomb.exploded && Array.isArray(mc.posBomb)) {
    const bp = proj([mc.posBomb[0], mc.posBomb[1]], mmMap, mmWidth);
    if (bp) {
      if (!bombEl) {
        bombEl = document.createElement('div');
        bombEl.className = 'mm-bomb-live';
        bombEl.innerHTML = '<span class="mm-bomb-pulse"></span>';
        wrap.appendChild(bombEl);
      }
      bombEl.style.left = bp[0] + 'px';
      bombEl.style.top = bp[1] + 'px';
    }
  } else if (bombEl) bombEl.remove();
}

function tickDots() {
  if (!mmMap || dotState.size === 0) return;
  const wrap = minimapEl.querySelector('.mm-wrap');
  if (!wrap || !wrap.isConnected) return;
  for (const ds of dotState.values()) {
    const tp = proj([ds.gx, ds.gy], mmMap, mmWidth);
    if (!tp) continue;
    // exponential chase: positions arrive ~1/s, the chip glides to the target
    ds.x += (tp[0] - ds.x) * 0.14;
    ds.y += (tp[1] - ds.y) * 0.14;
    ds.el.style.transform = `translate(${ds.x.toFixed(1)}px,${ds.y.toFixed(1)}px)`;
  }
}

/* ---------- player bar: both rosters with avatars, K/A/D, hp ---------- */
let pbSig = '';
function renderPlayerBar(mc) {
  const sb = mc.sb;
  if (!sb || !sb.ctTeamName) { playerBarEl.classList.add('hidden'); pbSig = ''; return; }
  playerBarEl.classList.remove('hidden');
  const card = (p) => {
    const nick = p.nick || p.name || '?';
    const kad = `${p.score ?? 0} ${p.assists ?? 0} ${p.deaths ?? 0}`;
    return `<div class="pb-player${p.alive ? '' : ' dead'}">`
      + `<div class="pb-avatar">${faceHtml(mc.meta?.pictures?.[String(nick).toLowerCase()], nick, 'pb-face')}`
      + (p.alive ? `<span class="pb-hp${p.hp < 30 ? ' low' : ''}">${p.hp}</span>` : `<span class="pb-dead">✕</span>`)
      + (p.hasDefusekit ? `<img class="pb-kit" src="${WPN}defusekit.png" title="拆弹器" onerror="this.remove()">` : '')
      + `</div>`
      + `<div class="pb-kad">${kad}</div>`
      + `<div class="pb-kad-label">K&nbsp;&nbsp;A&nbsp;&nbsp;D</div>`
      + `<div class="pb-nick">${esc(nick)}</div>`
      + `</div>`;
  };
  // rebuild only when something visible changed (scoreboard arrives ~1/s)
  const sig = JSON.stringify([
    mc.listId, !!mc.meta, mc.meta ? Object.keys(mc.meta.pictures || {}).length : 0,
    teamName(mc, 'ct'), teamName(mc, 't'),
    (sb.CT || []).map((p) => [p.nick || p.name, p.score, p.assists, p.deaths, p.alive, p.hp, p.hasDefusekit]),
    (sb.TERRORIST || []).map((p) => [p.nick || p.name, p.score, p.assists, p.deaths, p.alive, p.hp, p.hasDefusekit]),
  ]);
  if (sig === pbSig) return;
  pbSig = sig;
  playerBarEl.innerHTML = `
    <div class="pb-team ct"><div class="pb-name">${esc(teamName(mc, 'ct'))}</div><div class="pb-roster">${(sb.CT || []).map(card).join('')}</div></div>
    <div class="pb-team t"><div class="pb-name">${esc(teamName(mc, 't'))}</div><div class="pb-roster">${(sb.TERRORIST || []).map(card).join('')}</div></div>`;
}

/* ---------- scoreboard table (HLTV scoreboard page style) ---------- */
const SKULL_SVG = '<svg class="sb-skull" viewBox="0 0 16 16"><path d="M8 1a6 5.5 0 0 0-6 5.5c0 2.2 1.2 3.7 2.5 4.6V14h2v-1.5h1V14h1.5v-1.5h1V14h2v-2.9C13.8 10.2 14 8.7 14 6.5A6 5.5 0 0 0 8 1zM5.5 8.2a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8zm5 0a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8z"/></svg>';
// C4 status icon for the topbar clock: gray + slash = not planted (CSS tints
// .time.bomb-live red and hides the slash)
const C4_SVG = '<svg viewBox="0 0 16 16"><rect x="2.5" y="3.5" width="11" height="9.5" rx="1.4" fill="currentColor"/><rect x="4.4" y="5.4" width="3.6" height="2.6" rx="0.4" fill="rgba(0,0,0,.55)"/><path d="M9.6 6.7h2.4M4.4 10.6h7.2" stroke="rgba(0,0,0,.55)" stroke-width="1.1"/><path class="bombSlash" d="M2.2 14.2 13.8 1.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
// inline round-history win icons (color via currentColor, tinted by .wct/.wt)
const WIN_SVG = {
  // CT elimination win — skull
  skull: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M8 1a6 5.5 0 0 0-6 5.5c0 2.2 1.2 3.7 2.5 4.6V14h2v-1.5h1V14h1.5v-1.5h1V14h2v-2.9C13.8 10.2 14 8.7 14 6.5A6 5.5 0 0 0 8 1zM5.5 8.2a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8zm5 0a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8z"/></svg>',
  // spare bomb glyph (unused in history; T elimination uses the yellow skull)
  // bomb planted but round still live (unused in history, kept for reuse)
  bomb: '<svg viewBox="0 0 16 16"><circle cx="6.6" cy="10" r="4.6" fill="currentColor"/><path d="M9.8 6.6 12.6 3.8" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/><path d="M11.8 2.4 14.8 3.6" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linecap="round"/><path d="M14 5.8 15.4 3.2" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linecap="round"/></svg>',
  // time ran out — stopwatch
  clock: '<svg viewBox="0 0 16 16"><circle cx="8" cy="9" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 6V9l2.3 1.5" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/><path d="M6.2 1.4h3.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M8 1.6v1.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  // bomb defused — wire cutters, jaws pointing up-left, handles spreading
  // down-left and right (matches HLTV's scoreboard2 defuse icon)
  defuse: '<svg viewBox="0 0 16 16"><g stroke="currentColor" fill="none" stroke-width="1.7" stroke-linecap="round"><path d="M3.1 2.7 6.1 5.9"/><path d="M4.9 1.8 6.3 5.7"/><path d="M6.2 6C5.5 8.6 4.7 10.6 3.6 12.7"/><path d="M6.3 5.9C8.6 6.4 10.7 7.2 12.7 8.6"/></g></svg>',
  // bomb exploded — starburst
  explode: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M8 .8 9.5 4.4 13.2 1.8l-1.4 3.6 3.9.8-3.3 1.9 2.4 2.9-3.9-.6.6 3.9-2.9-2.4L8 15.2 6.8 11.6l-3.2 1.9.9-3.8L.5 8.9l3.6-1.2L2.6 4l3.5 1z"/></svg>',
  // time ran out — shield
  shield: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M8 1l6 2.2v4.4C14 11.5 11.4 14 8 15 4.6 14 2 11.5 2 7.6V3.2z"/></svg>',
};
let sbSig = '';

function renderScoreboard(mc) {
  const sb = mc.sb;
  if (!sbUsable(sb) || isPreMatch(mc)) {
    // keep the scoreboard section in place (log module must not expand upward);
    // show a status line inside the empty body instead
    sbSectionEl.classList.remove('hidden');
    sbColHostEl.classList.remove('no-sb');
    sbSig = '';
    const entry = listEntry(mc.listId);
    const unix = entry?.unix || 0;
    let msg = '等待计分板数据…';
    if (unix && unix > Date.now() + 60e3) {
      const mins = Math.round((unix - Date.now()) / 60000);
      msg = `比赛尚未开始 · ${fmtRowTime(entry)} 开赛（约 ${mins >= 60 ? Math.floor(mins / 60) + ' 小时 ' + (mins % 60) + ' 分' : mins + ' 分钟'} 后）`;
    }
    // topbar embedded over the (empty) map background — same three-slot layout
    sbBodyEl.innerHTML = `<div class="scoreboard">`
      + `<div class="standard-box backgroundContainer sb-bg-empty">`
      + `<div class="topbarBg">`
      + `<div class="round"><span class="roundText">R: <span class="currentRoundText">-</span></span></div>`
      + `<div class="score scoreText sb-notstart"><span>未开始</span></div>`
      + `<div class="time"><div class="timeText"><span>${esc(unix ? fmtRowTime(entry) : '--:--')}</span></div></div>`
      + `</div>`
      + `<div class="sb-placeholder">${esc(msg)}</div>`
      + `</div></div>`;
    return;
  }
  sbSectionEl.classList.remove('hidden');
  sbColHostEl.classList.remove('no-sb');
  // weapon shown right after the player's name = what he is holding/bought.
  // Preferred source: the scoreboard payload's own per-player weapon field;
  // fallback: the positions stream (weaponBySteam). Image key normalized by
  // module-level normWeapon() with the fallback chain in weaponImgHtml().
  const weaponOf = (p) => {
    const cur = normWeapon(p.weapon)
      || normWeapon((mc.weaponBySteam || {})[p.steamId])
      || normWeapon((mc.weaponByNick || {})[p.nick || p.name]);
    // HLTV rule: guns only — while holding knife/grenades show the last gun
    if (cur && !WPN_NON_GUN.test(cur)) return cur;
    return normWeapon((mc.lastGunBySteam || {})[p.steamId]) || cur;
  };
  // round state: "Round over" between a RoundEnd and the next RoundStart
  let roundState = 'live';
  for (let i = mc.log.length - 1; i >= 0; i--) {
    const t = mc.log[i].type;
    if (t === 'RoundStart' || t === 'MatchStarted' || t === 'Restart') { roundState = 'live'; break; }
    if (t === 'RoundEnd') { roundState = 'over'; break; }
  }
  const ent = currentRoundEntries(mc);
  const map = (sb.mapName || '').toLowerCase();

  const weaponsBase = 'https://www.hltv.org/img/static/scoreboard/weapons/';
  const sb2Base = 'https://www.hltv.org/img/static/scoreboard2/';

  // per-round results for the history strip — CURRENT map only (the log keeps
  // accumulating across map changes in bo3/bo5), matching HLTV which resets
  // the strip every map; one win-type icon per round, no weapon images
  let mapStart = -1;
  for (let i = mc.log.length - 1; i >= 0; i--) {
    if (mc.log[i].type === 'MatchStarted') { mapStart = i; break; }
  }
  const rounds = [];
  for (const e of mc.log.slice(mapStart + 1)) {
    if (e.type === 'RoundEnd') rounds.push({ winner: e.data.winner, winType: e.data.winType });
  }
  // per-round win icons, drawn inline (HLTV's scoreboard2 asset names are
  // unreliable → 404 → blank); tint follows the winning side:
  // skull = elimination win (both sides), explosion = bombed, pliers = defused,
  // stopwatch = time ran out
  const WIN_ICON = {
    Bomb_Defused: 'defuse',
    Target_Bombed: 'explode',
    CTs_Win: 'skull',
    Target_Saved: 'clock',
    Terrorists_Win: 'skull',
  };
  // HLTV's strip: one chronological slot per round (left → right); the icon
  // sits on the row of the winning TEAM — top row = the team in the CT table
  // right now. RoundEnd only tells the winning SIDE at that moment, so map it
  // back through the side swaps (MR12: swap after round 12; OT MR3: swaps
  // after 24, 27, 30, …). A swap that happened between round r and now flips
  // round r's sides relative to the current table layout.
  // Validated against HLTV's own strip: first-half T-side bombing wins land
  // on the top row, second-half T-side elimination wins on the bottom row.
  const total = rounds.length;
  // swaps that happened AFTER round r (halftime after 12; OT every 3 rounds
  // starting after 24) — parity tells whether round r's sides were flipped
  // relative to the current table layout
  const swapsAfter = (r) => {
    let cnt = 0;
    if (total >= 13 && r <= 12) cnt++;                          // halftime swap
    for (let b = 24; b + 1 <= total; b += 3) if (b >= r) cnt++; // OT swaps
    return cnt;
  };
  const flippedAt = (r) => swapsAfter(r) % 2 === 1;
  const iconTop = (rIdx, winnerSide) => (winnerSide === 'CT') !== flippedAt(rIdx);
  // fixed pitch like HLTV's strip (~38px, shrinks only in narrow columns);
  // slots pack from the left and do not stretch across the full width
  // HLTV draws the half/OT dividers at FIXED slots from the very first round —
  // the 12|13 line is always there even before round 13 is played. Derive it
  // from the slot index, not from how many rounds happened so far.
  const isBoundarySlot = (roundNo) =>
    roundNo === 13 || (roundNo >= 25 && (roundNo - 25) % 3 === 0); // halftime; OT every 3
  const roundSlot = (r, i) => {
    const roundNo = i + 1;
    const sep = isBoundarySlot(roundNo) ? '<div class="dsep"></div>' : '';
    if (!r) return `${sep}<div class="dslot empty"></div>`; // future round: keep the pitch
    const tint = r.winner === 'CT' ? 'wct' : 'wt';
    const kind = WIN_ICON[r.winType] || 'skull';
    const rowCls = iconTop(roundNo, r.winner) ? 'rowCT' : 'rowT';
    return `${sep}<div class="dslot ${rowCls}" title="R${roundNo} · ${esc(r.winType || '')}"><span class="dwin ${tint}">${WIN_SVG[kind]}</span></div>`;
  };
  // always render through the halftime slot so the 12|13 divider is visible
  const slotCount = Math.max(13, rounds.length);
  const historyHtml = `<div class="roundHistory"><div class="dline">`
    + `${Array.from({ length: slotCount }, (_, i) => roundSlot(rounds[i], i)).join('')}</div></div>`;

  const teamTable = (sideKey, headerCls, playerCls, label, logoUrl) => {
    const headRow = `<thead class="${headerCls}"><tr class="row">`
      + `<td colspan="2" class="identityColumns"><div class="teamName">${logoHtml(logoUrl, label, 'sb-team-logo')}<span class="sb-team-label">${esc(label)}</span></div></td>`
      + `<td class="statCell weaponCell"><img src="${weaponsBase}buy.png"></td>`
      + `<td class="statCell hpCell topCell"><img src="${weaponsBase}health.png"></td>`
      + `<td class="statCell armorCell"><img src="${weaponsBase}kevlar_helmet.png"></td>`
      + `<td class="statCell moneyCell">$</td>`
      + `<td class="statCell killCell">K</td>`
      + `<td class="statCell assistCell">A</td>`
      + `<td class="statCell deathCell">D</td>`
      + `<td class="statCell adrCell">ADR</td>`
      + `</tr></thead>`;
    const rows = (sb[sideKey] || []).map((p) => {
      const hp = Math.max(0, Math.min(100, p.hp | 0));
      const hpCls = hp >= 70 ? 'hp-high' : hp >= 35 ? 'hp-medium' : 'hp-low';
      const armor = p.helmet ? 'kevlar_helmet.png' : p.kevlar ? 'kevlar.png' : '';
      return `<tr class="row player ${playerCls}${p.alive ? '' : ' playerDeadText'}">`
        + `<td class="identityColumns"><div class="nameCell">${esc(p.nick || p.name || '?')}</div></td>`
        + `<td class="statCell defuseKit">${p.hasDefusekit ? `<img src="${weaponsBase}defusekit.png" title="有拆弹器">` : '<span></span>'}</td>`
        + `<td class="statCell weaponCell">${p.alive ? weaponImgHtml(weaponOf(p), sideKey) : '<span></span>'}</td>`
        + `<td class="statCell hpCell bar"><div class="hp-column"><span class="hp-text">${hp}</span><div class="hp-remaining ${hpCls}" style="width:${hp}%"></div><div class="hp-full" style="width:${100 - hp}%"></div></div></td>`
        + `<td class="statCell armorCell">${armor ? `<img src="${weaponsBase}${armor}">` : '<span></span>'}</td>`
        + `<td class="statCell moneyCell">${p.alive ? '$' + (p.money ?? 0) : '$0'}</td>`
        + `<td class="statCell killCell">${p.score ?? 0}</td>`
        + `<td class="statCell assistCell">${p.assists ?? 0}</td>`
        + `<td class="statCell deathCell">${p.deaths ?? 0}</td>`
        + `<td class="statCell adrCell">${(p.damagePrRound ?? 0).toFixed(1)}</td>`
        + `</tr>`;
    }).join('');
    return `<table class="team"><thead class="${headerCls}">${headRow}</thead><tbody>${rows}</tbody></table>`;
  };

  const clockInfo = clockNow(mc);
  const timeCls = clockInfo.bomb ? ' bomb-live' : '';

  const sig = JSON.stringify([
    mc.listId, sb.currentRound, map, sb.counterTerroristScore, sb.terroristScore, roundState, clockInfo.bomb,
    (sb.CT || []).map((p) => [p.nick || p.name, p.score, p.assists, p.deaths, p.alive, p.hp, p.helmet, p.kevlar, p.money, p.damagePrRound, weaponOf(p)]),
    (sb.TERRORIST || []).map((p) => [p.nick || p.name, p.score, p.assists, p.deaths, p.alive, p.hp, p.helmet, p.kevlar, p.money, p.damagePrRound, weaponOf(p)]),
    ent.filter((e) => e.type === 'Kill').length, ent.some((e) => e.type === 'RoundEnd' && e.data.winType === 'Target_Bombed'),
  ]);
  if (sig === sbSig) return;
  sbSig = sig;
  // keep the match list in sync with the live scoreboard — covers matches
  // whose list-score watcher delivered nothing (just-started maps etc.)
  const entry = listEntry(mc.listId);
  if (entry && entry.live) {
    const ctN = teamName(mc, 'ct');
    const tN = teamName(mc, 't');
    const a = sb.counterTerroristScore ?? 0;
    const b = sb.terroristScore ?? 0;
    if (entry.team1 === ctN && entry.team2 === tN) patchListScore(entry.id, a, b);
    else if (entry.team1 === tN && entry.team2 === ctN) patchListScore(entry.id, b, a);
  }
  // round / score / clock strip sits ON the map background (HLTV style),
  // inside .backgroundContainer above the team tables
  sbBodyEl.innerHTML = `<div class="scoreboard">`
    + `<div class="standard-box backgroundContainer" style="background-image:url('/api/hltvimg?name=${map}.png')">`
    + `<div class="topbarBg">`
    + `<div class="round"><span class="roundText">R: <span class="currentRoundText">${sb.currentRound ?? '-'}${map ? ' - ' + map : ''}</span></span></div>`
    + `<div class="score scoreText"><div class="ctScore">${sb.counterTerroristScore ?? 0}</div><div class="scoreSeparater">:</div><div class="tScore">${sb.terroristScore ?? 0}</div></div>`
    + `<div class="time${timeCls}"><div class="timeText"><span>${clockInfo.txt}</span></div><div class="bombState" title="${clockInfo.bomb ? 'C4 已安放' : 'C4 未安放'}">${C4_SVG}</div></div>`
    + `</div>`
    + `<div class="content">`
    + teamTable('CT', 'ctTeamHeaderBg', 'ctPlayerBg', teamName(mc, 'ct'), logoFor(mc, 'ct'))
    + historyHtml
    + teamTable('TERRORIST', 'tTeamHeaderBg', 'tPlayerBg', teamName(mc, 't'), logoFor(mc, 't'))
    + `</div></div></div>`;
}

/* ---------- add form ---------- */
/* ---------- picture in picture ---------- */
let pipWindow = null;
function isPipSupported() { return 'documentPictureInPicture' in window; }
async function togglePip() {
  if (isPipSupported()) {
    try {
      const win = await window.documentPictureInPicture.requestWindow({ width: 560, height: 620 });
      // copy styles into the pip document
      for (const sheet of document.styleSheets) {
        try {
          const style = win.document.createElement('style');
          style.textContent = [...sheet.cssRules].map((r) => r.cssText).join('\n');
          win.document.head.appendChild(style);
        } catch {
          if (sheet.href) {
            const link = win.document.createElement('link');
            link.rel = 'stylesheet';
            link.href = sheet.href;
            win.document.head.appendChild(link);
          }
        }
      }
      win.document.title = 'HLTV Game Log';
      win.document.body.className = 'pip';
      win.document.body.append(stageEl);
      pipWindow = win;
      $('#pipBtn').classList.add('active');
      win.addEventListener('pagehide', () => {
        if (pipWindow === win) {
          $('#stageWrap').append(stageEl);
          pipWindow = null;
          $('#pipBtn').classList.remove('active');
          if (activeId) renderMatch(matches.get(activeId));
        }
      }, { once: true });
      return;
    } catch {
      // embedded browsers may refuse the PiP window — fall through to popup
    }
  }
  // fallback: a second, fully live instance in a popup window
  const w = window.open(location.origin + '/', 'gamelog-pip', 'width=580,height=660');
  if (!w) alert('弹窗被浏览器拦截，请允许弹窗后重试（或使用支持画中画的 Chrome/Edge）');
}
$('#mlToggleBtn').addEventListener('click', () => {
  document.body.classList.toggle('show-ml');
  if (activeId) renderMinimap(matches.get(activeId));
});
/* 小窗: compact mini-window mode (desktop shell only) */
/* desktop shell detection: /api/shell decides which buttons exist.
   Everything routes over plain HTTP to the shell server (no pywebview bridge). */
let desktopMode = false;
let topmostOn = false;
async function detectShell() {
  try {
    const shellToken = new URLSearchParams(location.search).get('shell') || '';
    const d = await (await fetch('/api/shell?shell=' + encodeURIComponent(shellToken))).json();
    setDesktopMode(!!d.shell);
    document.body.classList.toggle('compact', !!d.compact);
    placeLogModule();
    if (d.shell) {
      topmostOn = !!d.topmost;
      $('#topBtn').classList.toggle('active', topmostOn);
    }
  } catch {
    setDesktopMode(false);
  }
}
function setDesktopMode(on) {
  if (on === desktopMode) return;
  desktopMode = on;
  $('#topBtn').classList.toggle('hidden', !on);
  // native title bar / borders in the exe: hide the custom chrome and let
  // Windows handle dragging, resizing, min/max/close (no dblclick maximize).
  document.body.classList.toggle('native-frame', on);
  const mlFoot = $('#mlFoot');
  if (mlFoot) mlFoot.classList.toggle('hidden', on); // exe syncs via the ↻ 同步 button
  if (on) {
    // In the exe the outer frame is native, but the toolbar below it is a web
    // surface. Let its empty area drag the window too — only real controls
    // (buttons / inputs) are excluded. No dblclick handler here: max/restore
    // stays with the native title bar to avoid accidental fullscreen.
    const tb = $('#toolbar');
    tb.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('button, input, label, form, a, .win-controls')) return;
      e.preventDefault();
      fetch('/api/win-drag', { method: 'POST' }).catch(() => {});
    });
    fetch('/api/debug', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'desktop-shell', ua: navigator.userAgent.slice(0, 120), t: new Date().toISOString() }),
    }).catch(() => {});
  }
}
detectShell();
async function postAction(path) {
  const r = await fetch(path, { method: 'POST' });
  return r.json();
}
$('#topBtn').addEventListener('click', async () => {
  if (!desktopMode) return;
  try {
    const d = await postAction('/api/toggle-topmost');
    topmostOn = !!d.topmost;
    $('#topBtn').classList.toggle('active', topmostOn);
  } catch (e) { alert('操作失败：' + e); }
});
$('#syncBtn').addEventListener('click', async () => {
  const btn = $('#syncBtn');
  btn.disabled = true;
  btn.classList.add('spinning');
  const startedAt = Date.now();
  try {
    if (desktopMode) {
      await fetch('/api/sync');
      // first sync includes page load — poll until the cache refreshes (max ~50s)
      for (let i = 0; i < 25; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const d = await (await fetch('/api/matches')).json();
        if (d.updatedAt > startedAt - 3000 && d.source === 'desktop-autosync') break;
      }
    } else {
      // browser version: list comes from the server cache via collector/bookmarklet
      await new Promise((r) => setTimeout(r, 600));
    }
  } catch (e) {
    alert('同步失败：' + e);
  }
  btn.disabled = false;
  btn.classList.remove('spinning');
  pollList();
});

/* ---------- match list (from the local sync cache) ---------- */
const mlBody = $('#mlBody');
const mlStatus = $('#mlStatus');
let matchList = [];
let listSig = '';
let bootAutoPicked = false; // auto-open the first live match once, then never steal the user's selection
const DAY = 86400000;
const fmtRowTime = (m) => {
  const score = (m.time || '').match(/^\d{1,2}\s*-\s*\d{1,2}$/);
  if (score) return m.time;
  if (!m.unix) return '';
  const d = new Date(m.unix);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const today = new Date();
  if (d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()) return hhmm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
};
function isScore(m) { return /^\d{1,2}\s*-\s*\d{1,2}$/.test(m.time || ''); }
// score fields scraped from HLTV can be junk like "- (0)" for maps that just
// started — only trust pure numbers
const numScore = (v) => /^\d{1,2}$/.test(String(v ?? '').trim());
async function pollList() {
  try {
    const r = await fetch('/api/matches');
    const d = await r.json();
    matchList = Array.isArray(d.matches) ? d.matches : [];
    rebuildLogoIndex();
    updateLiveWatchers();
    const activeMc = matches.get(activeId);
    if (activeMc) renderScorebar(activeMc);
    const t = d.updatedAt ? new Date(d.updatedAt) : null;
    const p2 = (x) => String(x).padStart(2, '0');
    const tstr = t ? `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())} ${p2(t.getHours())}:${p2(t.getMinutes())}:${p2(t.getSeconds())}` : null;
    mlStatus.textContent = tstr ? `同步于 ${tstr} · ${matchList.length} 场` : '尚未同步';
    renderList();
    // on a fresh launch open the first live match automatically; if nothing is
    // live, stay on the empty hint. Wait for a FRESH sync (the cache loaded at
    // startup is from the previous run and its live flags are stale), then try
    // once only — never override a match the user picked.
    if (!bootAutoPicked && !activeId && d.updatedAt && Date.now() - d.updatedAt < 90 * 1000) {
      bootAutoPicked = true;
      const live = matchList.filter((m) => m.live).sort((a, b) => (a.unix || 0) - (b.unix || 0));
      if (live.length) addMatch(live[0].id);
    }
  } catch {
    mlStatus.textContent = '同步服务不可用';
  }
}
/* split "Some EventGrand Final" (concatenated match-top text from the page's
   small bracket cards) into event name + round suffix */
const ROUND_SUFFIX = /(Grand Final|Semifinal|Quarterfinal|Round of \d+|Round \d+)$/i;
function splitRound(name) {
  const m = (name || '').match(ROUND_SUFFIX);
  if (!m) return { event: (name || '').trim(), round: '' };
  return { event: name.slice(0, m.index).trim() || name.trim(), round: m[0] };
}
/* tournament tier heuristic — big events float to the top of the group list,
   everything else keeps start-time order (tier isn't exposed on /matches) */
function eventTier(name) {
  const n = (name || '').toLowerCase();
  if (/major/.test(n)) return 0;
  if (/\biem\b|katowice|cologne|esports world cup|\bewc\b/.test(n)) return 1;
  if (/blast|\bpgl\b|esl pro league/.test(n)) return 2;
  return 3;
}

/* stable key for a tournament heading, shared by fold-all and renderList */
function normKey(t) { return (t || '').toLowerCase().replace(/[^a-z0-9一-鿿]+/g, ''); }

/* single source of truth for folded groups — re-reading localStorage on every
   render made showTbd toggles occasionally drop the state and re-expand groups */
const collapsedSet = new Set(JSON.parse(localStorage.getItem('gamelog.collapsed') || '[]'));
function saveCollapsed() {
  localStorage.setItem('gamelog.collapsed', JSON.stringify([...collapsedSet]));
}

/* keep the toolbar's fold-all button in sync with the rendered groups */
function updateFoldButton() {
  const btn = $('#mlFoldBtn');
  if (!btn) return;
  const groups = [...mlBody.querySelectorAll('.ml-group')];
  btn.classList.toggle('hidden', groups.length === 0);
  if (!groups.length) return;
  const collapsed = groups.filter((g) => g.classList.contains('collapsed')).length;
  const expandAll = collapsed === groups.length;
  btn.textContent = expandAll ? '展开赛事' : '折叠赛事';
  btn.title = expandAll ? '一键展开所有赛事分组' : '一键折叠所有赛事分组';
}

function renderList() {
  if (!matchList.length) {
    mlBody.innerHTML = '<div class="ml-empty">还没有同步到比赛列表。<br>保持一个 hltv.org 的标签页打开即可自动同步，<br>或在 hltv.org 页面点击书签脚本。</div>';
    updateFoldButton();
    listSig = '';
    return;
  }
  // Skip the rebuild entirely when nothing visible changed — rebuilding
  // mid-click is what made rows shift under the cursor (phantom folds).
  // Live scores are patched in place by handleListScore, so they're excluded.
  const sig = JSON.stringify([
    localStorage.getItem('gamelog.showTbd') === '1',
    localStorage.getItem('gamelog.collapsed') || '',
    matchList.map((m) => [m.id, m.live, m.team1, m.team2, m.unix, m.event]),
  ]);
  if (sig === listSig && mlBody.querySelector('.ml-row')) return;
  listSig = sig;
  const hasTeams = (m) => !!(m.team1 && m.team2);
  const showTbd = localStorage.getItem('gamelog.showTbd') === '1';
  const tbdCount = matchList.filter((m) => !hasTeams(m)).length;
  const tbdEl = $('#mlTbdCount');
  if (tbdEl) tbdEl.textContent = tbdCount ? `(${tbdCount}场)` : '';
  const pool = showTbd ? matchList : matchList.filter(hasTeams);
  const live = pool.filter((m) => m.live);
  // event groups are NOT deduped: live matches stay inside their event too;
  // only long-finished (>2h past start) matches drop out
  const shown = pool.filter((m) => m.live || !m.unix || m.unix > Date.now() - 2 * 3600e3);
  if (!shown.length) {
    mlBody.innerHTML = `<div class="ml-empty">${tbdCount ? `当前 ${tbdCount} 场比赛都还没有确定对阵。<br>` : '没有比赛数据。'}<br>勾选上方"显示未定对阵"可查看全部。</div>`;
    return;
  }
  const rows = [];
  const addRow = (m, isLive) => {
    const noTeams = !m.team1 && !m.team2;
    const { round } = splitRound(m.event || '');
    const teamsHtml = noTeams
      ? `<span class="ml-team t1">${esc(splitRound(m.event || '').event || '对阵未定')}</span>`
      : `<span class="ml-team t1">${logoHtml(m.logo1, m.team1, 'ml-logo')}<span class="ml-name">${esc(m.team1)}</span></span>`
        + `<span class="ml-team t2">${logoHtml(m.logo2, m.team2, 'ml-logo')}<span class="ml-name">${esc(m.team2)}</span></span>`;
    // right column mirrors the two team lines (HLTV style):
    // scored matches show one score per team; upcoming show time + format
    const liveBadge = isLive ? '<span class="live-badge">live</span>' : '';
    const teamsWrap = `<div class="ml-teams${isLive ? ' has-live' : ''}">${liveBadge}${teamsHtml}</div>`;
    let right;
    if (noTeams) {
      right = `<span class="ml-r1">${esc(fmtRowTime(m))}</span>`;
    } else if (isScore(m) || (numScore(m.score1) && numScore(m.score2))) {
      const s1 = numScore(m.score1) ? String(m.score1) : (m.time || '').split('-')[0].trim();
      const s2 = numScore(m.score2) ? String(m.score2) : ((m.time || '').split('-')[1] || '').trim();
      const a = parseInt(s1, 10) || 0, b = parseInt(s2, 10) || 0;
      const c1 = a > b ? ' win' : a < b ? ' lose' : '';
      const c2 = b > a ? ' win' : b < a ? ' lose' : '';
      right = `<span class="ml-score${c1}">${esc(s1)}</span>`
        + `<span class="ml-score${c2}">${esc(s2)}</span>`;
    } else {
      right = `<span class="ml-r1">${esc(fmtRowTime(m))}</span>`
        + (!noTeams && round ? `<span class="ml-meta">${esc(round)}</span>` : '');
    }
    rows.push(`<div class="ml-row${m.id === activeId ? ' active' : ''}" data-id="${m.id}">`
      + `${teamsWrap}`
      + `<div class="ml-right">${right}</div></div>`);
  };
  // group header: click to fold/unfold that event's matches
  const addGroup = (title, ms, liveGroup) => {
    const id = 'g' + title.replace(/[^\w]+/g, '-');
    const hasActive = ms.some((m) => m.id === activeId);
    const evLogo = (ms.find((m) => m.eventLogo) || {}).eventLogo || '';
    const gLogo = evLogo
      ? `<img class="ml-event-logo" src="${esc(evLogo)}" loading="lazy" onerror="this.remove()">`
      : `<span class="ml-event-fb" title="HLTV 未提供该赛事 logo"><svg viewBox="0 0 24 24"><path fill="currentColor" d="M18 4h3v3c0 3.2-2.2 5.6-5.3 6.2A6 6 0 0 1 13 16.8V19h4v2H7v-2h4v-2.2a6 6 0 0 1-2.7-3.6C5.2 12.6 3 10.2 3 7V4h3v2h12V4zM6 6v1c0 2 1.2 3.6 3 4.3V8H6zm12 0h-3v3.3c1.8-.7 3-2.3 3-4.3V6z"/></svg></span>`;
    const isCollapsed = collapsedSet.has(normKey(title));
    rows.push(`<div class="ml-group${hasActive ? ' active-group' : ''}${isCollapsed ? ' collapsed' : ''}" data-group="${esc(id)}">`
      + `<div class="ml-section${liveGroup ? ' live' : ''} ml-group-head" title="点击折叠/展开">`
      + `<span class="ml-group-tag">赛事</span>${gLogo}<span class="ml-group-name">${esc(title)}</span><span class="ml-count">${ms.length}场</span>`
      + `<span class="ml-chev">▾</span></div>`);
    ms.forEach((m) => addRow(m, m.live));
    rows.push('</div>');
  };
  /* pinned live collection: always the first group, collapsible; when there
     are no live matches it stays visible and shows a hint when expanded */
  const LIVE_TITLE = '直播中';
  const liveCollapsed = collapsedSet.has(normKey(LIVE_TITLE));
  const liveActive = live.some((m) => m.id === activeId);
  rows.push(`<div class="ml-group live-group${liveActive ? ' active-group' : ''}${liveCollapsed ? ' collapsed' : ''}" data-group="g-live">`
    + `<div class="ml-section live ml-group-head" title="点击折叠/展开">`
    + `<span class="ml-group-name">${LIVE_TITLE}</span><span class="ml-count">${live.length}场</span>`
    + `<span class="ml-chev">▾</span></div>`);
  if (live.length) {
    live.sort((a, b) => (b.unix || 0) - (a.unix || 0));
    live.forEach((m) => addRow(m, true));
  } else {
    rows.push('<div class="ml-live-empty">暂无进行中的比赛</div>');
  }
  rows.push('</div>');
  // upcoming + live matches grouped by tournament: tier first, then earliest start
  const groups = new Map();
  for (const m of shown) {
    const key = splitRound(m.event || '其他比赛').event || '其他比赛';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const earliest = (ms) => Math.min(...ms.map((m) => m.unix || Number.MAX_SAFE_INTEGER));
  for (const [ev, ms] of [...groups.entries()].sort((a, b) =>
    eventTier(a[0]) - eventTier(b[0]) || earliest(a[1]) - earliest(b[1]))) {
    // inside an event group: live matches first (newest first), then upcoming by start time
    ms.sort((a, b) => ((b.live ? 1 : 0) - (a.live ? 1 : 0))
      || ((a.live ? (b.unix || 0) - (a.unix || 0) : (a.unix || 0) - (b.unix || 0))));
    addGroup(ev, ms, false);
  }
  mlBody.innerHTML = rows.join('');
  updateFoldButton();
  // Only honor clicks whose mousedown started on the same element — if a
  // re-render slips between press and release, the browser fires click on
  // whatever sits at the old position (wrong match / phantom fold).
  mlBody.querySelectorAll('.ml-row').forEach((row) => {
    row.addEventListener('mousedown', () => { row.dataset.md = '1'; });
    row.addEventListener('click', (e) => {
      if (!row.dataset.md) return;
      delete row.dataset.md;
      e.stopPropagation();
      addMatch(row.dataset.id);
    });
  });
  mlBody.querySelectorAll('.ml-group-head').forEach((head) => {
    head.addEventListener('mousedown', () => { head.dataset.md = '1'; });
    head.addEventListener('click', () => {
      if (!head.dataset.md) return;
      delete head.dataset.md;
      head.parentElement.classList.toggle('collapsed');
      const key = normKey(head.querySelector('.ml-group-name')?.textContent || '');
      if (key) {
        if (head.parentElement.classList.contains('collapsed')) collapsedSet.add(key);
        else collapsedSet.delete(key);
        saveCollapsed();
      }
      updateFoldButton();
    });
  });
}
$('#mlShowTbd').addEventListener('change', (e) => {
  localStorage.setItem('gamelog.showTbd', e.target.checked ? '1' : '0');
  $('#mlTbdToggle').classList.toggle('is-on', e.target.checked);
  renderList();
});
$('#mlShowTbd').checked = localStorage.getItem('gamelog.showTbd') === '1';
$('#mlTbdToggle').classList.toggle('is-on', $('#mlShowTbd').checked);

/* one-click fold / unfold every tournament group */
$('#mlFoldBtn').addEventListener('click', () => {
  const groups = [...mlBody.querySelectorAll('.ml-group')];
  if (!groups.length) return;
  const keys = groups.map((g) => normKey(g.querySelector('.ml-group-name')?.textContent || ''));
  const allCollapsed = groups.every((g) => g.classList.contains('collapsed'));
  if (allCollapsed) keys.forEach((k) => collapsedSet.delete(k));
  else keys.forEach((k) => collapsedSet.add(k));
  saveCollapsed();
  renderList();
});

/* ---------- column resize: match list (left) + scoreboard (middle) ---------- */
const leftColEl = $('#leftCol');
const resizer = $('#mlResizer');
const SIDEBAR_DEFAULT = 350;
const SIDEBAR_MIN = 300;
function applySidebarWidth(w) {
  const width = Math.max(SIDEBAR_MIN, Math.min(640, Math.round(w) || SIDEBAR_DEFAULT));
  leftColEl.style.width = width + 'px';
  return width;
}
applySidebarWidth(Number(localStorage.getItem('gamelog.sidebarWidth')) || SIDEBAR_DEFAULT);
let sidebarResizing = false;
resizer.addEventListener('mousedown', (e) => {
  e.preventDefault();
  sidebarResizing = true;
  document.body.classList.add('resizing-col');
});
document.addEventListener('mousemove', (e) => {
  if (!sidebarResizing) return;
  const left = leftColEl.getBoundingClientRect().left;
  applySidebarWidth(e.clientX - left);
});
document.addEventListener('mouseup', () => {
  if (!sidebarResizing) return;
  sidebarResizing = false;
  document.body.classList.remove('resizing-col');
  localStorage.setItem('gamelog.sidebarWidth', parseInt(leftColEl.style.width, 10) || SIDEBAR_DEFAULT);
});
resizer.addEventListener('dblclick', () => {
  localStorage.removeItem('gamelog.sidebarWidth');
  applySidebarWidth(SIDEBAR_DEFAULT);
});

/* scoreboard column resize — fixed width by default; when the window gets
   narrower than the 1320 design width the column shrinks proportionally so
   the minimap/game-log column never gets starved */
const sbColEl = $('#sbCol');
const sbResizer = $('#sbResizer');
const SB_DEFAULT = 400;
const SB_MIN = 320;
const SB_DESIGN_W = 1320; // window width the stored width was chosen at
const MAP_MIN = 340; // keep the minimap column usable when dragging wide
function sbScaleFactor() {
  return window.innerWidth < SB_DESIGN_W ? window.innerWidth / SB_DESIGN_W : 1;
}
function sbMaxWidth() {
  const leftW = (leftColEl && leftColEl.getBoundingClientRect().width) || SIDEBAR_DEFAULT;
  return Math.max(SB_MIN + 40, Math.round(window.innerWidth - leftW - MAP_MIN));
}
function applySbWidth(w) {
  const width = Math.max(SB_MIN, Math.min(sbMaxWidth(), Math.round(w) || SB_DEFAULT));
  sbColEl.style.width = width + 'px';
  return width;
}
// stored value is the width the user picked (at design scale); shrink it with
// the window instead of letting the game-log column absorb the loss
let sbBaseW = Number(localStorage.getItem('gamelog.sbWidth')) || SB_DEFAULT;
function refreshSbWidth() {
  applySbWidth(sbBaseW * sbScaleFactor());
}
refreshSbWidth();
window.addEventListener('resize', refreshSbWidth);
let sbResizing = false;
sbResizer.addEventListener('mousedown', (e) => {
  e.preventDefault();
  sbResizing = true;
  document.body.classList.add('resizing-col');
});
document.addEventListener('mousemove', (e) => {
  if (!sbResizing) return;
  const left = sbColEl.getBoundingClientRect().left;
  const applied = applySbWidth(e.clientX - left);
  sbBaseW = Math.round(applied / sbScaleFactor()); // store at design scale
});
document.addEventListener('mouseup', () => {
  if (!sbResizing) return;
  sbResizing = false;
  document.body.classList.remove('resizing-col');
  localStorage.setItem('gamelog.sbWidth', sbBaseW);
});
sbResizer.addEventListener('dblclick', () => {
  sbBaseW = SB_DEFAULT;
  localStorage.removeItem('gamelog.sbWidth');
  refreshSbWidth();
});

/* scoreboard height vs kill-feed height (the horizontal divider in #sbCol) */
const logResizer = $('#logResizer');
const LOG_SPLIT_DEFAULT = 58; // scoreboard share in %
let logSplit = Number(localStorage.getItem('gamelog.logSplit')) || LOG_SPLIT_DEFAULT;
function applyLogSplit(pct) {
  logSplit = Math.max(20, Math.min(85, Math.round(pct)));
  sbColHostEl.style.setProperty('--sb-split', logSplit + '%');
  sbColHostEl.style.setProperty('--log-split', (100 - logSplit) + '%');
}
applyLogSplit(logSplit);
let logResizing = false;
logResizer.addEventListener('mousedown', (e) => {
  e.preventDefault();
  logResizing = true;
  document.body.classList.add('resizing-row');
});
document.addEventListener('mousemove', (e) => {
  if (!logResizing) return;
  const col = sbColHostEl.getBoundingClientRect();
  if (col.height <= 0) return;
  applyLogSplit((e.clientY - col.top) / col.height * 100);
});
document.addEventListener('mouseup', () => {
  if (!logResizing) return;
  logResizing = false;
  document.body.classList.remove('resizing-row');
  localStorage.setItem('gamelog.logSplit', String(logSplit));
});
logResizer.addEventListener('dblclick', () => {
  localStorage.removeItem('gamelog.logSplit');
  applyLogSplit(LOG_SPLIT_DEFAULT);
});

/* ---------- live-score watcher: real-time list scores ----------
   One lightweight socket per live match in the cached list; scoreboard
   events update the row's score in place. */
const liveWatchers = new Map();
let scoreSamplePosted = false;
function updateLiveWatchers() {
  const liveIds = new Set(matchList.filter((m) => m.live).map((m) => m.id));
  for (const [id, sock] of [...liveWatchers]) {
    if (!liveIds.has(id)) {
      try { sock.close(); } catch {}
      liveWatchers.delete(id);
    }
  }
  for (const id of liveIds) {
    if (liveWatchers.has(id) || liveWatchers.size >= 8) continue;
    const sock = io(SB_URL, { autoConnect: false, withCredentials: true, timeout: 10000 });
    liveWatchers.set(id, sock);
    sock.on('connect', () => {
      sock.emit('readyForScores', JSON.stringify({ token: '', listIds: [id] }));
    });
    sock.on('score', (d) => handleListScore(id, d));
    sock.open();
  }
}
function handleListScore(id, d) {
  if (!scoreSamplePosted) {
    scoreSamplePosted = true;
    fetch('/api/debug', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'score-sample', payload: JSON.stringify(d)?.slice(0, 600) }),
    }).catch(() => {});
  }
  let vals = null;
  try {
    const p = typeof d === 'string' ? JSON.parse(d) : d;
    const ms = p.mapScores || {};
    const keys = Object.keys(ms).sort((a, b) => +b - +a);
    vals = Object.values(ms[keys[0]]?.scores || {}).map((v) => +v);
  } catch { return; }
  if (!vals || vals.length < 2 || vals.some((v) => Number.isNaN(v))) return;
  const m = matchList.find((x) => x.id === id);
  if (!m) return;
  patchListScore(id, vals[0], vals[1]);
}

// update a match's list scores and rebuild the right side of every rendered
// copy (a live match renders twice: pinned live collection + its event group).
// Rebuilding (instead of patching .ml-score spans) also fixes rows whose
// initial scrape produced junk like "- (0)" instead of two score spans.
function patchListScore(id, a, b) {
  const m = matchList.find((x) => String(x.id) === String(id));
  if (m) {
    m.score1 = String(a);
    m.score2 = String(b);
    m.time = `${Math.max(a, b)} - ${Math.min(a, b)}`;
  }
  const c1 = a > b ? ' win' : a < b ? ' lose' : '';
  const c2 = b > a ? ' win' : b < a ? ' lose' : '';
  const html = `<span class="ml-score${c1}">${a}</span><span class="ml-score${c2}">${b}</span>`;
  mlBody.querySelectorAll(`.ml-row[data-id="${id}"] .ml-right`).forEach((el) => {
    el.innerHTML = html;
  });
}

/* ---------- minimap diagnostics ---------- */
let minimapDiagTimer = null;
function postMinimapDiag() {
  const mc = matches.get(activeId);
  if (!mc) return;
  const img = minimapEl.querySelector('img.map-img');
  let snapMap = null, players = null;
  try {
    const p = typeof mc.positions === 'string' ? JSON.parse(mc.positions) : mc.positions;
    snapMap = p?.snapshots?.[p.snapshots.length - 1]?.map || null;
    players = p?.snapshots?.[p.snapshots.length - 1]?.players?.length ?? null;
  } catch {}
  fetch('/api/debug', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      event: 'minimap',
      mapName: mc.sb?.mapName || null,
      mmMap,
      hasPositions: !!mc.positions,
      positionsEvents: mc.positionsEvents || 0,
      snapMap, players,
      mapImgLoaded: img ? !!(img.complete && img.naturalWidth > 0) : null,
      dots: minimapEl.querySelectorAll('.mm-dot').length,
      markers: minimapEl.querySelectorAll('.mm-marker').length,
      t: new Date().toISOString(),
    }),
  }).catch(() => {});
}
function startMinimapDiag() {
  if (minimapDiagTimer) clearInterval(minimapDiagTimer);
  minimapDiagTimer = setInterval(() => { if (activeId) postMinimapDiag(); }, 15000);
  if (activeId) postMinimapDiag();
}

/* ---------- boot ---------- */
window.__dbg = { matches, get: (id) => matches.get(id || activeId) };
placeLogModule();
loadStore();
pollList();
setInterval(pollList, 30000);
// startup: poll faster for the first ~20s so the fresh sync + auto-select
// shows up promptly instead of waiting for the next 30s tick
let bootPolls = 0;
const bootPollTimer = setInterval(() => {
  if (++bootPolls >= 7 || bootAutoPicked) { clearInterval(bootPollTimer); return; }
  pollList();
}, 3000);
setInterval(tickDots, 30); // dot glide loop; runs independently of rAF throttling
startMinimapDiag();
window.addEventListener('resize', () => {
  placeLogModule();
  if (activeId) renderMinimap(matches.get(activeId));
});
