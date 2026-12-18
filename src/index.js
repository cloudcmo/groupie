// src/index.js — the Groupie API.
// Static assets in public/ are served by Cloudflare's asset handling;
// this Worker only sees /api/* (and anything assets don't match).

import { validateDay } from "./generate.js";
import { handleSubscribe, handleConfirm } from "./subscribe.js";

import { MOVE, movedResponse } from "./moved.js";
import { serveCheers, attachCheers, cheersReceived, cheersNews, guffbotSalute } from "./cheers.js";
import { serveFootball } from "./football.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Old domain (groupie.fun): PAGE loads get the hand-off to the new address,
    // carrying localStorage with them. API calls (fetch, OPTIONS) are untouched,
    // so the docket/league/visit callers on groupie.fun keep working until they
    // are re-pointed. See src/moved.js.
    const moved = movedResponse(request, url, MOVE);
    if (moved) return moved;

    try {
      if (path === "/api/puzzle") return await servePuzzle(url, env, request);
      if (path === "/api/archive") return await serveArchive(env);
      if (path === "/api/health") return await serveHealth(env);
      if (path === "/api/played") return await servePlayed(request, env);
      if (path === "/api/stats") return await serveStats(url, env, request);
      if (path === "/api/docket") return await serveDocket(url, request, env);
      if (path === "/api/prefs") return await servePrefs(url, request, env);
      if (path === "/api/visit") return await serveVisit(request, env);
      if (path === "/api/lab-feedback") return await serveLabFeedback(url, request, env);
      if (path === "/api/lab-play") return await serveLabPlay(request, env);
      if (path === "/api/sources") return await serveSources(url, request, env);
      if (path === "/api/rank") return await serveRank(request, env, ctx);
      if (path === "/api/event") return await serveEvent(request, env);
      if (path === "/api/newsletter-snapshot") return await serveNewsletterSnapshot(request, env);
      if (path === "/api/daystats") return await serveDayStats(url, request, env);
      if (path.startsWith("/api/league")) return await serveLeague(url, request, env, path);
      // Whenly Football extras (14 Nov 2026): crowd dots and the club table. See src/football.js.
      if (path.startsWith("/api/wf/")) return await serveFootball(url, request, env, path, { json: docketJson, validId: validDocketId, today: todayISO(), addDays, cors: DOCKET_CORS });
      if (path === "/api/generate") return await serveGenerate(request, env);
      if (path === "/api/subscribe") return await handleSubscribe(request, env);
      if (path === "/api/confirm") return await handleConfirm(request, env, url);
      // SEO files are generated here (not static) so they always reflect the
      // current host and the full list of published grids.
      if (path === "/robots.txt") return serveRobots(url);
      if (path === "/sitemap.xml") return await serveSitemap(url, env);
    } catch (err) {
      console.error(`${path} failed:`, err);
      return json({ error: "Internal error" }, 500);
    }

    if (path.startsWith("/api/")) return json({ error: "Not found" }, 404);
    // run_worker_first is on (wrangler.toml), so static files come through here.
    return env.ASSETS.fetch(request);
  },

  // Daily cron: housekeeping, then file the Claude-written grids waiting in
  // `pending`; email only if the queue is low or candidates were turned away.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },
};

// ─── Routes ─────────────────────────────────────────────────────────────────

async function servePuzzle(url, env, request) {
  const today = todayISO();
  const date = url.searchParams.get("date") || today;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Bad date" }, 400);
  // Future dates are refused — except with the admin token, so the Friday
  // newsletter builder can read ahead.
  const isAdmin =
    env.ADMIN_TOKEN &&
    request &&
    request.headers.get("Authorization") === `Bearer ${env.ADMIN_TOKEN}`;
  if (date > today && !isAdmin) return json({ error: "That grid hasn't come out yet" }, 403);
  if (date < env.EPOCH_DATE) return json({ error: "Before the first grid" }, 404);

  const row = await env.DB.prepare("SELECT payload FROM days WHERE date = ?")
    .bind(date)
    .first();
  if (!row) return json({ error: `No grid for ${date}` }, 404);

  const payload = JSON.parse(row.payload);
  return json(
    {
      date,
      number: gridNumber(env, date),
      isToday: date === today,
      groups: payload.groups,
    },
    200,
    date === today ? 300 : date > today ? 0 : 86400
  );
}

async function serveArchive(env) {
  const today = todayISO();
  const { results } = await env.DB.prepare(
    "SELECT date FROM days WHERE date <= ? ORDER BY date DESC LIMIT 120"
  )
    .bind(today)
    .all();
  const issues = (results || []).map((r) => ({
    date: r.date,
    number: gridNumber(env, r.date),
  }));
  return json({ issues }, 200, 3600);
}

async function serveHealth(env) {
  const today = todayISO();
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS queued, MAX(date) AS through FROM days WHERE date >= ?"
  )
    .bind(today)
    .first();
  return json({ today, queued: row?.queued || 0, through: row?.through || null }, 200, 0);
}

// ─── The cross-game docket ──────────────────────────────────────────────────
// Shared by all the games' "More daily guff" bars (guff-bar.js): an
// anonymous browser id reports which games it played today, and reads the
// merged state back. Cross-origin by design, so full CORS. No identifiers
// beyond the random id, no auth — the data is a handful of booleans a day.

// wagdaily (Words and Guff Daily) took Twentee's place on 20 Sept 2026. twentee stays accepted
// so its column and old rows keep working; its page stops reporting once the bar drops it.
// wordminer and guffitaire joined the canon on 25 Sept 2026 (Guff games nine and ten).
const DOCKET_GAMES = new Set(["pqd", "whenly", "whatword", "groupie", "twentee", "spellbound", "guffinoes", "hexadec", "wagdaily", "wordminer", "guffitaire", "helmet", "wordraver", "gufftumble", "whenlyfootball", "manic"]);
// manic (Manic Guffer, manic.carlosfandango.net) joined the daily games on 27 Nov 2026 (Carl),
// taking the place of Words and Guff Daily, which became a classic game the same day.
// wordraver (Word Raver, was Guff3000) joined on 5 Nov 2026, Guff game twelve.
// gufftumble (Guff Tumble) joined on 11 Nov 2026, the tenth of the daily ten (after three became classic games).
// League-only games (14 Nov 2026): games that file scores on the league but are not in the
// docket, the bar or the hub (yet). Kept out of DOCKET_GAMES on purpose, because the docket
// splices the game key into a column name and these games have no docket column.
// whenlyfootball: Whenly Football (football.carlosfandango.net), with its own in-game league
// read from /api/league/board.
// 15 Nov 2026 (Carl): Whenly Football joined the daily games, so it moved into DOCKET_GAMES
// (docket column added by migrations/2026-11-15-whenlyfootball.sql). None league-only now.
const LEAGUE_ONLY_GAMES = new Set([]);
const isLeagueGame = (g) => DOCKET_GAMES.has(g) || LEAGUE_ONLY_GAMES.has(g);
const LEAGUE_GAMES = new Set([...DOCKET_GAMES, ...LEAGUE_ONLY_GAMES]);

// The docket columns that really exist on the live D1, read once per isolate. A game added
// to DOCKET_GAMES before its ALTER TABLE has run (the Guff Tumble slip, 11 Nov 2026) is
// simply left out of the docket's SQL until the column is there, instead of breaking every
// game's ticks. Re-read after a minute, so the column is picked up without a redeploy.
let docketColsAt = 0, docketCols = null;
async function docketGames(env) {
  if (!docketCols || Date.now() - docketColsAt > 60000) {
    try {
      const { results } = await env.DB.prepare("PRAGMA table_info(docket)").all();
      docketCols = new Set((results || []).map((r) => r.name));
      docketColsAt = Date.now();
    } catch (e) {
      if (!docketCols) return [...DOCKET_GAMES].filter((g) => g !== "whenlyfootball");
    }
  }
  return [...DOCKET_GAMES].filter((g) => docketCols.has(g));
}
async function docketRow(env, id, date) {
  const cols = await docketGames(env);
  return env.DB.prepare(`SELECT ${cols.join(", ")} FROM docket WHERE id = ? AND date = ?`).bind(id, date).first();
}

const DOCKET_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

async function serveDocket(url, request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DOCKET_CORS });

  const today = todayISO();

  if (request.method === "GET") {
    const id = url.searchParams.get("id") || "";
    const date = url.searchParams.get("date") || today;
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return docketJson({ error: "Bad date" }, 400);

    const row = await docketRow(env, id, date);
    return docketJson({ date, played: docketPlayed(row) });
  }

  if (request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }

    const id = typeof body.id === "string" ? body.id : "";
    const date = typeof body.date === "string" ? body.date : "";
    const game = typeof body.game === "string" ? body.game : "";
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    if (!DOCKET_GAMES.has(game)) return docketJson({ error: "Unknown game" }, 400);
    // Accept today or yesterday (midnight-straddling finishes), nothing else.
    if (date !== today && date !== addDays(today, -1)) return docketJson({ error: "Bad date" }, 400);

    // `game` is allowlisted above, so it is safe to splice into the column list.
    // (A game whose column is not on the live D1 yet is skipped, see docketGames.)
    if ((await docketGames(env)).includes(game)) await env.DB.prepare(
      `INSERT INTO docket (id, date, ${game}) VALUES (?, ?, 1)
       ON CONFLICT(id, date) DO UPDATE SET ${game} = 1`
    ).bind(id, date).run();

    const row = await docketRow(env, id, date);
    return docketJson({ date, played: docketPlayed(row) });
  }

  return docketJson({ error: "Method not allowed" }, 405);
}

// ─── Visits: who arrived, and from where ───────────────────────────────────
// guff-bar.js pings this once per page load with the bar's anonymous id and
// any ?ref= the page was opened with (the Friday email tags its links
// ref=friday). One row per (id, date, game); the ref sticks the first time it
// is seen. Joined with the docket, this answers "did the email bring anyone,
// and did they finish?" — the daily report reads it via /api/sources.
const VISIT_REF = /^[a-z0-9_-]{1,24}$/;

// ─── Real players only (18 Nov 2026, Carl: "I'm only interested in real players") ─────
// On 17 Nov something loaded Whenly Football ~480 times, ran its code and was counted as a
// visitor each time (fresh id, no ref, never tapped anything). Visits and events from
// crawlers, link previewers and automated browsers are now quietly dropped: by user agent
// here, and the games also send `bot: true` when the browser says it is automated
// (navigator.webdriver). The reply is still ok, so nothing retries.
const BOT_UA = /bot\b|bot\/|crawl|spider|slurp|headless|preview|monitor|lighthouse|pagespeed|facebookexternalhit|whatsapp|telegram|discord|skype|embedly|python|curl|wget|go-http|java\/|okhttp|axios|node-fetch|undici|phantom|puppeteer|playwright|selenium|chrome-lighthouse/i;
function isBotVisit(request, body) {
  if (body && body.bot === true) return true;
  const ua = request.headers.get("User-Agent") || "";
  if (ua.length < 20) return true;
  if (BOT_UA.test(ua)) return true;
  const cf = request.cf || {};
  if (cf.verifiedBotCategory || (cf.botManagement && cf.botManagement.verifiedBot)) return true;
  return false;
}

