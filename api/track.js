/* Vercel Serverless Function: POST /api/track
 * First-party, cookie-free visitor & funnel telemetry for Tamagent.
 * Forwards / stores events in any configured extractable sink:
 *   - Upstash Redis / Vercel KV (enables GET /api/export CSV/JSON downloads):
 *       UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
 *       (or Vercel KV aliases: KV_REST_API_URL + KV_REST_API_TOKEN)
 *   - Webhook (Google Sheets Apps Script / n8n / Make / custom):
 *       METRICS_WEBHOOK_URL (+ optional METRICS_WEBHOOK_SECRET)
 *   - PostHog (funnels + CSV/API export):
 *       POSTHOG_API_KEY (+ optional POSTHOG_HOST, default https://eu.i.posthog.com)
 * Always logs structured JSON to Vercel Function logs as a zero-config baseline.
 */

const crypto = require("crypto");

const ALLOWED_EVENTS = new Set([
  "pageview",
  "section_view",
  "cta_click",
  "film_open",
  "film_progress",
  "film_complete",
  "film_close",
  "form_start",
  "form_submit_ok",
  "form_submit_err",
  "page_exit",
]);

const MAX_BODY_BYTES = 4096;
const MAX_STORED_EVENTS = 50000;

function clean(value, maxLen) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function num(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function getRedisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null;
}

function anonymousVisitorId(req) {
  const fwd = clean(req.headers && req.headers["x-forwarded-for"], 120);
  const ip = fwd.split(",")[0].trim() || "unknown";
  const ua = clean(req.headers && req.headers["user-agent"], 200);
  const day = new Date().toISOString().slice(0, 10);
  const salt = process.env.METRICS_SALT || process.env.EXPORT_TOKEN || "tamagent-v1";
  return crypto
    .createHash("sha256")
    .update(`${day}|${salt}|${ip}|${ua}`)
    .digest("hex")
    .slice(0, 12);
}

function detectDevice(ua, width) {
  if (Number.isFinite(width) && width > 0) {
    if (width <= 760) return "mobile";
    if (width <= 1120) return "tablet";
    return "desktop";
  }
  if (/mobile|iphone|android.*mobile/i.test(ua)) return "mobile";
  if (/ipad|tablet|android/i.test(ua)) return "tablet";
  return "desktop";
}

function parseReferrerHost(ref) {
  if (!ref) return "";
  try {
    return new URL(ref).hostname.slice(0, 120);
  } catch {
    return "";
  }
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === "string") {
    if (Buffer.byteLength(req.body, "utf8") > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Payload too large"), { statusCode: 413 });
    }
    return JSON.parse(req.body || "{}");
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Payload too large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

async function saveToRedis(record) {
  const cfg = getRedisConfig();
  const payload = JSON.stringify(record);
  const resp = await fetch(`${cfg.url}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([
      ["LPUSH", "tamagent:events", payload],
      ["LTRIM", "tamagent:events", "0", String(MAX_STORED_EVENTS - 1)],
    ]),
    signal: AbortSignal.timeout(4000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Redis ${resp.status}: ${body.slice(0, 180)}`);
  }
  return "redis";
}

async function sendWebhook(record) {
  const url = process.env.METRICS_WEBHOOK_URL;
  const headers = { "Content-Type": "application/json" };
  if (process.env.METRICS_WEBHOOK_SECRET) {
    headers["X-Tamagent-Secret"] = process.env.METRICS_WEBHOOK_SECRET;
  }
  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(record),
    signal: AbortSignal.timeout(4000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Metrics webhook ${resp.status}: ${body.slice(0, 180)}`);
  }
  return "webhook";
}

async function sendPostHog(record) {
  const apiKey = process.env.POSTHOG_API_KEY;
  const host = (process.env.POSTHOG_HOST || "https://eu.i.posthog.com").replace(
    /\/+$/,
    "",
  );
  const resp = await fetch(`${host}/capture/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      event: `tamagent_${record.event}`,
      distinct_id: record.visitorId,
      timestamp: record.ts,
      properties: {
        session_id: record.sessionId,
        path: record.path,
        target: record.target,
        value: record.value,
        referrer_host: record.referrerHost,
        utm_source: record.utmSource,
        utm_medium: record.utmMedium,
        utm_campaign: record.utmCampaign,
        device: record.device,
        viewport: record.viewport,
        lang: record.lang,
        tz: record.tz,
        country: record.country,
        region: record.region,
        city: record.city,
        dwell_sec: record.dwellSec,
        scroll_pct: record.scrollPct,
      },
    }),
    signal: AbortSignal.timeout(4000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`PostHog ${resp.status}: ${body.slice(0, 180)}`);
  }
  return "posthog";
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(204).end();
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return res.status(err && err.statusCode === 413 ? 413 : 400).json({ ok: false });
  }

  const event = clean(body && body.event, 32);
  if (!ALLOWED_EVENTS.has(event)) {
    return res.status(400).json({ ok: false, error: "Unknown event" });
  }

  const ua = clean(req.headers && req.headers["user-agent"], 200);
  const vw = num(body.vw, 0, 10000);
  const vh = num(body.vh, 0, 10000);
  const referrer = clean(body.ref, 300);

  const record = {
    kind: "tamagent_metric",
    ts: new Date().toISOString(),
    event,
    visitorId: anonymousVisitorId(req),
    sessionId: clean(body.sid, 32),
    path: clean(body.path, 120) || "/",
    target: clean(body.target, 64),
    value: clean(body.value, 64),
    referrerHost: parseReferrerHost(referrer),
    utmSource: clean(body.utm_source, 64),
    utmMedium: clean(body.utm_medium, 64),
    utmCampaign: clean(body.utm_campaign, 64),
    device: detectDevice(ua, vw),
    viewport: vw && vh ? `${vw}x${vh}` : "",
    lang: clean(body.lang, 24),
    tz: clean(body.tz, 64),
    country: clean(req.headers && req.headers["x-vercel-ip-country"], 8),
    region: clean(req.headers && req.headers["x-vercel-ip-country-region"], 16),
    city: clean(
      decodeURIComponent(
        String((req.headers && req.headers["x-vercel-ip-city"]) || "").replace(
          /\+/g,
          " ",
        ),
      ),
      64,
    ),
    dwellSec: num(body.dwell, 0, 86400),
    scrollPct: num(body.scroll, 0, 100),
  };

  console.log(JSON.stringify(record));

  const tasks = [];
  if (getRedisConfig()) tasks.push(saveToRedis(record));
  if (process.env.METRICS_WEBHOOK_URL) tasks.push(sendWebhook(record));
  if (process.env.POSTHOG_API_KEY) tasks.push(sendPostHog(record));

  if (tasks.length) {
    const settled = await Promise.allSettled(tasks);
    for (const r of settled) {
      if (r.status === "rejected") {
        console.error(
          "tamagent_metric_sink_error:",
          r.reason && r.reason.message ? r.reason.message : r.reason,
        );
      }
    }
  }

  return res.status(204).end();
};
