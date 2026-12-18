// src/subscribe.js
// Newsletter signup, same Resend model as Whenly, Pub Quiz Daily and
// What Word: one account-level Audience, the Friday games newsletter is a
// Segment.
//
// Config:
//   RESEND_API_KEY     (secret)
//   RESEND_SEGMENT_ID  (var in wrangler.toml, the shared Friday segment)
//
// 18 Dec 2026: bots had been filling in the form since 17 Dec (135 junk
// addresses in two days, 12% bounces, almost no clicks), each one getting a
// welcome email and joining the Friday segment. So signup is now
// confirm-first (double opt-in):
//
//   POST /api/subscribe   checks for bots, then emails a confirm link.
//                         Nobody joins Resend or the segment at this point.
//   GET  /api/confirm?t=  shows a "Yes, sign me up" button (a page, not an
//                         instant confirm, because mail scanners open links).
//   POST /api/confirm     creates the contact and adds it to the segment.
//
// Bot checks on POST /api/subscribe, all of which fail silently (the bot is
// told "success" so it learns nothing):
//   - honeypot field `website` must be empty (hidden from people)
//   - form must have been on screen for at least 1.5 seconds (`t`)
//   - the request must come from one of our own pages (Origin header)
//   - at most 3 signups per IP per day, one confirm email per address per day
//   - at most DAILY_CONFIRM_CAP confirm emails a day in total, so a flood can
//     never use up the shared Resend daily quota (100 a day on the free plan)
//
// No welcome email any more: the confirm page says "you're in", which saves
// one email per signup.

const DAILY_CONFIRM_CAP = 30;
const PER_IP_DAILY = 3;
const MIN_FORM_MS = 1500;
const TOKEN_TTL_DAYS = 7;
const ALLOWED_HOSTS = [
  "groupie.carlosfandango.net", "groupie.fun", "www.groupie.fun",
  "whenly.carlosfandango.net", "football.carlosfandango.net", "whenly.co.uk", "www.whenly.co.uk",
  "pubquizdaily.com", "www.pubquizdaily.com",
  "whatword.carlosfandango.net",
];

// 18 Dec 2026: every game's signup form now posts here (cross-origin), so
// they all share the bot checks and the daily cap. `site` brands the email.
const SITES = {
  groupie: { name: "Groupie", url: "https://groupie.carlosfandango.net/" },
  whenly: { name: "Whenly", url: "https://whenly.carlosfandango.net/" },
  pubquizdaily: { name: "Pub Quiz Daily", url: "https://pubquizdaily.com/" },
  whatword: { name: "What Word", url: "https://whatword.carlosfandango.net/" },
};
const siteFor = (key) => SITES[key] || SITES.groupie;
const siteKey = (key) => (SITES[key] ? key : "groupie");