async function serveVisit(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DOCKET_CORS });
  if (request.method !== "POST") return docketJson({ error: "POST only" }, 405);
  let body = {};
  try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }

  const today = todayISO();
  const id = typeof body.id === "string" ? body.id : "";
  const date = typeof body.date === "string" ? body.date : today;
  const game = typeof body.game === "string" ? body.game : "";
  const rawRef = typeof body.ref === "string" ? body.ref.toLowerCase().trim() : "";
  const ref = VISIT_REF.test(rawRef) ? rawRef : null;
  if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
  if (!isLeagueGame(game)) return docketJson({ error: "Unknown game" }, 400);
  if (date !== today && date !== addDays(today, -1)) return docketJson({ error: "Bad date" }, 400);
  if (isBotVisit(request, body)) return docketJson({ ok: true, skipped: "bot" });

  await env.DB.prepare(
    "INSERT OR IGNORE INTO visits (id, date, game, ref) VALUES (?, ?, ?, ?)"
  ).bind(id, date, game, ref).run();
  if (ref) {
    await env.DB.prepare(
      "UPDATE visits SET ref = ? WHERE id = ? AND date = ? AND game = ? AND ref IS NULL"
    ).bind(ref, id, date, game).run();
  }
  return docketJson({ ok: true });
}

// ─── Back the winners (14 Nov 2026) ─────────────────────────────────────────
// GET /api/rank: each game's distinct players and distinct finishers over the last
// 14 UK days. Finishers is popularity times finish rate, so ranking by it puts first
// the games a newcomer is most likely to enjoy all the way through. guff-bar.js orders
// Next up by it for anyone who hasn't chosen their own games, the hub does the same,
// and the newcomer card suggests the top one. Aggregates only, cached for an hour.
async function serveRank(request, env, ctx) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DOCKET_CORS });
  const cache = caches.default, key = new Request("https://groupie-cache.internal/api/rank");
  const hit = await cache.match(key);
  if (hit) return hit;
  const from = addDays(todayISO(), -13);
  const [vis, fin] = await Promise.all([
    env.DB.prepare("SELECT game, COUNT(DISTINCT id) AS n FROM visits WHERE date >= ? GROUP BY game").bind(from).all(),
    env.DB.prepare("SELECT CASE WHEN game = 'spellbound1' THEN 'spellbound' ELSE game END AS g, COUNT(DISTINCT id) AS n FROM league_scores WHERE date >= ? GROUP BY g").bind(from).all(),
  ]);
  const players = Object.fromEntries((vis.results || []).map((r) => [r.game, r.n]));
  const finishers = Object.fromEntries((fin.results || []).map((r) => [r.g, r.n]));
  const games = [...DOCKET_GAMES].filter((g) => g !== "twentee").map((g) => ({
    key: g, players: players[g] || 0, finishers: finishers[g] || 0,
    finishRate: players[g] ? Math.min(100, Math.round((100 * (finishers[g] || 0)) / players[g])) : null,
  })).sort((a, b) => b.finishers - a.finishers || b.players - a.players);
  const res = new Response(JSON.stringify({ from, to: todayISO(), order: games.map((g) => g.key), games }), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600", ...DOCKET_CORS },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ─── The Friday email list, counted once a day (14 Nov 2026) ─────────────────
// Resend keeps the list (one segment shared by Whenly, Pub Quiz Daily, What Word and
// Groupie) but no history: each contact only has created_at and unsubscribed. So the
// daily cron counts it here, and Guff stats reads the counts:
//   newsletter_daily  one row per UK day: everyone in the segment, how many can be
//                     mailed, how many have unsubscribed (unsubscribes in a period = the
//                     rise in that number, from the first snapshot on)
//   newsletter_adds   contacts per UK day of joining, rebuilt from created_at each run, so
//                     sign-ups go back to the start of the list
// Counts only: no addresses are stored.
async function ensureNewsletter(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS newsletter_daily (date TEXT PRIMARY KEY, total INTEGER NOT NULL, mailable INTEGER NOT NULL, unsubscribed INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS newsletter_adds (date TEXT PRIMARY KEY, n INTEGER NOT NULL)"),
  ]);
}
async function snapshotNewsletter(env) {
  if (!env.RESEND_API_KEY || !env.RESEND_SEGMENT_ID) return { skipped: "no Resend key" };
  await ensureNewsletter(env);
  let after = null, total = 0, unsub = 0, pages = 0;
  const adds = {};
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
  do {
    const u = `https://api.resend.com/contacts?segment_id=${encodeURIComponent(env.RESEND_SEGMENT_ID)}&limit=100${after ? `&after=${after}` : ""}`;
    const res = await fetch(u, { headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` } });
    if (!res.ok) throw new Error(`Resend contacts ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const d = await res.json();
    const rows = d.data || [];
    for (const c of rows) {
      total++;
      if (c.unsubscribed) unsub++;
      const t = new Date(String(c.created_at || "").replace(" ", "T").replace(/\+00$/, "Z"));
      if (!isNaN(t)) { const k = day.format(t); adds[k] = (adds[k] || 0) + 1; }
    }
    after = d.has_more && rows.length ? rows[rows.length - 1].id : null;
    pages++;
  } while (after && pages < 200);
  const today = todayISO();
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO newsletter_daily (date, total, mailable, unsubscribed) VALUES (?, ?, ?, ?)").bind(today, total, total - unsub, unsub),
    env.DB.prepare("DELETE FROM newsletter_adds"),
    ...Object.entries(adds).map(([k, n]) => env.DB.prepare("INSERT INTO newsletter_adds (date, n) VALUES (?, ?)").bind(k, n)),
  ]);
  return { date: today, total, mailable: total - unsub, unsubscribed: unsub };
}
// POST /api/newsletter-snapshot: take today's count now rather than waiting for the cron.
// At most once an hour, so it can't be used to run up Resend calls.
async function serveNewsletterSnapshot(request, env) {
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  await ensureNewsletter(env);
  const last = await env.DB.prepare("SELECT at FROM newsletter_daily ORDER BY date DESC LIMIT 1").first();
  if (last && Date.now() - Date.parse(last.at.replace(" ", "T") + "Z") < 3600e3) return json({ ok: true, fresh: "already counted in the last hour" });
  return json({ ok: true, ...(await snapshotNewsletter(env)) });
}

