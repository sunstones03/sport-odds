// OddsJam as the first source for the market(s) on screen, merged over SGO.
// See ARCHITECTURE.md, "OddsJam". User decisions 2026-11-03:
// - OddsJam is fetched only on demand: when a market or CSV is opened or switched to, and on
//   the Refresh button. Never on a timer.
// - Per player × market × book: OddsJam's price if it has one; else OddsJam's last price this
//   session, shown closed (a price that disappears means the book closed it); else SGO's.
//   If the last OddsJam fetch failed, SGO is used for everything.
// - Consensus is our own (computeConsensus), over the merged books.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LEAGUES, NOT_IN_CONSENSUS, bookId } from './oddsjam-map.js';

const TOKEN = (process.env.ODDSJAM_ACCESS_TOKEN || '').trim();
const PYTHON = process.env.PYTHON || fileURLToPath(new URL('./venv/bin/python', import.meta.url));
const HELPER = fileURLToPath(new URL('./oddsjam.py', import.meta.url));
const CALL_TIMEOUT_MS = 45_000;
// Bursts of requests get OddsJam blocked by Cloudflare (seen 2026-11-03 after ~20 requests in
// 4 minutes), so requests are spaced out and recent fetches reused.
const REUSE_MS = 60_000; // opening/switching to a market fetched this recently reuses that fetch
const FORCE_MIN_MS = 5_000; // the Refresh button can't fetch the same market more often than this
const MIN_GAP_MS = 1_500; // between any two OddsJam requests
const BLOCK_BACKOFF_MS = [5, 10, 20, 40].map((m) => m * 60_000); // after Cloudflare blocks

// ---------- token ----------

function tokenExpiry() {
  try {
    const payload = JSON.parse(Buffer.from(TOKEN.split('.')[1], 'base64url').toString());
    return payload.exp ? new Date(payload.exp * 1000).toISOString() : null;
  } catch {
    return null;
  }
}

const EXPIRES_AT = TOKEN ? tokenExpiry() : null;
let tokenRejected = false;

export function tokenStatus() {
  return { configured: !!TOKEN, expiresAt: EXPIRES_AT, rejected: tokenRejected };
}

// ---------- helper process (scrapling) ----------

let proc = null;
let seq = 0;
const waiting = new Map(); // id -> { resolve, timer }

function helper() {
  if (proc) return proc;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ODDSJAM_ACCESS_TOKEN: TOKEN };
  proc = spawn(PYTHON, ['-I', '-u', HELPER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const w = waiting.get(msg.id);
      if (!w) continue;
      waiting.delete(msg.id);
      clearTimeout(w.timer);
      w.resolve(msg);
    }
  });
  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).split('\n').filter((l) => l.trim() && !/\bINFO\b/.test(l)).join('\n');
    if (text) console.warn(`[oddsjam.py] ${text.slice(0, 500)}`);
  });
  const fail = (message) => {
    for (const [id, w] of waiting) {
      clearTimeout(w.timer);
      w.resolve({ id, ok: false, kind: 'error', message });
    }
    waiting.clear();
    proc = null;
  };
  proc.on('error', (err) => fail(`Could not start the OddsJam helper (${err.message}). Is the venv set up? See README.`));
  proc.on('exit', (code) => fail(`The OddsJam helper stopped (exit ${code})`));
  return proc;
}

// Requests run one at a time, at least MIN_GAP_MS apart.
let chain = Promise.resolve();
let lastCallAt = 0;

function call(path, params) {
  const run = chain.then(async () => {
    const wait = lastCallAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const res = await send(path, params);
    lastCallAt = Date.now();
    return res;
  });
  chain = run.catch(() => {});
  return run;
}

function send(path, params) {
  const id = ++seq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ id, ok: false, kind: 'timeout', message: 'OddsJam took too long to answer' });
    }, CALL_TIMEOUT_MS);
    waiting.set(id, { resolve, timer });
    try {
      helper().stdin.write(JSON.stringify({ id, path, params }) + '\n');
    } catch (err) {
      waiting.delete(id);
      clearTimeout(timer);
      resolve({ id, ok: false, kind: 'error', message: err.message });
    }
  });
}

// ---------- fetching one league market ----------

