# Tamagent Landing — Lead Collection & Visitor Metrics Setup

This site runs on Vercel with three zero-dependency serverless functions:

- `POST /api/interest` — validates and stores/forwards contact form submissions (emails, interest track, name, comment).
- `POST /api/track` — first-party, cookie-free visitor & funnel metrics (`pageview`, `section_view`, `cta_click`, `film_open`, `film_progress`, `film_complete`, `film_close`, `form_start`, `form_submit_ok`, `form_submit_err`, `page_exit` with dwell time and scroll depth, plus UTM params, referrer host, device class, and Vercel geo headers).
- `GET /api/export` — token-protected CSV / JSON export for both visitor events and collected emails (plus a JSON funnel summary).

Every event and lead is logged as structured JSON in Vercel Function logs out of the box. To **store and extract** data permanently, enable one or more sinks in **Vercel → Project Settings → Environment Variables** and redeploy.

---

## Option 1 (Recommended): Upstash Redis + Direct CSV / JSON Export

Zero third-party cookies, ad-blocker resistant, free tier (10k commands/day), 1-click setup inside Vercel:

1. In Vercel Dashboard → **Storage** → **Create Database** → **Upstash Redis** (free tier) → link to this project.
   Vercel automatically sets `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` / `KV_REST_API_TOKEN`).
2. Add one secret environment variable in Vercel:
   - `EXPORT_TOKEN` — any long random string (e.g. `openssl rand -hex 24`).
   - *(Optional)* `METRICS_SALT` — random string used to salt anonymous daily visitor hashes (defaults to `EXPORT_TOKEN`).
3. Extract data anytime via `curl`, Python, or browser:

```sh
# Download all visitor events as Excel-ready CSV
curl -H "Authorization: Bearer YOUR_EXPORT_TOKEN" \
  "https://tamagent.vercel.app/api/export?type=events&format=csv" \
  -o tamagent-events.csv

# Download all collected email leads as CSV
curl -H "Authorization: Bearer YOUR_EXPORT_TOKEN" \
  "https://tamagent.vercel.app/api/export?type=leads&format=csv" \
  -o tamagent-leads.csv

# Pull a live funnel summary (unique daily visitors, film plays, completions, form conversions, geo, devices)
curl -H "Authorization: Bearer YOUR_EXPORT_TOKEN" \
  "https://tamagent.vercel.app/api/export?type=summary"
```

Query parameters supported by `/api/export`:
- `type`: `events` | `leads` | `summary` (default: `events`)
- `format`: `csv` | `json` (default: `csv`)
- `limit`: `1..10000` (default: `5000`)
- `since`: ISO date prefix, e.g. `2026-12-16`

---

## Option 2: Instant Lead Alerts (Telegram Bot / Resend Email)

Combine freely with Option 1 so the team gets pinged the moment someone leaves an email:

| Sink | Vercel Environment Variables |
|---|---|
| **Telegram Bot** | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` |
| **Resend Email** | `RESEND_API_KEY`, `INTEREST_TO_EMAIL` *(optional: `INTEREST_FROM_EMAIL`)* |
| **Custom Webhook** | `INTEREST_WEBHOOK_URL` *(optional: `INTEREST_WEBHOOK_SECRET` sent as `X-Tamagent-Secret`)* |

---

## Option 3: Google Sheets (Webhook) or PostHog (Visual Funnels + Export)

- **PostHog** (1M free events/mo, visual funnels + CSV/API export, server-side so ad-blockers don't block it):
  Set `POSTHOG_API_KEY` (and optionally `POSTHOG_HOST`, defaults to `https://eu.i.posthog.com`).
- **Google Sheets / n8n / Make Webhook**:
  Set `METRICS_WEBHOOK_URL` (and optionally `METRICS_WEBHOOK_SECRET`).
  For a zero-cost Google Sheet, open **Extensions → Apps Script** in a new spreadsheet, paste the snippet below, deploy as **Web App (Execute as: Me, Who has access: Anyone)**, and copy the Web App URL into `METRICS_WEBHOOK_URL` and/or `INTEREST_WEBHOOK_URL`:

```javascript
function doPost(e) {
  var data = JSON.parse(e.postData.contents || "{}");
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var isLead = data.event === "tamagent_interest";
  var name = isLead ? "Leads" : "Events";
  var sheet = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(
      isLead
        ? ["receivedAt", "email", "interest", "name", "note", "country"]
        : ["ts", "event", "visitorId", "sessionId", "target", "value", "referrerHost", "utmSource", "device", "country", "city", "dwellSec", "scrollPct"]
    );
  }
  sheet.appendRow(
    isLead
      ? [data.receivedAt, data.email, data.interestLabel, data.name, data.note, (data.source && data.source.country) || ""]
      : [data.ts, data.event, data.visitorId, data.sessionId, data.target, data.value, data.referrerHost, data.utmSource, data.device, data.country, data.city, data.dwellSec, data.scrollPct]
  );
  return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(ContentService.MimeType.JSON);
}
```