// ─── Events: what happens between opening a game and finishing it (14 Nov 2026) ───
// guff-bar.js sends a handful of anonymous moments, each at most once per id, day,
// game and kind: the first touch on the game, a script error, Next up tapped, and the
// newcomer card (shown, or held back for the comparison group, tapped, closed).
// Read by Guff stats (stats.carlosfandango.net). Kept 60 days, like visits.
const EVENT_KINDS = new Set(["touch", "error", "next_click", "nudge_shown", "nudge_control", "nudge_click", "nudge_close", "hub_click"]);
let eventsReady = false;
async function ensureEvents(env) {
  if (eventsReady) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS guff_events (
    id TEXT NOT NULL, date TEXT NOT NULL, game TEXT NOT NULL, ev TEXT NOT NULL, detail TEXT,
    at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (id, date, game, ev))`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_guff_events_date ON guff_events(date, game, ev)").run();
  eventsReady = true;
}
async function serveEvent(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DOCKET_CORS });
  if (request.method !== "POST") return docketJson({ error: "POST only" }, 405);
  let body = {};
  try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }
  const today = todayISO();
  const id = typeof body.id === "string" ? body.id : "";
  const date = typeof body.date === "string" ? body.date : today;
  const game = typeof body.game === "string" ? body.game : "";
  const ev = typeof body.ev === "string" ? body.ev : "";
  const detail = typeof body.detail === "string" ? body.detail.replace(/[^a-z0-9_-]/gi, "").slice(0, 24) || null : null;
  if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
  if (!isLeagueGame(game) && game !== "hub") return docketJson({ error: "Unknown game" }, 400);
  if (!EVENT_KINDS.has(ev)) return docketJson({ error: "Unknown event" }, 400);
  if (date !== today && date !== addDays(today, -1)) return docketJson({ error: "Bad date" }, 400);
  if (isBotVisit(request, body)) return docketJson({ ok: true, skipped: "bot" });
  await ensureEvents(env);
  await env.DB.prepare("INSERT OR IGNORE INTO guff_events (id, date, game, ev, detail) VALUES (?, ?, ?, ?, ?)").bind(id, date, game, ev, detail).run();
  return docketJson({ ok: true });
}

// Aggregates only — no ids leave the server — so it is public, like the
// league table. Per game: unique visitors, how many finished, and both
// broken down by ref. A visitor counts as "from friday" for every game if
// ANY of their visits that day carried the ref (the bar unifies ids across
// the sites), which is what "did the email bring them" means.
async function serveSources(url, request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DOCKET_CORS });
  const date = url.searchParams.get("date") || todayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return docketJson({ error: "Bad date" }, 400);

  const games = [...DOCKET_GAMES];
  const out = {};
  for (const g of games) out[g] = { visits: 0, completed: 0, refs: {} };
  const cols = await docketGames(env); // only columns that exist go into the docket SQL

  // TOTALS come from a query with no ref join in it at all.
  //
  // Since 2026-09-17 the Friday email tags each LINK separately
  // (friday-hero, friday-card-whatword, …), so one person can now carry two or
  // three different refs in a day. The id→ref subquery below is therefore
  // one-to-MANY, and folding the totals out of that join would count such a
  // person once per ref — silently inflating the plain "visited" and
  // "finished" numbers, which have nothing to do with the email. Keep the two
  // apart.
  const { results: visitTotals } = await env.DB.prepare(
    `SELECT game, COUNT(DISTINCT id) AS n FROM visits WHERE date = ? GROUP BY game`
  ).bind(date).all();
  for (const r of visitTotals || []) {
    if (!out[r.game]) continue;
    out[r.game].visits += r.n;
  }

  const sums = cols.map((g) => `SUM(d.${g}) AS ${g}`).join(", ");
  const doneTotals = await env.DB.prepare(
    `SELECT ${sums} FROM docket d WHERE d.date = ?`
  ).bind(date).first();
  for (const g of games) out[g].completed += (doneTotals && doneTotals[g]) || 0;

  // BREAKDOWN by ref. These may legitimately sum to more than the total above:
  // a person who pressed both the hero button and a game card appears under
  // both refs. Read each ref as "how many people arrived carrying this link",
  // not as a share of a whole.
  const { results: visitRows } = await env.DB.prepare(
    `SELECT v.game, r.ref, COUNT(DISTINCT v.id) AS n
       FROM visits v
       JOIN (SELECT DISTINCT id, ref FROM visits WHERE date = ? AND ref IS NOT NULL) r ON r.id = v.id
      WHERE v.date = ?
      GROUP BY v.game, r.ref`
  ).bind(date, date).all();
  for (const r of visitRows || []) {
    if (!out[r.game] || !r.ref) continue;
    out[r.game].refs[r.ref] = out[r.game].refs[r.ref] || { visits: 0, completed: 0 };
    out[r.game].refs[r.ref].visits += r.n;
  }

  const { results: doneRows } = await env.DB.prepare(
    `SELECT r.ref, ${sums}
       FROM docket d
       JOIN (SELECT DISTINCT id, ref FROM visits WHERE date = ? AND ref IS NOT NULL) r ON r.id = d.id
      WHERE d.date = ?
      GROUP BY r.ref`
  ).bind(date, date).all();
  for (const r of doneRows || []) {
    if (!r.ref) continue;
    for (const g of games) {
      const n = r[g] || 0;
      out[g].refs[r.ref] = out[g].refs[r.ref] || { visits: 0, completed: 0 };
      out[g].refs[r.ref].completed += n;
    }
  }

  return new Response(JSON.stringify({ date, games: out }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60", ...DOCKET_CORS },
  });
}

// ─── One game's day, from the league (11 Nov 2026) ──────────────────────────
// For games with no stats API of their own (first: Guff Tumble, which keeps no
// database), the daily stats email reads the day from here. Public aggregates
// only, no ids or initials: how many opened it, how many finished, the average
// score and time, how many hit the day's maximum, and how the scores spread.
// GET /api/daystats?game=gufftumble&date=YYYY-MM-DD
async function serveDayStats(url, request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DOCKET_CORS });
  const game = url.searchParams.get("game") || "";
  const date = url.searchParams.get("date") || todayISO();
  if (!isLeagueGame(game)) return docketJson({ error: "Unknown game" }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return docketJson({ error: "Bad date" }, 400);
  const agg = await env.DB.prepare(
    `SELECT COUNT(*) AS finished, AVG(score) AS avgScore, AVG(ms) AS avgMs, MAX(max) AS max,
            SUM(CASE WHEN max > 0 AND score >= max THEN 1 ELSE 0 END) AS perfect,
            SUM(CASE WHEN score = 0 THEN 1 ELSE 0 END) AS zero
       FROM league_scores WHERE game = ? AND date = ?`
  ).bind(game, date).first();
  const { results: spread } = await env.DB.prepare(
    "SELECT score, COUNT(*) AS n FROM league_scores WHERE game = ? AND date = ? GROUP BY score ORDER BY score DESC"
  ).bind(game, date).all();
  const v = await env.DB.prepare(
    "SELECT COUNT(DISTINCT id) AS n FROM visits WHERE game = ? AND date = ?"
  ).bind(game, date).first();
  const out = {
    game, date,
    visitors: (v && v.n) || 0,
    finished: (agg && agg.finished) || 0,
    avgScore: agg && agg.avgScore != null ? Math.round(agg.avgScore * 10) / 10 : null,
    avgMs: agg && agg.avgMs != null ? Math.round(agg.avgMs) : null,
    max: (agg && agg.max) || null,
    perfect: (agg && agg.perfect) || 0,
    zero: (agg && agg.zero) || 0,
    spread: (spread || []).map((r) => ({ score: r.score, n: r.n })),
  };
  return new Response(JSON.stringify(out), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60", ...DOCKET_CORS },
  });
}

// ─── Each player's games and order (12 Oct 2026) ────────────────────────────
// Which of the daily games a player wants suggested, and in what order. Set on
// the hub (hub.carlosfandango.net, "Edit my games"), read by the hub and every
// game's guff bar, so it has to live here rather than in one site's storage.
// Saved against the browser's id, and also against the player's initials when
// they have signed, so it follows them to a new phone. Nothing else is stored.
//   order: every game key the player has seen, in their order
//   off:   the ones they switched off (not suggested; still playable)
//   known: the games that existed when they saved, so a game launched later
//          can switch itself on for everyone once
//   classic: (v2, 11 Nov 2026) the classic games they chose to keep in their
//          daily games. Hexadec, Spellbound and Guffinoes left the daily list
//          that day; a classic game is only suggested if it is in here.
// GET  /api/prefs?id=           → { prefs: {v, wag, order, off, known, classic, at} | null, keep? }
//   keep: (27 Nov 2026) only when there are no saved prefs: classic games to treat as daily
//         because they played them in the last two weeks (W&G Daily).
// POST /api/prefs {id, order, off, known, classic} → { ok: true }
//
// Moving old prefs over (Carl, 11 Nov 2026): a player keeps a classic game only if
// it was switched on in their saved list AND they played it in the last two weeks
// (docket ticks or league scores, under this id or any id with their initials).
// Done once, the first time their prefs are read; the answer is saved back.
//
// 27 Nov 2026 (Carl): Words and Guff Daily became a classic game too, to make room for
// Manic Guffer. "Anyone who has chosen to keep it in and plays regularly should see no
// change." So, by the same two-week rule:
//  - saved prefs (v2, without the `wag` mark): W&G Daily stays in their games, in the same
//    place in their order, if it was switched on and they played it in the last 14 days.
//    Done once, saved back with `wag: 1`.
//  - no saved prefs (they never edited the hub): GET answers `keep: ["wagdaily"]` for as long
//    as they keep playing it (any day in the last 14), and the bar and hub then treat it as
//    one of their daily games in its old place. Worked out afresh on every read.
const CLASSIC_GAMES = ["hexadec", "spellbound", "guffinoes", "wagdaily"];
const KEEP_IF_PLAYED = ["wagdaily"];
async function playedRecently(env, id, initials, games) {
  const ids = [id];
  if (initials) {
    const { results } = await env.DB.prepare("SELECT id FROM players WHERE initials = ? LIMIT 40").bind(initials).all();
    for (const r of results || []) if (r.id && !ids.includes(r.id)) ids.push(r.id);
  }
  const since = addDays(todayISO(), -14);
  const marks = ids.map(() => "?").join(",");
  const played = new Set();
  const cols = new Set(await docketGames(env));
  const dg = games.filter((g) => cols.has(g));
  if (dg.length) {
    const dk = await env.DB.prepare(
      "SELECT " + dg.map((g) => "MAX(" + g + ") AS " + g).join(", ") + " FROM docket WHERE id IN (" + marks + ") AND date >= ?"
    ).bind(...ids, since).first();
    for (const g of dg) if (dk && dk[g]) played.add(g);
  }
  const ls = await env.DB.prepare(
    "SELECT DISTINCT game FROM league_scores WHERE id IN (" + marks + ") AND date >= ? AND game IN (" + games.map(() => "?").join(",") + ")"
  ).bind(...ids, since, ...games).all();
  for (const r of ls.results || []) played.add(r.game);
  return played;
}
async function migrateClassic(env, prefs, id, initials) {
  const known = (prefs.known && prefs.known.length) ? prefs.known : (prefs.order || []);
  const off = prefs.off || [];
  const wasOn = CLASSIC_GAMES.filter((k) => !(off.includes(k) && known.includes(k)));
  let keep = [];
  if (wasOn.length) {
    const played = await playedRecently(env, id, initials, CLASSIC_GAMES);
    keep = wasOn.filter((k) => played.has(k));
  }
  return { v: 2, wag: 1, order: prefs.order || [], off: off.filter((k) => !CLASSIC_GAMES.includes(k)), known: prefs.known || [], classic: keep };
}
// v2 prefs saved before 27 Nov 2026: only W&G Daily needs deciding.
async function migrateWag(env, prefs, id, initials) {
  const known = (prefs.known && prefs.known.length) ? prefs.known : (prefs.order || []);
  const off = prefs.off || [];
  const classic = (prefs.classic || []).filter((k) => CLASSIC_GAMES.includes(k));
  const wasOn = classic.includes("wagdaily") || !(off.includes("wagdaily") && known.includes("wagdaily"));
  const keep = classic.filter((k) => k !== "wagdaily");
  if (wasOn && (await playedRecently(env, id, initials, ["wagdaily"])).has("wagdaily")) keep.push("wagdaily");
  return { ...prefs, v: 2, wag: 1, off: off.filter((k) => !CLASSIC_GAMES.includes(k)), classic: keep };
}
let prefsTableReady = false;
async function ensurePrefsTable(env) {
  if (prefsTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS guff_prefs (k TEXT PRIMARY KEY, prefs TEXT NOT NULL, at TEXT NOT NULL)"
  ).run();
  prefsTableReady = true;
}
function cleanKeys(list, max) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const k of list) {
    if (typeof k === "string" && DOCKET_GAMES.has(k) && k !== "twentee" && !out.includes(k)) out.push(k);
    if (out.length >= max) break;
  }
  return out;
}
async function servePrefs(url, request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DOCKET_CORS });
  await ensurePrefsTable(env);

  if (request.method === "GET") {
    const id = url.searchParams.get("id") || "";
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    const p = await env.DB.prepare("SELECT initials FROM players WHERE id = ?").bind(id).first();
    const keys = ["id:" + id];
    if (p && p.initials) keys.push("ini:" + p.initials);
    const { results } = await env.DB.prepare(
      "SELECT prefs, at FROM guff_prefs WHERE k IN (" + keys.map(() => "?").join(",") + ") ORDER BY at DESC LIMIT 1"
    ).bind(...keys).all();
    const row = results && results[0];
    if (!row) {
      let keep = [];
      try { keep = [...(await playedRecently(env, id, p && p.initials, KEEP_IF_PLAYED))]; } catch (err) { console.error("Keep check failed:", err); }
      return docketJson({ prefs: null, keep });
    }
    let prefs = null;
    try { prefs = JSON.parse(row.prefs); } catch { prefs = null; }
    if (prefs && (prefs.v !== 2 || !prefs.wag)) {
      // Saved before the classic games (11 Nov 2026), or before W&G Daily joined them
      // (27 Nov 2026): move over once and save back, keeping the old timestamp so nothing
      // else about which row wins changes.
      try {
        const moved = prefs.v !== 2 ? await migrateClassic(env, prefs, id, p && p.initials) : await migrateWag(env, prefs, id, p && p.initials);
        await env.DB.prepare(
          "UPDATE guff_prefs SET prefs = ? WHERE k IN (" + keys.map(() => "?").join(",") + ") AND prefs = ?"
        ).bind(JSON.stringify(moved), ...keys, row.prefs).run();
        prefs = moved;
      } catch (err) {
        console.error("Classic prefs move failed:", err);
      }
    }
    if (prefs) prefs.at = row.at;
    return docketJson({ prefs });
  }

  if (request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }
    const id = typeof body.id === "string" ? body.id : "";
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    const prefs = { order: cleanKeys(body.order, 30), off: cleanKeys(body.off, 30), known: cleanKeys(body.known, 30) };
    // A hub from before 11 Nov 2026 (cached in someone's browser) sends no classic list:
    // save the old shape, and the next read moves it over by the two-week rule.
    if (Array.isArray(body.classic)) {
      prefs.v = 2;
      prefs.classic = cleanKeys(body.classic, 10).filter((k) => CLASSIC_GAMES.includes(k));
      // A hub or bar from before 27 Nov 2026 still thinks W&G Daily is a daily game: if it
      // is switched on there, keep it on for now and leave off the `wag` mark, so the next
      // read settles it by the two-week rule.
      if (body.wag) prefs.wag = 1;
      else if (prefs.order.includes("wagdaily") && !prefs.off.includes("wagdaily") && !prefs.classic.includes("wagdaily")) prefs.classic.push("wagdaily");
      prefs.off = prefs.off.filter((k) => !CLASSIC_GAMES.includes(k));
    }
    const at = new Date().toISOString();
    const text = JSON.stringify(prefs);
    const p = await env.DB.prepare("SELECT initials FROM players WHERE id = ?").bind(id).first();
    const stmts = [env.DB.prepare(
      "INSERT INTO guff_prefs (k, prefs, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET prefs = excluded.prefs, at = excluded.at"
    ).bind("id:" + id, text, at)];
    if (p && p.initials) stmts.push(env.DB.prepare(
      "INSERT INTO guff_prefs (k, prefs, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET prefs = excluded.prefs, at = excluded.at"
    ).bind("ini:" + p.initials, text, at));
    await env.DB.batch(stmts);
    return docketJson({ ok: true, at });
  }

  return docketJson({ error: "Not found" }, 404);
}

// ─── Guff Lab feedback (25 Oct 2026) ────────────────────────────────────────
// Thumbs up or down, plus optional free text, from games in the Guff Lab
// (sneak previews not yet in the league). First game: This Way Up.
// One row per player, game and day: a later vote or comment that day updates it.
// ctx is a small JSON blob from the game (score, landed or popped, first ever
// flight, tortoise used, phone or desktop) so the votes can be read in context.
// POST /api/lab-feedback {game, id, date, vote: 1|-1, comment?, ctx?} → { ok }
// GET  /api/lab-feedback?game=  (Authorization: Bearer ADMIN_TOKEN) → { rows }
// The Worker creates the table on first use; see migrations/2026-10-25-lab-feedback.sql.
const LAB_GAMES = new Set(["thiswayup"]);
let labTableReady = false;
async function ensureLabTable(env) {
  if (labTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS lab_feedback (game TEXT NOT NULL, id TEXT NOT NULL, date TEXT NOT NULL, vote INTEGER NOT NULL, comment TEXT, ctx TEXT, at TEXT NOT NULL, PRIMARY KEY (game, id, date))"
  ).run();
  labTableReady = true;
}
function cleanCtx(ctx) {
  if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) return null;
  const out = {};
  for (const [k, v] of Object.entries(ctx).slice(0, 20)) {
    if (!/^[a-zA-Z]{1,20}$/.test(k)) continue;
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = v.slice(0, 40);
  }
  return JSON.stringify(out);
}
async function serveLabFeedback(url, request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...DOCKET_CORS, "Access-Control-Allow-Headers": "Content-Type, Authorization" } });
  await ensureLabTable(env);

  if (request.method === "GET") {
    const auth = request.headers.get("Authorization") || "";
    if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) return docketJson({ error: "Unauthorized" }, 401);
    const game = url.searchParams.get("game") || "thiswayup";
    if (!LAB_GAMES.has(game)) return docketJson({ error: "Unknown game" }, 400);
    const { results } = await env.DB.prepare(
      "SELECT date, vote, comment, ctx, at, substr(id, 1, 6) AS who FROM lab_feedback WHERE game = ? ORDER BY at DESC LIMIT 2000"
    ).bind(game).all();
    const rows = (results || []).map(r => {
      let ctx = null;
      try { ctx = r.ctx ? JSON.parse(r.ctx) : null; } catch { ctx = null; }
      return { date: r.date, vote: r.vote, comment: r.comment || "", ctx, at: r.at, who: r.who };
    });
    return docketJson({ game, rows });
  }

  if (request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }
    const today = todayISO();
    const game = typeof body.game === "string" ? body.game : "";
    const id = typeof body.id === "string" ? body.id : "";
    const date = typeof body.date === "string" ? body.date : today;
    const vote = body.vote === 1 || body.vote === -1 ? body.vote : 0;
    const comment = typeof body.comment === "string" ? body.comment.trim().slice(0, 1000) : "";
    if (!LAB_GAMES.has(game)) return docketJson({ error: "Unknown game" }, 400);
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    if (date !== today && date !== addDays(today, -1)) return docketJson({ error: "Bad date" }, 400);
    if (!vote) return docketJson({ error: "Vote must be 1 or -1" }, 400);
    await env.DB.prepare(
      `INSERT INTO lab_feedback (game, id, date, vote, comment, ctx, at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(game, id, date) DO UPDATE SET vote = excluded.vote,
         comment = CASE WHEN excluded.comment <> '' THEN excluded.comment ELSE lab_feedback.comment END,
         ctx = COALESCE(excluded.ctx, lab_feedback.ctx), at = excluded.at`
    ).bind(game, id, date, vote, comment, cleanCtx(body.ctx), new Date().toISOString()).run();
    return docketJson({ ok: true });
  }

  return docketJson({ error: "Not found" }, 404);
}

// ─── Lab plays (25 Nov 2026) ─────────────────────────────────────────────────
// Play counts for standalone games that are not Guff games yet (no league, bar or
// hub), so they stay out of visits, rank and the docket. First game: Manic Guffer.
// POST /api/lab-play {game, id, date, ev, len?, secs?, tries?, bot?} → { ok }
//   ev: open (opened the page), practice (started a Practice Pit go), real (started
//   a real go), score (banked the day's real word: len letters, secs, tries real goes).
// One row per player, game, day and event; repeats add to n. Bots are dropped the same
// way as /api/visit. The Worker creates the table on first use (no migration needed).
const LAB_PLAY_GAMES = new Set(["manic"]);
const LAB_PLAY_EVENTS = new Set(["open", "practice", "real", "score"]);
let labPlaysReady = false;
async function ensureLabPlays(env) {
  if (labPlaysReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS lab_plays (game TEXT NOT NULL, id TEXT NOT NULL, date TEXT NOT NULL, ev TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 1, len INTEGER, secs REAL, tries INTEGER, at TEXT NOT NULL, PRIMARY KEY (game, id, date, ev))"
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_lab_plays_date ON lab_plays(game, date, ev)").run();
  labPlaysReady = true;
}
async function serveLabPlay(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DOCKET_CORS });
  if (request.method !== "POST") return docketJson({ error: "POST only" }, 405);
  let body = {};
  try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }
  const today = todayISO();
  const game = typeof body.game === "string" ? body.game : "";
  const id = typeof body.id === "string" ? body.id : "";
  const date = typeof body.date === "string" ? body.date : today;
  const ev = typeof body.ev === "string" ? body.ev : "";
  if (!LAB_PLAY_GAMES.has(game)) return docketJson({ error: "Unknown game" }, 400);
  if (!LAB_PLAY_EVENTS.has(ev)) return docketJson({ error: "Unknown event" }, 400);
  if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
  if (date !== today && date !== addDays(today, -1)) return docketJson({ error: "Bad date" }, 400);
  if (isBotVisit(request, body)) return docketJson({ ok: true, skipped: "bot" });
  const num = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
  const len = ev === "score" ? num(body.len, 3, 20) : null;
  const secs = ev === "score" ? num(body.secs, 0, 3600) : null;
  const tries = ev === "score" ? num(body.tries, 1, 999) : null;
  await ensureLabPlays(env);
  await env.DB.prepare(
    `INSERT INTO lab_plays (game, id, date, ev, n, len, secs, tries, at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
     ON CONFLICT(game, id, date, ev) DO UPDATE SET n = MIN(lab_plays.n + 1, 500), at = excluded.at,
       len = COALESCE(lab_plays.len, excluded.len), secs = COALESCE(lab_plays.secs, excluded.secs),
       tries = COALESCE(lab_plays.tries, excluded.tries)`
  ).bind(game, id, date, ev, len, secs, tries, new Date().toISOString()).run();
  return docketJson({ ok: true });
}

function validDocketId(id) {
  return /^[A-Za-z0-9-]{8,64}$/.test(id);
}

function docketPlayed(row) {
  return {
    pqd: !!row?.pqd,
    whenly: !!row?.whenly,
    whatword: !!row?.whatword,
    groupie: !!row?.groupie,
    twentee: !!row?.twentee,
    spellbound: !!row?.spellbound,
    guffinoes: !!row?.guffinoes,
    hexadec: !!row?.hexadec,
    wagdaily: !!row?.wagdaily,
    wordminer: !!row?.wordminer,
    guffitaire: !!row?.guffitaire,
    helmet: !!row?.helmet,
    wordraver: !!row?.wordraver,
    gufftumble: !!row?.gufftumble,
    whenlyfootball: !!row?.whenlyfootball,
    manic: !!row?.manic,
  };
}

function docketJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...DOCKET_CORS },
  });
}

// The front end pings this once per player when a grid is finished.
// Aggregate counts only — no identifiers, nothing personal.
async function servePlayed(request, env) {
  if (request.method !== "POST") return json({ error: "POST only" }, 405);

  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request" }, 400);
  }

  const today = todayISO();
  const date = typeof body.date === "string" ? body.date : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Bad date" }, 400);
  if (date > today || date < env.EPOCH_DATE) return json({ error: "Bad date" }, 400);

  const won = body.won ? 1 : 0;
  const mistakes = Math.min(Math.max(parseInt(body.mistakes ?? 0, 10) || 0, 0), 4);
  // Solve-order score: 0–24 — each fired level × a boldness weight
  // (first fire ×3, second ×2, third ×1, forced last fire ×0), plus a
  // 4-point clean-sweep bonus for leaving level 1 as the freebie.
  const score = Math.min(Math.max(parseInt(body.score ?? 0, 10) || 0, 0), 24);

  await env.DB.prepare(
    `INSERT INTO plays (date, total, wins, mistakes_sum, score_sum) VALUES (?, 1, ?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET
       total = total + 1,
       wins = wins + excluded.wins,
       mistakes_sum = mistakes_sum + excluded.mistakes_sum,
       score_sum = score_sum + excluded.score_sum`
  ).bind(date, won, mistakes, score).run();

  return json({ ok: true }, 200, 0);
}

// Play counts for the daily report email. Admin-gated like /api/generate.
async function serveStats(url, env, request) {
  const auth = request.headers.get("Authorization") || "";
  if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`)
    return json({ error: "Unauthorized" }, 401);

  const date = url.searchParams.get("date") || todayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Bad date" }, 400);

  const day = await env.DB.prepare(
    "SELECT total, wins, mistakes_sum, score_sum FROM plays WHERE date = ?"
  ).bind(date).first();

  const all = await env.DB.prepare(
    "SELECT COALESCE(SUM(total),0) AS players, COALESCE(SUM(wins),0) AS wins, COUNT(*) AS days FROM plays"
  ).first();

  const players = day?.total || 0;
  return json({
    date,
    players,
    wins: day?.wins || 0,
    solveRate: players ? Math.round(((day?.wins || 0) / players) * 100) : null,
    avgMistakes: players ? Math.round(((day?.mistakes_sum || 0) / players) * 10) / 10 : null,
    avgScore: players ? Math.round(((day?.score_sum || 0) / players) * 10) / 10 : null,
    allTime: { players: all?.players || 0, wins: all?.wins || 0, days: all?.days || 0 },
  }, 200, 0);
}

// Retired 23 Oct 2026: the site no longer calls the Anthropic API. Grids
// are written weekly by a Claude scheduled task (on Carl's subscription),
// put into the `pending` table, and filed by the morning cron below.
async function serveGenerate(request, env) {
  return json({ error: "Generation moved to the weekly Claude top-up. See README." }, 410);
}

// ─── SEO ────────────────────────────────────────────────────────────────────

function serveRobots(url) {
  const body = `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${url.origin}/sitemap.xml\n`;
  return new Response(body, {
    headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=86400" },
  });
}

async function serveSitemap(url, env) {
  const today = todayISO();
  const { results } = await env.DB.prepare(
    "SELECT date FROM days WHERE date <= ? ORDER BY date DESC"
  )
    .bind(today)
    .all();

  const urls = [
    `  <url><loc>${url.origin}/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>`,
    ...(results || []).map(
      (r) =>
        `  <url><loc>${url.origin}/?date=${r.date}</loc><lastmod>${r.date}</lastmod><changefreq>never</changefreq><priority>0.4</priority></url>`
    ),
  ].join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return new Response(xml, {
    headers: { "Content-Type": "application/xml", "Cache-Control": "public, max-age=3600" },
  });
}


// ─── The Guff games league ──────────────────────────────────────────────────
// Three initials, entered once, attached to the same anonymous cross-site id
// the docket uses. Every game reports its daily score here; the league page
// on the guff hub reads the tables. Cross-origin by design, same as the
// docket. No accounts — three letters and glory.
//
// PINs (6 Oct 2026): one four-digit PIN per set of initials, shared by every
// Guff game, Ducks included. Initials with no PIN behave exactly as before.
// Once someone locks them (POST /api/league/lock, from a browser that holds
// them), signing them on any other browser needs the PIN. Five wrong PINs an
// hour per initials, then a wait. Forgotten PIN: delete the cabinet row.

const PIN_TRIES_PER_HOUR = 5;
async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const validPin = (pin) => /^\d{4}$/.test(pin);
async function cabinetRow(env, initials) {
  return env.DB.prepare("SELECT initials, pin_hash, salt FROM cabinet WHERE initials = ?").bind(initials).first();
}
/** Check a PIN against locked initials: "ok", "wrong" or "wait" (too many wrong ones this hour). */
async function checkPin(env, row, pin) {
  const since = new Date(Date.now() - 3600e3).toISOString();
  const t = await env.DB.prepare("SELECT COUNT(*) AS n FROM pin_tries WHERE initials = ? AND at > ?").bind(row.initials, since).first();
  if ((t?.n || 0) >= PIN_TRIES_PER_HOUR) return "wait";
  if (validPin(pin) && (await sha256hex(`${row.salt}:${row.initials}:${pin}`)) === row.pin_hash) return "ok";
  await env.DB.prepare("INSERT INTO pin_tries (initials, at) VALUES (?, ?)").bind(row.initials, new Date().toISOString()).run();
  return "wrong";
}
const PIN_SAYS = {
  need: (ini) => `${ini} is locked with a PIN. What's yours?`,
  wrong: () => "That's not the PIN. Try again.",
  wait: () => "Too many wrong PINs. Try again in an hour.",
};

const INITIALS_BLOCKLIST = new Set([
  "ASS", "FUK", "FUC", "FCK", "SHT", "CNT", "DIK", "COK", "FAG", "NIG",
]);

// Every score filed under a set of initials, each with its day's position (the
// today table's order) and how many were on that board. Shared by /me and
// /profile (24 Oct 2026). Two ids under the same initials on the same game on
// the same day: the first one filed counts.
async function playerRows(env, initials) {
  const { results: raw } = await env.DB.prepare(
    `WITH r AS (
       SELECT s.date AS d, s.game AS g, s.score AS s, s.max AS m, s.display AS disp,
              s.ms, s.at, s.rowid AS rid, pl.initials AS ini,
              ROW_NUMBER() OVER (PARTITION BY s.date, s.game
                ORDER BY s.score DESC, (s.ms IS NULL) ASC, s.ms ASC, s.rowid ASC) AS rk,
              COUNT(*) OVER (PARTITION BY s.date, s.game) AS n
       FROM league_scores s JOIN players pl ON pl.id = s.id
     )
     SELECT d, g, s, m, disp, ms, at, rk, n, rid FROM r WHERE ini = ? ORDER BY d ASC, rid ASC`
  ).bind(initials).all();
  const seen = new Set();
  const rows = [];
  for (const r of raw || []) {
    const k = r.d + "|" + r.g;
    if (seen.has(k)) continue;
    seen.add(k);
    delete r.rid;
    rows.push(r);
  }
  return rows;
}

async function serveLeague(url, request, env, path) {
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers: { ...DOCKET_CORS, "Access-Control-Allow-Headers": "Content-Type, Authorization" } });

  const today = todayISO();

  // Cheers on scores (27 Oct 2026): /api/league/cheer, /cheers/*, /cheered. See src/cheers.js.
  if (path === "/api/league/cheer" || path.startsWith("/api/league/cheers/") || path === "/api/league/cheered") {
    try {
      const res = await serveCheers(url, request, env, path, { json: docketJson, validId: validDocketId, games: LEAGUE_GAMES });
      if (res) return res;
    } catch (err) {
      console.error(`${path} failed:`, err);
      return docketJson({ error: "Internal error" }, 500);   // with CORS, so the page sees the error
    }
  }

  // GET /api/league/player?id= → { initials } (or {})
  if (path === "/api/league/player" && request.method === "GET") {
    const id = url.searchParams.get("id") || "";
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    const row = await env.DB.prepare("SELECT initials FROM players WHERE id = ?").bind(id).first();
    if (!row) return docketJson({});
    const lock = await cabinetRow(env, row.initials);
    return docketJson({ initials: row.initials, locked: !!lock });
  }

  // POST /api/league/lock { id, pin, old? } → lock the initials this id holds with a PIN,
  // or change the PIN (old needed). The first browser to lock a set of initials owns them.
  if (path === "/api/league/lock" && request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }
    const id = String(body.id || ""), pin = String(body.pin || "");
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    if (!validPin(pin)) return docketJson({ error: "Four numbers, please." }, 400);
    const p = await env.DB.prepare("SELECT initials FROM players WHERE id = ?").bind(id).first();
    if (!p) return docketJson({ error: "Sign your initials first." }, 400);
    const lock = await cabinetRow(env, p.initials);
    const now = new Date().toISOString();
    const salt = crypto.randomUUID();
    const hash = await sha256hex(`${salt}:${p.initials}:${pin}`);
    if (lock) {
      if (body.old === undefined) return docketJson({ error: `${p.initials} already has a PIN.`, locked: true }, 409);
      const c = await checkPin(env, lock, String(body.old));
      if (c !== "ok") return docketJson({ error: PIN_SAYS[c](), wrong: c === "wrong" }, c === "wait" ? 429 : 403);
      await env.DB.prepare("UPDATE cabinet SET pin_hash = ?, salt = ?, updated = ? WHERE initials = ?").bind(hash, salt, now, p.initials).run();
      return docketJson({ ok: true, initials: p.initials, locked: true, changed: true });
    }
    // INSERT OR IGNORE: two browsers locking the same initials at once, the first one wins
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO cabinet (initials, pin_hash, salt, created, updated) VALUES (?, ?, ?, ?, ?)").bind(p.initials, hash, salt, now, now).run();
    if (!ins.meta?.changes) return docketJson({ error: `${p.initials} already has a PIN.`, locked: true }, 409);
    return docketJson({ ok: true, initials: p.initials, locked: true });
  }

  // POST /api/league/initials { id, initials }
  if (path === "/api/league/initials" && request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }
    const id = String(body.id || "");
    const initials = String(body.initials || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3);
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    if (initials.length !== 3)
      return docketJson({ error: "Three letters. It is the arcade way." }, 400);
    if (INITIALS_BLOCKLIST.has(initials))
      return docketJson({ error: "The arcade cabinet refuses those letters." }, 400);
    // Locked initials need the PIN, unless this browser already holds them.
    const lock = await cabinetRow(env, initials);
    if (lock) {
      const held = await env.DB.prepare("SELECT initials FROM players WHERE id = ?").bind(id).first();
      if (!held || held.initials !== initials) {
        if (body.pin === undefined || body.pin === null || body.pin === "")
          return docketJson({ error: PIN_SAYS.need(initials), needPin: true, initials }, 403);
        const c = await checkPin(env, lock, String(body.pin));
        if (c !== "ok") return docketJson({ error: PIN_SAYS[c](), needPin: true, wrong: c === "wrong", initials }, c === "wait" ? 429 : 403);
      }
    }
    await env.DB.prepare(
      `INSERT INTO players (id, initials, created) VALUES (?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET initials = excluded.initials`
    ).bind(id, initials).run();
    return docketJson({ ok: true, initials, locked: !!lock });
  }

  // POST /api/league/score { id, date, game, score, max, display, ms? }
  // ms: time taken, the tie-break (30 Sept 2026). Equal scores rank timed above
  // untimed, then fastest first, then whoever got there first.
  // Scores are stored even before initials exist — the join hides them
  // until the player signs the cabinet.
  if (path === "/api/league/score" && request.method === "POST") {
    let body = {};
    try { body = await request.json(); } catch { return docketJson({ error: "Invalid request" }, 400); }
    const id = String(body.id || "");
    const date = String(body.date || today);
    const game = String(body.game || "");
    const score = Math.max(0, Math.min(9999, parseInt(body.score, 10) || 0));
    const max = Math.max(0, Math.min(9999, parseInt(body.max, 10) || 0));
    const display = String(body.display || "").slice(0, 24);
    // A time is a real number of milliseconds under a day, or nothing.
    const msRaw = parseInt(body.ms, 10);
    const ms = Number.isFinite(msRaw) && msRaw > 0 && msRaw < 86400000 ? msRaw : null;
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    if (!isLeagueGame(game)) return docketJson({ error: "Unknown game" }, 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return docketJson({ error: "Bad date" }, 400);
    // Today or yesterday only, and never twice: first score of the day stands.
    if (date !== today && date !== addDays(today, -1))
      return docketJson({ error: "Bad date" }, 400);
    // All-time record? Judged against what the all-time table shows (signed
    // players only), before this score goes in, and only once a game has a
    // history worth beating: the first fortnight of a new game is not a
    // record every morning. Feeds the bar's celebration line (26 Sept 2026).
    const RECORD_MIN_SCORES = 20;
    const prior = await env.DB.prepare(
      `SELECT MAX(s.score) AS best, COUNT(*) AS n
       FROM league_scores s JOIN players p ON p.id = s.id
       WHERE s.game = ? AND NOT (s.id = ? AND s.date = ?)`
    ).bind(game, id, date).first();
    // Equalling the best score can still be a record now: the fastest time at
    // that score, or the first time at all if nobody at that score was timed.
    let fastestAtBest = null;
    if (ms !== null && prior && prior.best !== null && score === prior.best) {
      const f = await env.DB.prepare(
        `SELECT MIN(s.ms) AS fastest
         FROM league_scores s JOIN players p ON p.id = s.id
         WHERE s.game = ? AND s.score = ? AND NOT (s.id = ? AND s.date = ?)`
      ).bind(game, score, id, date).first();
      fastestAtBest = f ? f.fastest : null;
    }
    const ins = await env.DB.prepare(
      `INSERT OR IGNORE INTO league_scores (id, date, game, score, max, display, ms, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    ).bind(id, date, game, score, max, display, ms).run();
    const stored = !!(ins && ins.meta && ins.meta.changes);
    // The replay rides along with the score (6 Oct 2026) and is kept only when
    // the score is: the first score of the day is the one that can be watched.
    // A game's own JSON, opaque here, 32 KB at most. Never fails the score.
    if (stored && body.replay && typeof body.replay === "object") {
      try {
        const data = JSON.stringify(body.replay);
        if (data.length <= 32768)
          await env.DB.prepare(
            "INSERT OR IGNORE INTO league_replays (id, date, game, data, at) VALUES (?, ?, ?, ?, datetime('now'))"
          ).bind(id, date, game, data).run();
      } catch (e) {}
    }
    const beats = score > (prior?.best || 0) ||
      (ms !== null && score === prior?.best && (fastestAtBest === null || ms < fastestAtBest));
    const record = stored && score > 0 && (prior?.n || 0) >= RECORD_MIN_SCORES && beats;
    const p = await env.DB.prepare("SELECT initials FROM players WHERE id = ?").bind(id).first();
    // GuffBot salutes every all-time record and every maximum score (27 Oct 2026),
    // a cheer from him on the league so a great score never sits there unloved.
    // "Maximum" is only trusted where the top score is fixed (3/3, 24/24, 50/50, 10/10), the
    // same list the bar's party uses; open-ended games say `perfect` when they know.
    const SALUTE_FIXED = new Set(["pqd", "groupie", "whatword", "whenly", "whenlyfootball"]);
    const perfect = body.perfect === true || (SALUTE_FIXED.has(game) && max > 0 && score >= max);
    if (stored && p && score > 0 && (record || perfect))
      await guffbotSalute(env, game, date, p.initials);
    // Cheers other players have given this player since they last looked, for the
    // bar's news line (27 Oct 2026). Never fails the score.
    let cheers = null;
    if (p) { try { cheers = await cheersNews(env, p.initials); } catch (e) { cheers = null; } }
    // Not stored means an earlier score already holds this day: hand it back
    // so the bar can say which score counts (30 Sept 2026).
    let existing = null;
    if (!stored) {
      existing = await env.DB.prepare(
        "SELECT score, max, display FROM league_scores WHERE id = ? AND date = ? AND game = ?"
      ).bind(id, date, game).first();
    }
    return docketJson({ ok: true, initials: p ? p.initials : null, stored, record, existing, cheers });
  }

  // GET /api/league/me?id= → everything the "My stats" page needs (5 Oct 2026).
  // The player is whoever holds this id's initials: a person on two devices, or
  // before and after clearing a browser, ends up with several ids under the same
  // three letters, and their history should follow them. Each row carries the
  // day's position (same order as the today table) and how many were on it.
  // The page does the sums; this just hands over the rows.
  if (path === "/api/league/me" && request.method === "GET") {
    const id = url.searchParams.get("id") || "";
    if (!validDocketId(id)) return docketJson({ error: "Bad id" }, 400);
    const p = await env.DB.prepare("SELECT initials FROM players WHERE id = ?").bind(id).first();
    if (!p) return docketJson({ initials: null, rows: [], avg: {} });
    const rows = await playerRows(env, p.initials);
    const { results: av } = await env.DB.prepare(
      `SELECT s.game AS g, AVG(s.score) AS a, COUNT(*) AS n
       FROM league_scores s JOIN players pl ON pl.id = s.id GROUP BY s.game`
    ).all();
    const avg = {};
    for (const a of av || []) avg[a.g] = { a: Math.round(a.a * 10) / 10, n: a.n };
    return docketJson({ initials: p.initials, today, rows, avg });
  }

  // GET /api/league/profile?ini=CSL → a player's public page (24 Oct 2026, Carl:
  // "each player should have their own page: how they rank versus other people in
  // different games, stats beyond the top ten"). Two parts:
  //   rows: every score under these initials with its day's position, as /me
  //   standings: per game, EVERY player's best ever score, ranked. The asker finds
  //              their own row by initials. One row per player per game (their best:
  //              score, then fastest), ordered as the all-time table is. So the
  //              player who is 23rd of 31 at Guffitaire sees exactly that.
  if (path === "/api/league/profile" && request.method === "GET") {
    const ini = String(url.searchParams.get("ini") || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3);
    if (ini.length !== 3) return docketJson({ error: "Bad initials" }, 400);
    const known = await env.DB.prepare("SELECT 1 AS k FROM players WHERE initials = ? LIMIT 1").bind(ini).first();
    if (!known) return docketJson({ initials: ini, known: false, rows: [], standings: {}, avg: {} }, 404);
    const rows = await playerRows(env, ini);
    const { results: st } = await env.DB.prepare(
      `WITH best AS (
         SELECT s.game, pl.initials, s.score, s.max, s.display, s.ms, s.date,
                ROW_NUMBER() OVER (PARTITION BY s.game, pl.initials
                  ORDER BY s.score DESC, (s.ms IS NULL) ASC, s.ms ASC, s.date ASC, s.rowid ASC) AS rn,
                COUNT(*) OVER (PARTITION BY s.game, pl.initials) AS plays
         FROM league_scores s JOIN players pl ON pl.id = s.id
         WHERE s.score > 0
       )
       SELECT game AS g, initials AS ini, score AS s, max AS m, display AS disp, ms, date AS d, plays
       FROM best WHERE rn = 1
       ORDER BY game, score DESC, (ms IS NULL) ASC, ms ASC, date ASC`
    ).all();
    const standings = {};
    for (const r of st || []) (standings[r.g] = standings[r.g] || []).push(r);
    const { results: av } = await env.DB.prepare(
      `SELECT s.game AS g, AVG(s.score) AS a, COUNT(*) AS n
       FROM league_scores s JOIN players pl ON pl.id = s.id GROUP BY s.game`
    ).all();
    const avg = {};
    for (const a of av || []) avg[a.g] = { a: Math.round(a.a * 10) / 10, n: a.n };
    // Cheers this player has been given (27 Oct 2026), newest first, for the player page.
    const cheers = await cheersReceived(env, ini);
    return docketJson({ initials: ini, known: true, today, rows, standings, avg, cheers });
  }

  // GET /api/league/replay?game=&date=&ini= → a score's replay, for the game's
  // watch mode (6 Oct 2026). The league names a score by its initials and day,
  // never by the anonymous id. Two ids under the same initials on the same day:
  // the higher score, which is the one the table shows.
  if (path === "/api/league/replay" && request.method === "GET") {
    const game = url.searchParams.get("game") || "";
    const date = url.searchParams.get("date") || "";
    const ini = String(url.searchParams.get("ini") || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3);
    if (!isLeagueGame(game)) return docketJson({ error: "Unknown game" }, 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return docketJson({ error: "Bad date" }, 400);
    if (ini.length !== 3) return docketJson({ error: "Bad initials" }, 400);
    const row = await env.DB.prepare(
      `SELECT s.score, s.display, s.ms, r.data
       FROM league_scores s JOIN players p ON p.id = s.id
       JOIN league_replays r ON r.id = s.id AND r.date = s.date AND r.game = s.game
       WHERE s.game = ? AND s.date = ? AND p.initials = ?
       ORDER BY s.score DESC, (s.ms IS NULL) ASC, s.ms ASC, s.rowid ASC LIMIT 1`
    ).bind(game, date, ini).first();
    if (!row) return docketJson({ error: "No replay for that score" }, 404);
    let replay = null;
    try { replay = JSON.parse(row.data); } catch (e) {}
    return docketJson({ game, date, initials: ini, score: row.score, display: row.display, ms: row.ms, replay });
  }

  // GET /api/league/board?game=whenlyfootball&id= → one game's whole league in one call
  // (14 Nov 2026, Carl, for Whenly Football's own league page):
  //   today: today's scores, best first (score, then timed above untimed, then fastest).
  //   week:  a ROLLING seven days (today and the six before), at least BOARD_MIN days played
  //          to qualify; ranked by average score, then average time (quicker first).
  //   month: the calendar month so far, same rule and ranking; `champs` is last month's top three.
  //   all:   the best single scores ever, whoever set them, a tie to whoever got there first.
  // One row per initials per day (two devices on one day: the better score). `me` is the
  // asker's own row in each table with its position, so they can see where they stand even
  // outside the top rows, plus how many days they have played in each window.
  if (path === "/api/league/board" && request.method === "GET") {
    const game = url.searchParams.get("game") || "";
    if (!isLeagueGame(game)) return docketJson({ error: "Unknown game" }, 400);
    const BOARD_ROWS = 25, BOARD_MIN = 3;
    const id = url.searchParams.get("id") || "";
    const meRow = validDocketId(id) ? await env.DB.prepare("SELECT initials FROM players WHERE id = ?").bind(id).first() : null;
    const myIni = meRow ? meRow.initials : null;
    const weekFrom = addDays(today, -6);
    const monthFrom = today.slice(0, 8) + "01";
    const prevTo = addDays(monthFrom, -1), prevFrom = prevTo.slice(0, 8) + "01";

    const daily = async (from, to) => {
      const { results } = await env.DB.prepare(
        `WITH r AS (
           SELECT p.initials AS ini, s.date AS d, s.score, s.max, s.display, s.ms, s.at, s.rowid AS rid,
                  ROW_NUMBER() OVER (PARTITION BY p.initials, s.date
                    ORDER BY s.score DESC, (s.ms IS NULL) ASC, s.ms ASC, s.rowid ASC) AS k
           FROM league_scores s JOIN players p ON p.id = s.id
           WHERE s.game = ? AND s.date BETWEEN ? AND ?
         )
         SELECT ini, d, score, max, display, ms, at FROM r WHERE k = 1
         ORDER BY score DESC, (ms IS NULL) ASC, ms ASC, rid ASC`
      ).bind(game, from, to).all();
      return results || [];
    };
    const ranked = (rows, map) => {
      const out = [];
      let mine = null;
      rows.forEach((r, i) => {
        const row = { rank: i + 1, ...map(r) };
        if (i < BOARD_ROWS) out.push(row);
        if (myIni && r.ini === myIni && !mine) mine = row;
      });
      return { rows: out, total: rows.length, me: mine };
    };
    const period = async (from, to) => {
      const days = await daily(from, to);
      const by = new Map();
      for (const r of days) {
        const p = by.get(r.ini) || { ini: r.ini, days: 0, sum: 0, msSum: 0, timed: 0, max: r.max };
        p.days++; p.sum += r.score;
        if (r.ms != null) { p.msSum += r.ms; p.timed++; }
        by.set(r.ini, p);
      }
      const all = [...by.values()].map((p) => ({ ini: p.ini, days: p.days, avg: p.sum / p.days, ms: p.timed ? p.msSum / p.timed : null, max: p.max }));
      const myDays = myIni ? (by.get(myIni)?.days || 0) : 0;
      const q = all.filter((p) => p.days >= BOARD_MIN)
        .sort((a, b) => b.avg - a.avg || (a.ms == null) - (b.ms == null) || (a.ms || 0) - (b.ms || 0) || b.days - a.days || a.ini.localeCompare(b.ini));
      const t = ranked(q, (p) => ({ initials: p.ini, days: p.days, avg: Math.round(p.avg * 10) / 10, max: p.max, ms: p.ms != null ? Math.round(p.ms) : null }));
      return { from, to, min: BOARD_MIN, ...t, myDays, chasing: all.length - q.length };
    };

    const todayRows = await daily(today, today);
    const todayT = ranked(todayRows.map((r) => ({ ...r })), (r) => ({ initials: r.ini, score: r.score, max: r.max, display: r.display, ms: r.ms, at: r.at }));
    // Every score on today's board as [score, ms], so a game can say "better than 72% of today's
    // players" for anyone, signed in or not (14 Nov 2026, Whenly Football's brag line).
    todayT.all = todayRows.slice(0, 2000).map((r) => [r.score, r.ms]);
    const [week, month, prevMonth] = await Promise.all([period(weekFrom, today), period(monthFrom, today), period(prevFrom, prevTo)]);
    const { results: best } = await env.DB.prepare(
      `SELECT p.initials AS ini, s.score, s.max, s.display, s.ms, s.date AS d
       FROM league_scores s JOIN players p ON p.id = s.id
       WHERE s.game = ? AND s.score > 0
       ORDER BY s.score DESC, (s.ms IS NULL) ASC, s.ms ASC, s.date ASC, s.rowid ASC
       LIMIT ?`
    ).bind(game, BOARD_ROWS).all();
    const all = { rows: (best || []).map((r, i) => ({ rank: i + 1, initials: r.ini, score: r.score, max: r.max, display: r.display, ms: r.ms, date: r.d })) };
    // Cheers on the scores shown (14 Nov 2026), as `ch: [{ e, by }]`, the same as the main league
    const dayRows = todayT.rows.slice();
    if (todayT.me && !dayRows.includes(todayT.me)) dayRows.push(todayT.me);
    await attachCheers(env, "today", today, { [game]: dayRows });
    await attachCheers(env, "all", null, { [game]: all.rows });
    return docketJson({
      game, today, initials: myIni,
      day: todayT, week, month: { ...month, champs: prevMonth.rows.slice(0, 3), prev: { from: prevFrom, to: prevTo } }, all,
    });
  }

  // GET /api/league?mode=week|month → who is doing best this week / this month, per game
  // (7 Nov 2026, Carl, from a player's idea: if you don't check back at the end of the day you
  // have no idea how you did against everyone else). Calendar periods, UK days: Monday to today,
  // and the 1st to today. To qualify you need at least 2 days played in the week, 8 in the month.
  // Ranked by your average over the days you played: share of the day's top score where the game
  // has one (so an easy day and a hard day weigh the same), raw score where it doesn't
  // (Spellbound; and Guffitaire, whose `max` is each player's own, not the day's), then average time (quicker first), then more days played. One day counts once
  // per player (two devices on one day: the better score). `champs` is the period before:
  // last week's or last month's final top three, so a fresh week still has something to show.
  if (path === "/api/league" && request.method === "GET" && (url.searchParams.get("mode") === "week" || url.searchParams.get("mode") === "month")) {
    const mode = url.searchParams.get("mode");
    const to = today;
    let from, prevFrom, prevTo, min;
    if (mode === "week") {
      const dow = (new Date(to + "T12:00:00Z").getUTCDay() + 6) % 7;   // Monday 0 .. Sunday 6
      from = addDays(to, -dow); prevFrom = addDays(from, -7); prevTo = addDays(from, -1); min = 2;
    } else {
      from = to.slice(0, 8) + "01"; prevTo = addDays(from, -1); prevFrom = prevTo.slice(0, 8) + "01"; min = 8;
    }
    const standings = async (a, b, limit) => {
      const { results } = await env.DB.prepare(
        `WITH d AS (
           SELECT s.game, p.initials AS ini, s.date,
                  MAX(CASE WHEN s.max > 0 AND s.game NOT IN ('guffitaire') THEN 100.0 * s.score / s.max ELSE s.score END) AS v,
                  MAX(s.score) AS score, MAX(s.max) AS mx, MIN(s.ms) AS ms
           FROM league_scores s JOIN players p ON p.id = s.id
           WHERE s.date BETWEEN ? AND ?
           GROUP BY s.game, p.initials, s.date
         )
         SELECT game, ini, COUNT(*) AS days, AVG(v) AS v, AVG(score) AS a, MIN(mx) AS mxlo, MAX(mx) AS mxhi, AVG(ms) AS ms
         FROM d GROUP BY game, ini HAVING COUNT(*) >= ?
         ORDER BY game, v DESC, (AVG(ms) IS NULL) ASC, AVG(ms) ASC, days DESC, ini ASC`
      ).bind(a, b, min).all();
      const out = {};
      for (const r of results || []) {
        const list = out[r.game] || (out[r.game] = []);
        if (list.length >= limit) continue;
        const raw = r.game === "guffitaire" || !(r.mxlo > 0), fixed = !raw && r.mxlo === r.mxhi;
        list.push({
          initials: r.ini, days: r.days,
          // what to show: the average score "of" a fixed top score (2.6 of 3), else a share (87%), else the raw average
          avg: Math.round(r.a * 10) / 10, of: fixed ? r.mxhi : null,
          pct: !raw && !fixed ? Math.round(r.v) : null,
          ms: r.ms != null ? Math.round(r.ms) : null,
        });
      }
      return out;
    };
    const [games, champs] = await Promise.all([standings(from, to, 10), standings(prevFrom, prevTo, 3)]);
    return docketJson({ mode, from, to, min, prev: { from: prevFrom, to: prevTo }, games, champs });
  }

  // GET /api/league?date=&mode=today|all → the tables
  if (path === "/api/league" && request.method === "GET") {
    const mode = url.searchParams.get("mode") === "all" ? "all" : "today";
    const date = url.searchParams.get("date") || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return docketJson({ error: "Bad date" }, 400);

    let rows;
    if (mode === "today") {
      ({ results: rows } = await env.DB.prepare(
        `SELECT s.id, s.game, s.score, s.max, s.display, s.ms, s.at, p.initials,
                EXISTS (SELECT 1 FROM league_replays r
                        WHERE r.id = s.id AND r.date = s.date AND r.game = s.game) AS rp
         FROM league_scores s JOIN players p ON p.id = s.id
         WHERE s.date = ? ORDER BY s.score DESC, (s.ms IS NULL) ASC, s.ms ASC, s.rowid ASC`
      ).bind(date).all());
    } else {
      // All-time: the best scores ever per game, whoever set them. One person on a
      // roll can hold every row, and a tie goes to whoever got there first (29 Sept
      // 2026; was one row per player). Ten per game is all the table shows.
      // Since 30 Sept 2026 time breaks a tie before the date does: timed above
      // untimed, fastest first (so 24/24 with no time sits below 24/24 with one).
      ({ results: rows } = await env.DB.prepare(
        `SELECT s.game, s.score, s.max, s.display, s.ms, p.initials, s.date,
                EXISTS (SELECT 1 FROM league_replays r
                        WHERE r.id = s.id AND r.date = s.date AND r.game = s.game) AS rp
         FROM league_scores s JOIN players p ON p.id = s.id
         WHERE s.score > 0 AND s.rowid IN (
           SELECT rowid FROM (
             SELECT rowid, ROW_NUMBER() OVER (
               PARTITION BY game ORDER BY score DESC, (ms IS NULL) ASC, ms ASC, date ASC, rowid ASC
             ) AS rn
             FROM league_scores
           ) WHERE rn <= 10
         )
         ORDER BY s.score DESC, (s.ms IS NULL) ASC, s.ms ASC, s.date ASC, s.rowid ASC`
      ).all());
    }

    const games = {};
    const ranks = {}; // running position per game as we walk the ordered rows
    const meId = url.searchParams.get("id") || "";
    const askMe = mode === "today" && validDocketId(meId);
    const meGames = {};
    for (const r of rows || []) {
      if (!games[r.game]) games[r.game] = [];
      ranks[r.game] = (ranks[r.game] || 0) + 1;
      if (askMe && r.id === meId)
        meGames[r.game] = {
          score: r.score, max: r.max, display: r.display, ms: r.ms, rank: ranks[r.game],
        };
      if (games[r.game].length < 10)
        games[r.game].push({
          initials: r.initials,
          score: r.score,
          max: r.max,
          display: r.display,
          ms: r.ms,
          // a replay to watch (6 Oct 2026): ?watch= on the game, see /api/league/replay
          ...(r.rp ? { replay: 1 } : {}),
          ...(mode === "all" ? { date: r.date } : { at: r.at || null }),
        });
    }
    if (askMe) for (const g in meGames) meGames[g].total = ranks[g] || 0;
    // Cheers on every row shown, as `ch: [{ e, by: [INI] }]` (27 Oct 2026).
    await attachCheers(env, mode, date, games);
    const payload = { mode, date: mode === "today" ? date : null, games };
    // The asker's own day: score, display and rank per game — the share
    // card's raw material. Only for today mode, only when an id is sent.
    if (askMe) payload.me = { games: meGames };
    return docketJson(payload, 200);
  }

  return docketJson({ error: "Not found" }, 404);
}

// ─── Filing Claude-written grids ────────────────────────────────────────────
// Since 23 Oct 2026 nothing here calls the Anthropic API. Today the Claude
// scheduled task "Groupie weekly grids" (Wednesdays, Carl's subscription)
// writes finished grids straight into `days`, so this path is idle. It is
// kept so a task CAN hand grids in for machine-checking instead: it sets
// candidate grids, has each one
// fact-checked by a separate pass (the old VERIFY_PROMPT in generate.js),
// and writes the survivors into the `pending` table:
//   pending(id, date, candidate JSON, status new|filed|rejected|skipped,
//           reason, created_at, filed_at)
// `candidate` has the same shape the old setter call returned, plus
// "verified": true once the fact-check passed:
//   { "groups": [...4...], "wordplay": {...}, "trap": "...", "verified": true }
// Every morning the cron files them, running EXACTLY the same machine checks
// the old generator ran (validateDay in generate.js) against the live
// category list and recent grids. The first candidate for a date that passes
// is published; later ones for that date are marked skipped.

const MAX_FILE_PER_RUN = 12;

async function filePending(env, today) {
  const filed = [];
  const rejected = [];

  const { results } = await env.DB.prepare(
    "SELECT id, date, candidate FROM pending WHERE status = 'new' ORDER BY date, id"
  ).all();
  if (!results || !results.length) return { filed, rejected };

  const usedCategories = await loadUsedCategories(env);
  const recentGroups = await loadRecentGroups(env);
  const { results: dayRows } = await env.DB.prepare("SELECT date FROM days WHERE date >= ?")
    .bind(today)
    .all();
  const existing = new Set((dayRows || []).map((r) => r.date));

  const mark = (id, status, reason = null) =>
    env.DB.prepare(
      "UPDATE pending SET status = ?, reason = ?, filed_at = datetime('now') WHERE id = ?"
    ).bind(status, reason, id).run();

  for (const row of results) {
    if (row.date < today) {
      await mark(row.id, "skipped", "date already passed");
      continue;
    }
    if (existing.has(row.date)) {
      await mark(row.id, "skipped", "date already has a grid");
      continue;
    }
    if (filed.length >= MAX_FILE_PER_RUN) break; // next morning picks up the rest

    let parsed;
    try {
      parsed = JSON.parse(row.candidate);
    } catch {
      rejected.push({ date: row.date, reason: "candidate is not valid JSON" });
      await mark(row.id, "rejected", "candidate is not valid JSON");
      continue;
    }

    let problem = parsed && parsed.verified === true ? null : "not marked as fact-checked (verified: true)";
    if (!problem) problem = validateDay(parsed, usedCategories, recentGroups);
    if (problem) {
      rejected.push({ date: row.date, reason: problem });
      await mark(row.id, "rejected", problem);
      continue;
    }

    // Normalise exactly as the old generator did: order by difficulty, tidy
    // whitespace, uppercase tiles.
    const groups = [...parsed.groups]
      .sort((a, b) => a.difficulty - b.difficulty)
      .map((g) => ({
        name: g.name.trim(),
        difficulty: g.difficulty,
        words: g.words.map((w) => w.trim().toUpperCase()),
      }));
    const payload = { groups, trap: (parsed.trap || "").trim() };
    const categories = groups.map((g) => g.name.toLowerCase());

    try {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO days (date, payload) VALUES (?, ?)").bind(
          row.date,
          JSON.stringify(payload)
        ),
        ...categories.map((c) =>
          env.DB.prepare("INSERT OR IGNORE INTO categories (name, date) VALUES (?, ?)").bind(c, row.date)
        ),
        env.DB.prepare(
          "UPDATE pending SET status = 'filed', reason = NULL, filed_at = datetime('now') WHERE id = ?"
        ).bind(row.id),
      ]);
    } catch (err) {
      rejected.push({ date: row.date, reason: `DB write failed: ${err.message}` });
      await mark(row.id, "rejected", `DB write failed: ${err.message}`);
      continue;
    }
    for (const c of categories) usedCategories.add(c);
    for (const g of groups) {
      const set = new Set(g.words);
      set.fresh = true; // filed this run: checkLabels treats it as recent
      recentGroups.push(set);
    }
    existing.add(row.date);
    filed.push(row.date);
  }

  return { filed, rejected };
}

// Word-sets of every published group, so a new day can't re-serve an old
// group under a reworded name (3+ shared words = a repeat).
async function loadRecentGroups(env) {
  const { results } = await env.DB.prepare(
    "SELECT payload FROM days ORDER BY date DESC LIMIT 120"
  ).all();
  const sets = [];
  for (const row of results || []) {
    try {
      for (const g of JSON.parse(row.payload).groups || []) {
        sets.push(new Set((g.words || []).map((w) => String(w).trim().toUpperCase())));
      }
    } catch { /* ignore malformed rows */ }
  }
  return sets;
}

// Cron entry: housekeeping, then file whatever the weekly top-up left in
// `pending`. Email only when the queue is low or candidates were turned away.
const LOW_WATER = 7;

async function queueDepth(env) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS queued, MAX(date) AS through FROM days WHERE date >= ?"
  )
    .bind(todayISO())
    .first();
  return { queued: row?.queued || 0, through: row?.through || null };
}

async function runScheduled(env) {
  // Prune docket rows older than a fortnight — the bar only ever asks about
  // today, so old rows are pure dead weight.
  await env.DB.prepare("DELETE FROM docket WHERE date < ?")
    .bind(addDays(todayISO(), -14)).run()
    .catch((err) => console.error("Docket prune failed:", err));
  // Visits keep two months, so a Friday can be compared with the ones before.
  await env.DB.prepare("DELETE FROM visits WHERE date < ?")
    .bind(addDays(todayISO(), -60)).run()
    .catch((err) => console.error("Visits prune failed:", err));
  await env.DB.prepare("DELETE FROM guff_events WHERE date < ?")
    .bind(addDays(todayISO(), -60)).run()
    .catch(() => {}); // (the table appears with the first event)

  await snapshotNewsletter(env).catch((err) => console.error("Newsletter count failed:", err));

  const report = await filePending(env, todayISO());
  const after = await queueDepth(env);
  console.log(
    `Filing: filed ${report.filed.length}, rejected ${report.rejected.length}, queue now ${after.queued}`,
    report.rejected
  );

  if (after.queued < LOW_WATER) {
    await sendLowQueueAlert(env, after.queued, after.through, report.rejected).catch((err) =>
      console.error("Low-queue alert failed:", err)
    );
  } else if (report.rejected.length) {
    await sendRejectedNote(env, report.filed.length, after.queued, after.through, report.rejected).catch((err) =>
      console.error("Rejected note failed:", err)
    );
  }
}

async function sendRejectedNote(env, filed, queued, through, rejected) {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return;
  const reasons = rejected.slice(0, 8).map((r) => `${r.date}: ${r.reason}`).join("<br>");
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "Groupie <hello@pubquizdaily.com>",
      to: [env.ALERT_EMAIL],
      subject: `Groupie turned away ${rejected.length} grid${rejected.length === 1 ? "" : "s"} from the weekly top-up`,
      html: `<p>No urgent action: this morning filed ${filed} grid${filed === 1 ? "" : "s"} and the
        queue holds <strong>${queued} day${queued === 1 ? "" : "s"}</strong> (through ${through || "—"}).
        Some candidates failed the machine checks and were skipped; the next weekly top-up fills the gaps.</p>
        <p>Rejected:<br>${reasons}</p>`,
    }),
  });
}

async function sendTopupReceipt(env, wrote, queued, through) {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return;
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "Groupie <hello@pubquizdaily.com>",
      to: [env.ALERT_EMAIL],
      subject: `Groupie topped itself up: wrote ${wrote} day${wrote === 1 ? "" : "s"}, queue at ${queued}`,
      html: `<p>The grid queue had run low, so the top-up worked harder and wrote
        <strong>${wrote} day${wrote === 1 ? "" : "s"}</strong>. The queue now holds
        <strong>${queued} day${queued === 1 ? "" : "s"}</strong> (through ${through || "—"}).</p>
        <p>No action needed — this is a receipt, not an alarm. You'll only hear
        an alarm when a run tries hard and still can't refill the queue.</p>`,
    }),
  });
}

