// GET /api/game?id=<digits>[&type=live|daily]
//
// The only server-side code: looks up one finished chess.com game for a pasted link.
// Browsers can't call chess.com's game endpoint directly (no CORS), so we relay it.
//
// Hardening:
//  * strict input validation: the upstream URL is built from a fixed template, only a
//    numeric id and a whitelisted type are accepted, so this can't be used to fetch
//    anything other than a chess.com game (no SSRF / open proxy)
//  * rate limiting per client IP (and a global cap per instance), shared across instances
//    through Upstash Redis when UPSTASH_REDIS_REST_URL/TOKEN are set
//  * same-origin only: cross-site browser requests are refused, no CORS headers sent
//  * finished games never change, so results are cached at Vercel's CDN for a year;
//    repeat lookups never reach this function or chess.com
//  * upstream timeout and response-size cap; only the fields the app needs are returned
//    (players' profile data from chess.com is dropped)

const ID_RE = /^\d{5,15}$/;
const TYPES = ["live", "daily"];
const UPSTREAM_TIMEOUT_MS = 8000;
const MAX_UPSTREAM_BYTES = 2_000_000;

const PER_IP_LIMIT = Number(process.env.RATE_LIMIT_PER_MINUTE || 20);
const GLOBAL_LIMIT = Number(process.env.GLOBAL_LIMIT_PER_MINUTE || 300);
const WINDOW_MS = 60_000;

// ------------------------------------------------------------------ rate limiting

const hits = new Map(); // ip -> [timestamps], per warm instance
let globalHits = [];

function memoryLimit(ip, now) {
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  globalHits = globalHits.filter((t) => now - t < WINDOW_MS);
  if (recent.length >= PER_IP_LIMIT || globalHits.length >= GLOBAL_LIMIT) {
    hits.set(ip, recent);
    const oldest = Math.min(recent[0] ?? now, globalHits[0] ?? now);
    return { ok: false, retryAfter: Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000)) };
  }
  recent.push(now);
  globalHits.push(now);
  hits.set(ip, recent);
  if (hits.size > 10_000) hits.clear(); // bound memory under abuse
  return { ok: true };
}

async function redisLimit(ip, now) {
  const url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const win = Math.floor(now / WINDOW_MS);
  const ipKey = `cl:rl:${ip}:${win}`, globalKey = `cl:rl:global:${win}`;
  try {
    const r = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([["INCR", ipKey], ["EXPIRE", ipKey, 120], ["INCR", globalKey], ["EXPIRE", globalKey, 120]]),
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) throw new Error(`upstash ${r.status}`);
    const [ipCount, , globalCount] = (await r.json()).map((x) => x.result);
    const retryAfter = Math.ceil(((win + 1) * WINDOW_MS - now) / 1000);
    if (ipCount > PER_IP_LIMIT || globalCount > GLOBAL_LIMIT * 4) return { ok: false, retryAfter };
    return { ok: true };
  } catch (e) {
    console.warn("rate limiter unavailable, falling back to memory:", e.message);
    return null; // fall back to the in-memory limiter rather than failing open
  }
}

function clientIp(req) {
  // On Vercel, x-forwarded-for is set by the platform (client-supplied values are overwritten)
  const xff = req.headers["x-vercel-forwarded-for"] || req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || "";
  return String(xff).split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
}

// ------------------------------------------------------------------ helpers

function send(res, status, body, headers = {}) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

function crossSite(req) {
  // Browsers send Sec-Fetch-Site on every request; refuse other websites using us as a relay.
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return true;
  const origin = req.headers.origin;
  if (origin) {
    try { return new URL(origin).host !== req.headers.host; } catch { return true; }
  }
  return false;
}

async function fetchUpstream(type, id) {
  const r = await fetch(`https://www.chess.com/callback/${type}/game/${id}`, {
    headers: { "User-Agent": "Mozilla/5.0 ChessLens/1.0 (game review tool)", Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw Object.assign(new Error(`chess.com returned ${r.status}`), { upstream: r.status });
  const len = Number(r.headers.get("content-length") || 0);
  if (len > MAX_UPSTREAM_BYTES) throw new Error("response too large");
  const text = await r.text();
  if (text.length > MAX_UPSTREAM_BYTES) throw new Error("response too large");
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  const g = data?.game;
  if (!g || typeof g.moveList !== "string") return null;
  // pass through only what the app uses
  return {
    moveList: g.moveList,
    pgnHeaders: g.pgnHeaders || {},
    moveTimestamps: typeof g.moveTimestamps === "string" ? g.moveTimestamps : null,
    type: g.type,
    typeName: g.typeName,
    isFinished: g.isFinished,
    endTime: g.endTime,
    initialSetup: g.initialSetup || "",
  };
}

// ------------------------------------------------------------------ handler

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return send(res, 405, { error: "method not allowed" }, { Allow: "GET, HEAD" });
  }
  if (crossSite(req)) return send(res, 403, { error: "cross-site requests are not allowed" });

  const q = new URL(req.url, "http://localhost").searchParams;
  const id = q.get("id") || "";
  const type = q.get("type");
  if (!ID_RE.test(id)) return send(res, 400, { error: "id must be a chess.com game number" });
  if (type !== null && !TYPES.includes(type)) return send(res, 400, { error: "type must be live or daily" });

  const now = Date.now();
  const ip = clientIp(req);
  const limit = (await redisLimit(ip, now)) || memoryLimit(ip, now);
  if (!limit.ok) {
    return send(res, 429, { error: "Too many lookups, wait a minute and try again" }, { "Retry-After": String(limit.retryAfter) });
  }

  try {
    for (const t of type ? [type] : TYPES) {
      const game = await fetchUpstream(t, id);
      if (!game) continue;
      const finished = game.isFinished !== false;
      return send(res, 200, { kind: t, id, game }, {
        // finished games are immutable: cache at the CDN for a year
        "Cache-Control": finished ? "public, max-age=3600, s-maxage=31536000, immutable" : "no-store",
      });
    }
    return send(res, 404, { error: `Couldn't find game ${id} on chess.com` }, { "Cache-Control": "public, s-maxage=300" });
  } catch (e) {
    console.error("upstream error", e.message);
    const status = e.upstream === 429 ? 503 : 502;
    return send(res, status, { error: "chess.com didn't respond, try again shortly" });
  }
}