// key "NBA|player_points" -> { at, ok, kind, message, quotes, gone, pending, attemptAt }
const markets = new Map();
let blockedUntil = 0;
let blockStreak = 0;

const americanStr = (n) => {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? (v > 0 ? `+${v}` : String(v)) : null;
};

// OddsJam's response -> flat quotes: { game: {home, away, start}, player, team, side, book, line, odds }.
function parse(data, cfg) {
  const sides = cfg.sides || { Over: 'over', Under: 'under' };
  const quotes = [];
  for (const p of data.data || []) {
    const g = data.games?.[p.game_id];
    if (!g) continue;
    const game = { home: g.home_team, away: g.away_team, start: g.start_date };
    for (const row of p.rows || []) {
      const disp = Object.values(row.display || {})[0];
      const side = disp && sides[disp.title];
      if (!side) continue;
      for (const [name, offers] of Object.entries(row.odds || {})) {
        const book = bookId(name);
        const o = offers?.[0];
        const odds = o && americanStr(o.price);
        if (!book || !odds) continue;
        const line = cfg.bet === 'yn' || o.bet_points == null ? null : String(o.bet_points);
        quotes.push({ game, player: disp.player_name, team: p.playerTeamName || '', side, book, line, odds });
      }
    }
  }
  return quotes;
}

const quoteKey = (q) => `${q.game.away}|${q.game.home}|${q.game.start}|${normName(q.player)}|${q.side}|${q.book}`;

// mode: 'fetch' (opened or switched to: reuse a fetch from the last few seconds) or 'force'
// (the Refresh button).
async function fetchMarket(leagueID, cfg, mode) {
  const lg = LEAGUES[leagueID];
  const key = `${leagueID}|${cfg.market}`;
  let m = markets.get(key);
  if (!m) markets.set(key, (m = { at: null, ok: false, quotes: [], gone: new Map(), pending: null, attemptAt: 0 }));
  if (m.pending) return m.pending;
  const since = Date.now() - m.attemptAt;
  if (since < (mode === 'force' ? FORCE_MIN_MS : REUSE_MS)) return m;
  if (Date.now() < blockedUntil) {
    Object.assign(m, { ok: false, kind: 'blocked', message: 'Cloudflare blocked OddsJam', retryAt: new Date(blockedUntil).toISOString() });
    return m;
  }
  m.attemptAt = Date.now();
  m.pending = call('/api/backend/oddscreen/v2/game/data', {
    sport: lg.sport, league: lg.league, state: 'NY', market_name: cfg.market, is_future: '0', game_status_filter: 'All',
  }).then((res) => {
    m.pending = null;
    if (res.ok && res.data?.show_paywall) {
      res = { ok: false, kind: 'auth', message: TOKEN ? 'OddsJam did not accept the access token' : 'No OddsJam access token' };
    }
    if (!res.ok) {
      if (res.kind === 'blocked') {
        blockedUntil = Date.now() + BLOCK_BACKOFF_MS[Math.min(blockStreak, BLOCK_BACKOFF_MS.length - 1)];
        blockStreak++;
      }
      if (res.kind === 'auth') tokenRejected = true;
      Object.assign(m, { ok: false, kind: res.kind, message: res.message, retryAt: res.kind === 'blocked' ? new Date(blockedUntil).toISOString() : null });
      console.warn(`OddsJam ${key}: ${res.kind}: ${res.message}`);
      return m;
    }
    blockStreak = 0;
    tokenRejected = false;
    const quotes = parse(res.data, cfg);
    // Prices seen before but missing now are closed: keep the last one to show greyed out.
    const now = new Set(quotes.map(quoteKey));
    for (const q of m.quotes) if (!now.has(quoteKey(q))) m.gone.set(quoteKey(q), q);
    for (const k of now) m.gone.delete(k);
    Object.assign(m, { ok: true, kind: null, message: null, retryAt: null, at: new Date().toISOString(), quotes });
    return m;
  });
  return m.pending;
}

// Fetches OddsJam for the given app markets of a league, one request at a time.
// mode: null (no fetch, use what was fetched before), 'fetch' or 'force'.
export async function refresh(leagueID, statIDs, mode) {
  const cfgs = LEAGUES[leagueID]?.markets || {};
  if (!mode || !TOKEN) return;
  for (const s of statIDs) if (cfgs[s]) await fetchMarket(leagueID, cfgs[s], mode);
}