const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export async function handleSubscribe(request, env) {
  const cors = corsHeaders(request);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const json = (obj, status = 200) => jsonResponse(obj, status, cors);
  if (request.method !== "POST") return json({ error: "POST only" }, 405);

  if (!env.RESEND_API_KEY || !env.RESEND_SEGMENT_ID) {
    console.error("Missing RESEND_API_KEY or RESEND_SEGMENT_ID");
    return json({ error: "Server configuration error" }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request" }, 400);
  }
  const cleanEmail = String(body.email || "").toLowerCase().trim();
  if (!EMAIL_RE.test(cleanEmail)) return json({ error: "Invalid email address" }, 400);

  // A pretend success for anything that looks like a bot.
  const quietly = (why) => {
    console.log(`subscribe: dropped (${why})`);
    return json({ success: true, confirm: true });
  };

  if (body.website) return quietly("honeypot");
  const shownFor = Number(body.t);
  if (!Number.isFinite(shownFor) || shownFor < MIN_FORM_MS) return quietly("too fast");
  if (!fromOurPage(request)) return quietly("origin");

  await ensureTable(env);
  const ipHash = await sha256(request.headers.get("CF-Connecting-IP") || "unknown");
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

  const counts = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM signup_pending WHERE created_at > ?1) AS total,
       (SELECT COUNT(*) FROM signup_pending WHERE created_at > ?1 AND ip_hash = ?2) AS by_ip,
       (SELECT COUNT(*) FROM signup_pending WHERE created_at > ?1 AND email = ?3) AS by_email`
  )
    .bind(since, ipHash, cleanEmail)
    .first();

  if (counts.by_email > 0) return quietly("already sent today");
  if (counts.by_ip >= PER_IP_DAILY) return quietly("ip limit");
  if (counts.total >= DAILY_CONFIRM_CAP) {
    console.error("subscribe: daily confirm cap reached");
    return json({ error: "Signups are full for today. Please try again tomorrow." }, 429);
  }

  // Already on the list? Make sure they're in the Friday segment (no email).
  if (await isSubscribed(env, cleanEmail)) {
    await fetch(
      `https://api.resend.com/contacts/${encodeURIComponent(cleanEmail)}/segments/${env.RESEND_SEGMENT_ID}`,
      { method: "POST", headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` } }
    ).catch(() => {});
    return json({ success: true, already: true });
  }

  const token = randomToken();
  await env.DB.prepare(
    "INSERT INTO signup_pending (token, email, ip_hash, created_at) VALUES (?, ?, ?, ?)"
  )
    .bind(token, cleanEmail, ipHash, new Date().toISOString())
    .run();

  const origin = new URL(request.url).origin;
  const site = siteKey(body.site);
  try {
    await sendConfirm(env.RESEND_API_KEY, cleanEmail, `${origin}/api/confirm?t=${token}&s=${site}`, siteFor(site));
  } catch (err) {
    console.error("Confirm email failed:", err);
    await env.DB.prepare("DELETE FROM signup_pending WHERE token = ?").bind(token).run();
    return json({ error: "Could not send the confirmation email. Try again later?" }, 502);
  }
  return json({ success: true, confirm: true });
}

export async function handleConfirm(request, env, url) {
  await ensureTable(env);

  if (request.method === "GET") {
    const token = url.searchParams.get("t") || "";
    const site = siteKey(url.searchParams.get("s"));
    const row = await findToken(env, token);
    if (!row) return page(siteFor(site), "That link has expired", `<p>Sign up again on the game page and we'll send a fresh one.</p>`);
    return page(
      siteFor(site),
      "One tap to finish",
      `<p>Confirm that <strong>${escapeHtml(row.email)}</strong> should get the Friday games email.</p>
       <form method="POST" action="/api/confirm">
         <input type="hidden" name="t" value="${escapeHtml(token)}" />
         <input type="hidden" name="s" value="${site}" />
         <button type="submit">Yes, sign me up</button>
       </form>`
    );
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await request.formData().catch(() => null);
  const token = form ? String(form.get("t") || "") : "";
  const site = siteFor(siteKey(form ? String(form.get("s") || "") : ""));
  const row = await findToken(env, token);
  if (!row) return page(site, "That link has expired", `<p>Sign up again on the game page and we'll send a fresh one.</p>`);

  try {
    await addContact(env, row.email);
  } catch (err) {
    console.error("Confirm failed:", err);
    return page(site, "Something went wrong", `<p>Please try the link again in a minute.</p>`);
  }

  await env.DB.prepare("DELETE FROM signup_pending WHERE email = ?").bind(row.email).run();

  return page(
    site,
    "You're on the list.",
    `<p>One free games email every Friday: the best of Groupie, Whenly, What Word and the pub quiz.</p>
     <p><a class="btn" href="${site.url}">Play today's ${escapeHtml(site.name)} &rarr;</a></p>`
  );
}

async function addContact(env, email) {
  const auth = { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" };
  const createRes = await fetch("https://api.resend.com/contacts", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ email, unsubscribed: false }),
  });
  if (!createRes.ok) {
    // Already exists (perhaps previously unsubscribed): switch them back on.
    const upd = await fetch(`https://api.resend.com/contacts/${encodeURIComponent(email)}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ unsubscribed: false }),
    });
    if (!upd.ok) throw new Error(`contact create/update failed: ${await upd.text()}`);
  }
  const segRes = await fetch(
    `https://api.resend.com/contacts/${encodeURIComponent(email)}/segments/${env.RESEND_SEGMENT_ID}`,
    { method: "POST", headers: auth }
  );
  if (!segRes.ok) console.error("Add-to-segment failed:", await segRes.text());
}

// ─── Helpers ────────────────────────────────────────────────────────────────

