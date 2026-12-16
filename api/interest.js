/* Vercel Serverless Function: POST /api/interest
 * Collects emails from the Tamagent landing page and forwards/stores them via any configured sink:
 *   - Upstash Redis / Vercel KV (enables GET /api/export?type=leads):
 *       UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL + KV_REST_API_TOKEN)
 *   - Telegram Bot: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
 *   - Webhook (Google Sheets / n8n / Make / custom): INTEREST_WEBHOOK_URL (+ optional INTEREST_WEBHOOK_SECRET)
 *   - Resend email: RESEND_API_KEY + INTEREST_TO_EMAIL (+ optional INTEREST_FROM_EMAIL)
 * Every valid submission is also emitted as structured JSON to Vercel Function logs.
 */

const INTEREST_LABELS = {
  early_access: "Ранний доступ",
  pilot: "Пилот в команде",
  investor: "Инвестиции",
  partner: "Партнёрство",
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_BODY_BYTES = 8192;

function cleanLine(value, maxLen) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function cleanMultiline(value, maxLen) {
  return String(value || "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, maxLen);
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

function formatMessage(record) {
  const lines = [
    `Новый контакт с сайта Тамагент`,
    `Интерес: ${record.interestLabel}`,
    `Почта: ${record.email}`,
  ];
  if (record.name) lines.push(`Имя / компания: ${record.name}`);
  if (record.note) lines.push(`Комментарий: ${record.note}`);
  if (record.source.country) lines.push(`Страна: ${record.source.country}`);
  lines.push(`Время (UTC): ${record.receivedAt}`);
  return lines.join("\n");
}

function getRedisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null;
}

async function saveLeadToRedis(record) {
  const cfg = getRedisConfig();
  const resp = await fetch(`${cfg.url}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([["LPUSH", "tamagent:leads", JSON.stringify(record)]]),
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Redis ${resp.status}: ${body.slice(0, 200)}`);
  }
  return "redis";
}

async function sendTelegram(record) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: formatMessage(record),
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Telegram ${resp.status}: ${body.slice(0, 200)}`);
  }
  return "telegram";
}

async function sendWebhook(record) {
  const url = process.env.INTEREST_WEBHOOK_URL;
  const headers = { "Content-Type": "application/json" };
  if (process.env.INTEREST_WEBHOOK_SECRET) {
    headers["X-Tamagent-Secret"] = process.env.INTEREST_WEBHOOK_SECRET;
  }
  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(record),
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Webhook ${resp.status}: ${body.slice(0, 200)}`);
  }
  return "webhook";
}

async function sendResend(record) {
  const apiKey = process.env.RESEND_API_KEY;
  const to = process.env.INTEREST_TO_EMAIL;
  const from = process.env.INTEREST_FROM_EMAIL || "Tamagent <onboarding@resend.dev>";
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: to.split(",").map((s) => s.trim()).filter(Boolean),
      reply_to: record.email,
      subject: `[Тамагент] ${record.interestLabel}: ${record.email}`,
      text: formatMessage(record),
    }),
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Resend ${resp.status}: ${body.slice(0, 200)}`);
  }
  return "resend";
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({ ok: false, error: "Метод не поддерживается." });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    const code = err && err.statusCode === 413 ? 413 : 400;
    return res.status(code).json({
      ok: false,
      error: code === 413 ? "Слишком длинное сообщение." : "Некорректный формат запроса.",
    });
  }

  if (!body || typeof body !== "object") {
    return res.status(400).json({ ok: false, error: "Пустой запрос." });
  }

  // Honeypot: accept silently so bots do not retry with different payloads.
  if (cleanLine(body.website, 100)) {
    return res.status(200).json({ ok: true });
  }

  const email = cleanLine(body.email, 254).toLowerCase();
  if (!email) {
    return res.status(400).json({
      ok: false,
      field: "email",
      error: "Укажите почту — без неё мы не сможем ответить.",
    });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({
      ok: false,
      field: "email",
      error: "Проверьте адрес почты — например, alex@company.com.",
    });
  }

  const rawInterest = cleanLine(body.interest, 32);
  const interest = Object.prototype.hasOwnProperty.call(INTEREST_LABELS, rawInterest)
    ? rawInterest
    : "early_access";
  const name = cleanLine(body.name, 80);
  const note = cleanMultiline(body.note, 500);

  const record = {
    event: "tamagent_interest",
    receivedAt: new Date().toISOString(),
    email,
    interest,
    interestLabel: INTEREST_LABELS[interest],
    name,
    note,
    source: {
      referer: cleanLine(req.headers && req.headers.referer, 200),
      country: cleanLine(req.headers && req.headers["x-vercel-ip-country"], 8),
    },
  };

  console.log(JSON.stringify(record));

  const tasks = [];
  if (getRedisConfig()) {
    tasks.push(saveLeadToRedis(record));
  }
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    tasks.push(sendTelegram(record));
  }
  if (process.env.INTEREST_WEBHOOK_URL) {
    tasks.push(sendWebhook(record));
  }
  if (process.env.RESEND_API_KEY && process.env.INTEREST_TO_EMAIL) {
    tasks.push(sendResend(record));
  }

  if (!tasks.length) {
    return res.status(200).json({ ok: true, delivered: ["vercel-logs"] });
  }

  const settled = await Promise.allSettled(tasks);
  const delivered = [];
  for (const result of settled) {
    if (result.status === "fulfilled") {
      delivered.push(result.value);
    } else {
      console.error("tamagent_interest_delivery_error:", result.reason && result.reason.message ? result.reason.message : result.reason);
    }
  }

  if (!delivered.length) {
    return res.status(502).json({
      ok: false,
      error: "Не удалось сохранить заявку. Попробуйте ещё раз через минуту.",
    });
  }

  return res.status(200).json({ ok: true, delivered });
};
