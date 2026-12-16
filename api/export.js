/* Vercel Serverless Function: GET /api/export
 * Extracts stored visitor metrics or submitted email leads from Upstash Redis / Vercel KV
 * in CSV (Excel-ready UTF-8 with BOM + formula-injection guard) or JSON format.
 *
 * Auth:
 *   Set EXPORT_TOKEN in Vercel Environment Variables, then call:
 *     GET /api/export?type=events&format=csv   (Header: Authorization: Bearer <EXPORT_TOKEN>)
 *     GET /api/export?type=leads&format=csv    (or query param &token=<EXPORT_TOKEN>)
 *   Optional query params:
 *     type=events | leads | summary   (default: events)
 *     format=csv | json               (default: csv; summary always returns json)
 *     limit=1..10000                  (default: 5000)
 *     since=YYYY-MM-DD                (ISO date prefix filter)
 */

const crypto = require("crypto");

const EVENT_COLUMNS = [
  "ts",
  "event",
  "visitorId",
  "sessionId",
  "path",
  "target",
  "value",
  "referrerHost",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "device",
  "viewport",
  "lang",
  "tz",
  "country",
  "region",
  "city",
  "dwellSec",
  "scrollPct",
];

const LEAD_COLUMNS = [
  "receivedAt",
  "email",
  "interest",
  "interestLabel",
  "name",
  "note",
  "country",
  "referer",
];

function getRedisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null;
}

function timingSafeMatch(actual, expected) {
  if (!actual || !expected) return false;
  const a = Buffer.from(String(actual));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractToken(req) {
  const auth = String((req.headers && req.headers.authorization) || "");
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const q = req.query || {};
  return typeof q.token === "string" ? q.token.trim() : "";
}

function csvCell(value) {
  let s = value == null ? "" : String(value);
  // Neutralize spreadsheet formula injection when opened in Excel / Sheets.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function toCsv(rows, columns) {
  const lines = [columns.join(",")];
  for (const row of rows) {
    lines.push(columns.map((c) => csvCell(row[c])).join(","));
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

async function readList(cfg, key, limit) {
  const resp = await fetch(`${cfg.url}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([["LRANGE", key, "0", String(limit - 1)]]),
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Redis ${resp.status}: ${body.slice(0, 180)}`);
  }
  const data = await resp.json();
  const rawList = Array.isArray(data) && data[0] && Array.isArray(data[0].result)
    ? data[0].result
    : [];
  const parsed = [];
  for (const item of rawList) {
    try {
      const obj = typeof item === "string" ? JSON.parse(item) : item;
      if (obj && typeof obj === "object") parsed.push(obj);
    } catch {}
  }
  return parsed;
}

function buildSummary(events, leads) {
  const uniqueVisitors = new Set();
  const uniqueSessions = new Set();
  const byEvent = {};
  const byCountry = {};
  const byDevice = {};
  const byReferrer = {};
  const byDay = {};

  for (const e of events) {
    if (e.visitorId) uniqueVisitors.add(e.visitorId);
    if (e.sessionId) uniqueSessions.add(e.sessionId);
    if (e.event) byEvent[e.event] = (byEvent[e.event] || 0) + 1;
    if (e.event === "pageview") {
      const c = e.country || "unknown";
      byCountry[c] = (byCountry[c] || 0) + 1;
      const d = e.device || "unknown";
      byDevice[d] = (byDevice[d] || 0) + 1;
      const r = e.referrerHost || "direct";
      byReferrer[r] = (byReferrer[r] || 0) + 1;
      const day = String(e.ts || "").slice(0, 10) || "unknown";
      byDay[day] = (byDay[day] || 0) + 1;
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    totals: {
      events: events.length,
      uniqueDailyVisitors: uniqueVisitors.size,
      sessions: uniqueSessions.size,
      leads: leads.length,
    },
    funnel: {
      pageviews: byEvent.pageview || 0,
      filmOpens: byEvent.film_open || 0,
      filmCompletes: byEvent.film_complete || 0,
      formStarts: byEvent.form_start || 0,
      formSubmits: byEvent.form_submit_ok || 0,
    },
    byEvent,
    byCountry,
    byDevice,
    byReferrer,
    byDay,
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const expectedToken = process.env.EXPORT_TOKEN;
  if (!expectedToken) {
    return res.status(503).json({
      ok: false,
      error: "EXPORT_TOKEN is not configured in Vercel Environment Variables.",
    });
  }

  if (!timingSafeMatch(extractToken(req), expectedToken)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const cfg = getRedisConfig();
  if (!cfg) {
    return res.status(503).json({
      ok: false,
      error:
        "Storage is not configured. Connect Upstash Redis / Vercel KV (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN).",
    });
  }

  const q = req.query || {};
  const type = ["events", "leads", "summary"].includes(q.type)
    ? q.type
    : "events";
  const format = q.format === "json" || type === "summary" ? "json" : "csv";
  const limit = Math.max(1, Math.min(10000, parseInt(q.limit, 10) || 5000));
  const since = typeof q.since === "string" ? q.since.trim().slice(0, 32) : "";

  try {
    if (type === "summary") {
      const [events, leads] = await Promise.all([
        readList(cfg, "tamagent:events", limit),
        readList(cfg, "tamagent:leads", limit),
      ]);
      const filteredEvents = since
        ? events.filter((e) => String(e.ts || "") >= since)
        : events;
      const filteredLeads = since
        ? leads.filter((l) => String(l.receivedAt || "") >= since)
        : leads;
      return res.status(200).json(buildSummary(filteredEvents, filteredLeads));
    }

    const key = type === "leads" ? "tamagent:leads" : "tamagent:events";
    const rows = await readList(cfg, key, limit);
    const normalized =
      type === "leads"
        ? rows.map((r) => ({
            receivedAt: r.receivedAt || "",
            email: r.email || "",
            interest: r.interest || "",
            interestLabel: r.interestLabel || "",
            name: r.name || "",
            note: r.note || "",
            country: (r.source && r.source.country) || r.country || "",
            referer: (r.source && r.source.referer) || r.referer || "",
          }))
        : rows;

    const filtered = since
      ? normalized.filter(
          (r) => String(r.ts || r.receivedAt || "") >= since,
        )
      : normalized;

    const stamp = new Date().toISOString().slice(0, 10);
    if (format === "json") {
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="tamagent-${type}-${stamp}.json"`,
      );
      return res.status(200).json({ count: filtered.length, rows: filtered });
    }

    const columns = type === "leads" ? LEAD_COLUMNS : EVENT_COLUMNS;
    const csv = toCsv(filtered, columns);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="tamagent-${type}-${stamp}.csv"`,
    );
    return res.status(200).send(csv);
  } catch (err) {
    console.error("tamagent_export_error:", err && err.message ? err.message : err);
    return res.status(502).json({ ok: false, error: "Failed to read metrics storage." });
  }
};