// OddsJam status for the given markets, for the status line.
export function status(leagueID, statIDs) {
  const cfgs = LEAGUES[leagueID]?.markets || {};
  const mapped = statIDs.filter((s) => cfgs[s]);
  const base = { token: tokenStatus() };
  if (!TOKEN) return { ...base, state: 'off' };
  if (!mapped.length) return { ...base, state: 'unmapped' };
  const ms = mapped.map((s) => markets.get(`${leagueID}|${cfgs[s].market}`));
  const failed = ms.find((m) => m && !m.ok && m.kind);
  if (failed) return { ...base, state: failed.kind, message: failed.message, retryAt: failed.retryAt || null };
  if (ms.some((m) => m?.pending)) return { ...base, state: 'pending' };
  if (ms.some((m) => !m?.at)) return { ...base, state: 'none' }; // not fetched yet
  // Oldest fetch, so "fetched 3m ago" is never fresher than any market in a CSV.
  return { ...base, state: 'ok', fetchedAt: ms.map((m) => m.at).sort()[0], partial: mapped.length < statIDs.length };
}

// ---------- merging ----------

export function normName(n) {
  return String(n || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[.'’\-]/g, '')
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const GAME_WINDOW_MS = 12 * 3600_000;

// SGO event for an OddsJam game: same teams (full names), closest start within 12h.
function findEvent(events, game) {
  const away = normName(game.away);
  const home = normName(game.home);
  let best = null;
  for (const e of events) {
    if (normName(e.away.long) !== away || normName(e.home.long) !== home) continue;
    const d = Math.abs(Date.parse(e.startsAt) - Date.parse(game.start));
    if (d < GAME_WINDOW_MS && (!best || d < best.d)) best = { e, d };
  }
  return best?.e || null;
}

// Copies of the events in which the given markets can be changed without touching the
// monitor's data; every other market is shared as is.
function cloneFor(events, statSet) {
  return events.map((e) => ({
    ...e,
    players: { ...e.players },
    odds: e.odds.map((o) => (statSet.has(o.statID) ? { ...o, byBookmaker: { ...o.byBookmaker } } : o)),
  }));
}

// SGO events (slimmed) with OddsJam merged in and our consensus, for the given markets.
export function merge(events, leagueID, statIDs) {
  const statSet = new Set(statIDs);
  const out = cloneFor(events, statSet);
  const cfgs = LEAGUES[leagueID]?.markets || {};
  for (const statID of statIDs) {
    const cfg = cfgs[statID];
    const m = cfg && markets.get(`${leagueID}|${cfg.market}`);
    if (m?.ok) apply(out, statID, cfg, m);
  }
  for (const e of out) {
    const groups = new Map();
    for (const o of e.odds) {
      if (!statSet.has(o.statID)) continue;
      const k = `${o.statID}|${o.playerID}|${o.betTypeID}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(o);
    }
    for (const g of groups.values()) computeConsensus(g);
  }
  return out;
}

// Fallback when the full names differ, e.g. OddsJam "Hugo González Peña" vs SGO "Hugo
// Gonzalez": same first name and one name's words all in the other's. Only a single match
// in the game counts.
function looseMatch(e, name) {
  const words = normName(name).split(' ');
  const hits = Object.entries(e.players).filter(([id, p]) => {
    if (id.startsWith('oj:')) return false;
    const w = normName(p.name).split(' ');
    if (w[0] !== words[0] || w.length < 2) return false;
    const [short, long] = w.length <= words.length ? [w, words] : [words, w];
    return short.every((x) => long.includes(x));
  });
  return hits.length === 1 ? hits[0][0] : null;
}

function apply(events, statID, cfg, m) {
  const bet = cfg.bet || 'ou';
  const index = new Map(); // event -> { names: normName -> playerID, odds: "player|side" -> odd }
  const ctx = (e) => {
    if (!index.has(e)) {
      const names = new Map(Object.entries(e.players).map(([id, p]) => [normName(p.name), id]));
      const odds = new Map(e.odds.filter((o) => o.statID === statID).map((o) => [`${o.playerID}|${o.sideID}`, o]));
      index.set(e, { names, odds });
    }
    return index.get(e);
  };
  const put = (q, value) => {
    const e = findEvent(events, q.game);
    if (!e) return;
    const c = ctx(e);
    let playerID = c.names.get(normName(q.player)) || looseMatch(e, q.player);
    if (playerID) c.names.set(normName(q.player), playerID);
    else {
      // A player SGO doesn't list for this game: add them, on the team OddsJam gives.
      playerID = `oj:${normName(q.player)}`;
      const t = normName(q.team);
      const teamID = t === normName(e.home.long) ? e.home.teamID : t === normName(e.away.long) ? e.away.teamID : null;
      e.players[playerID] = { name: q.player, teamID };
      c.names.set(normName(q.player), playerID);
    }
    let o = c.odds.get(`${playerID}|${q.side}`);
    if (!o) {
      o = { statID, playerID, betTypeID: bet, sideID: q.side, consensus: {}, fair: { odds: null, line: null, available: false }, byBookmaker: {} };
      e.odds.push(o);
      c.odds.set(`${playerID}|${q.side}`, o);
    }
    o.byBookmaker[q.book] = value;
  };
  // Closed first, so a current price for the same cell wins.
  for (const q of m.gone.values()) put(q, { odds: q.odds, line: q.line, available: false, checked: m.at });
  for (const q of m.quotes) put(q, { odds: q.odds, line: q.line, available: true, checked: m.at });
}

// ---------- consensus ----------

const prob = (american) => {
  const n = Number(american);
  return n > 0 ? 100 / (n + 100) : -n / (-n + 100);
};
const fromProb = (p) => americanStr(p >= 0.5 ? (-100 * p) / (1 - p) : (100 * (1 - p)) / p);

function median(oddsList) {
  const ps = oddsList.map(prob).filter((p) => p > 0 && p < 1).sort((a, b) => a - b);
  if (!ps.length) return null;
  const mid = ps.length >> 1;
  if (ps.length % 2) return oddsList.find((o) => prob(o) === ps[mid]);
  const [x, y] = [ps[mid - 1], ps[mid]].map((p) => Number(oddsList.find((o) => prob(o) === p)));
  return americanStr(Math.sign(x) === Math.sign(y) ? (x + y) / 2 : fromProb((ps[mid - 1] + ps[mid]) / 2));
}

// The way SGO describes its own consensus (docs/info/consensus-odds), over the merged books:
// line = the line most books post (tie: closest to the fair line), price = median of the books'
// odds at that line, each side. Only open prices, unless none are open. Sets o.consensus on
// every odd of the group (one player × market × bet type).
export function computeConsensus(group) {
  const entries = []; // { odd, book, line, odds, open }
  for (const o of group) {
    for (const [book, q] of Object.entries(o.byBookmaker)) {
      if (NOT_IN_CONSENSUS.has(book) || q.odds == null) continue;
      entries.push({ odd: o, book, line: q.line == null ? null : Number(q.line), odds: q.odds, open: q.available !== false });
    }
  }
  const anyOpen = entries.some((x) => x.open);
  const use = anyOpen ? entries.filter((x) => x.open) : entries;
  // One vote per book for its line.
  const votes = new Map();
  for (const line of new Set(use.map((x) => `${x.book}|${x.line}`))) {
    const l = line.slice(line.indexOf('|') + 1);
    votes.set(l, (votes.get(l) || 0) + 1);
  }
  const fairLine = Number(group.find((o) => o.fair?.line != null)?.fair.line);
  let line = null;
  let best = -1;
  for (const [l, n] of votes) {
    const closer = () => Number.isFinite(fairLine) && Math.abs(Number(l) - fairLine) < Math.abs(Number(line) - fairLine);
    if (n > best || (n === best && closer())) {
      line = l;
      best = n;
    }
  }
  for (const o of group) {
    const at = use.filter((x) => x.odd === o && String(x.line) === line).map((x) => x.odds);
    const odds = at.length ? median(at) : null;
    o.consensus = { odds, line: odds == null || line === 'null' ? null : line, available: odds != null && anyOpen };
  }
}