// Netlify branch deploys (staging--pubquizdaily.netlify.app etc.) too, so
// the Whenly and Pub Quiz Daily staging sites can be tested.
function allowedHost(host) {
  return ALLOWED_HOSTS.includes(host) || /^[a-z0-9-]+--(whenly|pubquizdaily)[a-z0-9-]*\.netlify\.app$/.test(host);
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  let ok = false;
  try {
    ok = !!origin && allowedHost(new URL(origin).hostname);
  } catch {}
  return ok
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
      }
    : { Vary: "Origin" };
}

function fromOurPage(request) {
  const src = request.headers.get("Origin") || request.headers.get("Referer");
  if (!src) return false;
  try {
    const host = new URL(src).hostname;
    return allowedHost(host) || host === new URL(request.url).hostname;
  } catch {
    return false;
  }
}

async function ensureTable(env) {
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS signup_pending (token TEXT PRIMARY KEY, email TEXT NOT NULL, ip_hash TEXT NOT NULL, created_at TEXT NOT NULL)"
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS signup_pending_created ON signup_pending (created_at)"),
    env.DB.prepare(
      "DELETE FROM signup_pending WHERE created_at < ?"
    ).bind(new Date(Date.now() - TOKEN_TTL_DAYS * 24 * 3600 * 1000).toISOString()),
  ]);
}

async function findToken(env, token) {
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  return env.DB.prepare("SELECT email FROM signup_pending WHERE token = ?").bind(token).first();
}

async function isSubscribed(env, email) {
  try {
    const res = await fetch(`https://api.resend.com/contacts/${encodeURIComponent(email)}`, {
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` },
    });
    if (!res.ok) return false;
    const c = await res.json();
    return c && c.unsubscribed === false;
  } catch {
    return false;
  }
}

function randomToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function sha256(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

async function sendConfirm(apiKey, email, link, site) {
  const name = escapeHtml(site.name);
  const html = `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"></head>
<body style="background:#f5f3ef;font-family:Georgia,serif;margin:0;padding:40px 24px;color:#1f2937;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e0ddd8;border-radius:12px;padding:28px 26px;">
    <div style="font-size:22px;font-weight:bold;margin-bottom:18px;">${name}</div>
    <p style="font-size:15px;line-height:1.65;margin:0 0 14px;color:#4a4a4a;">
      Someone, hopefully you, asked for the free Friday games email at this address.
      Tap below to confirm.
    </p>
    <div style="text-align:center;margin:24px 0;">
      <a href="${link}"
         style="display:inline-block;background:#1f2937;color:#ffffff;text-decoration:none;font-family:system-ui,sans-serif;font-size:14px;font-weight:bold;padding:12px 26px;border-radius:8px;">
        Confirm my signup
      </a>
    </div>
    <p style="font-size:13px;line-height:1.6;margin:0;color:#6b6b6b;">
      If this wasn't you, ignore this email. You won't hear from us again.
    </p>
  </div>
</body>
</html>`;
  const text = `${site.name}\n\nSomeone, hopefully you, asked for the free Friday games email at this address.\n\nConfirm here: ${link}\n\nIf this wasn't you, ignore this email. You won't hear from us again.`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: `${site.name} <hello@pubquizdaily.com>`,
      to: [email],
      subject: `Confirm your ${site.name} signup`,
      html,
      text,
    }),
  });
  if (!res.ok) throw new Error(`Resend confirm send failed: ${await res.text()}`);
}

function page(site, title, inner) {
  const html = `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${escapeHtml(title)} · ${escapeHtml(site.name)}</title>
<style>
  body { background:#f5f3ef; color:#1f2937; font-family:Georgia,serif; margin:0; padding:48px 20px; }
  .card { max-width:460px; margin:0 auto; background:#fff; border:1px solid #e0ddd8; border-radius:12px; padding:28px 24px; text-align:center; }
  .logo { font-size:22px; font-weight:bold; margin-bottom:18px; }
  h1 { font-size:20px; margin:0 0 12px; }
  p { color:#4a4a4a; line-height:1.65; font-size:16px; }
  button, .btn { display:inline-block; background:#1f2937; color:#fff; border:0; border-radius:8px; font:bold 15px system-ui,sans-serif;
    padding:13px 26px; cursor:pointer; text-decoration:none; }
</style>
</head>
<body>
  <div class="card">
    <div class="logo">${escapeHtml(site.name)}</div>
    <h1>${escapeHtml(title)}</h1>
    ${inner}
  </div>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
  });
}

function jsonResponse(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}