async function sendLowQueueAlert(env, queued, through, rejected) {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return;
  const reasons = (rejected || [])
    .slice(0, 5)
    .map((r) => `${r.date}: ${r.reason}`)
    .join("<br>") || "none reported";
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "Groupie <hello@pubquizdaily.com>",
      to: [env.ALERT_EMAIL],
      subject: `Groupie queue is low: ${queued} day${queued === 1 ? "" : "s"} left`,
      html: `<p>The grid queue is down to <strong>${queued} day${
        queued === 1 ? "" : "s"
      }</strong> (through ${through || "—"}).</p>
        <p>Grids are written by the Claude scheduled task "Groupie weekly grids" (Wednesdays),
        so it has probably not run: check it ran, or run it by hand.</p>
        <p>Rejected candidates this morning:<br>${reasons}</p>`,
    }),
  });
}

async function loadUsedCategories(env) {
  // Ordered by date so the generator can see which categories (and which
  // level-4 wordplay mechanisms) are most recent, and rotate away from them.
  const { results } = await env.DB.prepare(
    "SELECT name FROM categories ORDER BY date"
  ).all();
  return new Set((results || []).map((r) => r.name));
}

// ─── Helpers ────────────────────────────────────────────────────────────────

// The puzzle day rolls over at midnight in the UK, wherever the player is.
function todayISO() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function gridNumber(env, date) {
  const ms = Date.parse(date + "T00:00:00Z") - Date.parse(env.EPOCH_DATE + "T00:00:00Z");
  return Math.round(ms / 86400000) + 1;
}

function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function json(obj, status = 200, cacheSeconds = 0) {
  const headers = { "Content-Type": "application/json" };
  if (cacheSeconds > 0) headers["Cache-Control"] = `public, max-age=${cacheSeconds}`;
  else headers["Cache-Control"] = "no-store";
  return new Response(JSON.stringify(obj), { status, headers });
}
