
const express = require("express");
const cors = require("cors");

const app = express();

// Render sits behind a proxy: needed so rate limiting sees the real visitor IP
app.set("trust proxy", 1);
app.disable("x-powered-by");

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;

// ---------- security: headers ----------
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});

// ---------- security: CORS (only your website may call this API) ----------
const ALLOWED = (process.env.ALLOWED_ORIGINS ||
  "https://cryptonicarea.in,https://www.cryptonicarea.in,https://cryptonicarea.site,https://www.cryptonicarea.site")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, cb) {
      // allow your website; also allow no-origin requests (health checks, curl)
      if (!origin || ALLOWED.includes(origin)) return cb(null, true);
      console.warn("CORS blocked origin:", origin, "- add it to ALLOWED_ORIGINS on Render");
      cb(null, false);
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
    maxAge: 600,
  })
);

// ---------- security: small JSON body only ----------
app.use(express.json({ limit: "10kb" }));

// ---------- security: rate limiting (no extra package needed) ----------
// Max 5 enrollment submissions per IP per 10 minutes, and 60 requests per IP per 10 minutes overall
const hits = new Map(); // key -> { count, reset }
function limiter(name, max, windowMs) {
  return (req, res, next) => {
    const key = name + ":" + req.ip;
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset <= now) {
      h = { count: 0, reset: now + windowMs };
      hits.set(key, h);
    }
    h.count++;
    if (h.count > max) {
      res.setHeader("Retry-After", Math.ceil((h.reset - now) / 1000));
      return res
        .status(429)
        .json({ ok: false, success: false, error: "Too many attempts. Please wait a few minutes and retry" });
    }
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
}, 60 * 1000).unref();

app.use(limiter("all", 60, 10 * 60 * 1000));

// Remember recent successful transaction IDs so a retry never sends a second Telegram message
const seenTxn = new Map(); // txnId -> time
setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [k, t] of seenTxn) if (t < cutoff) seenTxn.delete(k);
}, 60 * 60 * 1000).unref();

// ---------- helpers ----------

// Escape text so names/emails can never break Telegram's HTML formatting
const esc = (v) =>
  String(v == null || v === "" ? "-" : v)
    .slice(0, 300)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

// Plain text, trimmed, length limited, control characters removed
const clean = (v, max) =>
  String(v == null ? "" : v)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, max);

// Turn what the student typed into a WhatsApp number (digits only, with country code)
function waNumber(mobile) {
  let d = String(mobile || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) return d; // 91XXXXXXXXXX
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1); // 0XXXXXXXXXX
  if (d.length === 10) return "91" + d; // XXXXXXXXXX (India)
  return d.length >= 11 && d.length <= 15 ? d : ""; // other country codes
}

// "SOC Analyst — Advanced Training & Certification" -> "SOC Analyst"
const shortProgram = (p) =>
  String(p || "SOC Analyst").split(/[—–-]/)[0].trim().slice(0, 40) || "SOC Analyst";

// Enrollment date in Indian time (always the server's own clock)
function istDate() {
  return (
    new Date().toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }) + " IST"
  );
}

// The confirmation message the team sends to the student on WhatsApp
function confirmationText(name, program, when) {
  return (
    `*🎓 Enrollment Confirmed — ${program} Program 🔐*\n\n` +
    `*👤 Student Name:* ${name}\n` +
    `*📅 Enrollment Date:* ${when}\n` +
    `*📌 Status:* Confirmed\n\n` +
    `Your enrollment request has been successfully submitted for the *${program} Training Program*.\n\n` +
    `⛓️‍💥 You will soon receive *class details*, *enrollment details*, on your *email*.\n\n` +
    `⚡ Your cybersecurity journey begins now.\n\n` +
    `> *— Team Cryptonic Area 🔐*`
  );
}

const bad = (res, msg) => res.status(400).json({ ok: false, success: false, error: msg });

// ---------- routes ----------

// Health check — visiting the backend URL in a browser should show this
app.get("/", (req, res) => {
  res.type("text/plain").send("Cryptonic Area enrollment backend is running.");
});

// Main endpoint — the website's payment popup sends data here
app.post("/api/enroll", limiter("enroll", 5, 10 * 60 * 1000), async (req, res) => {
  try {
    const b = req.body && typeof req.body === "object" ? req.body : {};

    const program = clean(b.program, 120);
    const price = clean(b.price, 10);
    const name = clean(b.name, 80);
    const mobile = clean(b.mobile, 20);
    const email = clean(b.email, 120);
    const transactionId = clean(b.transactionId || b.txnId, 40).toUpperCase();
    const referral = clean(b.referral, 30);

    // ---- validation (never trust the browser) ----
    if (!name || !mobile || !email || !transactionId) return bad(res, "Please fill in all the required details");
    if (!/^\+?[0-9 ]{8,16}$/.test(mobile)) return bad(res, "Please enter a valid mobile number");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return bad(res, "Please enter a valid email address");
    if (!/^(\d{12}|[A-Z0-9]{16,35})$/.test(transactionId)) return bad(res, "Please enter a valid Transaction ID");

    if (!BOT_TOKEN || !CHAT_ID) {
      console.error("BOT_TOKEN or CHAT_ID is not set");
      return res.status(500).json({ ok: false, success: false, error: "Server is not configured", detail: "config" });
    }

    // A retry of an already delivered request: report success, do not send again
    if (seenTxn.has(transactionId)) return res.json({ ok: true, success: true, duplicate: true });

    const when = istDate();
    const short = shortProgram(program);

    // The message that reaches your Telegram chat
    const message =
      `🔔 <b>New Enrollment Request</b>\n\n` +
      `<b>Program:</b> ${esc(program)}\n` +
      `<b>Price:</b> ₹${esc(price)}\n\n` +
      `<b>Name:</b> ${esc(name)}\n` +
      `<b>Mobile:</b> ${esc(mobile)}\n` +
      `<b>Email:</b> ${esc(email)}\n` +
      `<b>Transaction ID:</b> <code>${esc(transactionId)}</code>\n` +
      (referral ? `<b>Referral:</b> ${esc(referral)}\n` : "") +
      `\n<b>Submitted At:</b> ${esc(when)}\n\n` +
      `⚠️ <i>Check this Transaction ID in your UPI / bank app before sending the confirmation.</i>`;

    // Call-to-action buttons under the message
    const num = waNumber(mobile);
    const keyboard = [];
    if (num) {
      keyboard.push([
        {
          text: "✅ Send WhatsApp confirmation",
          url: `https://wa.me/${num}?text=${encodeURIComponent(confirmationText(name, short, when))}`,
        },
      ]);
      keyboard.push([{ text: "💬 Open WhatsApp chat", url: `https://wa.me/${num}` }]);
    }

    // Do not wait forever for Telegram
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let data;
    try {
      const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          chat_id: CHAT_ID,
          text: message,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        }),
      });
      data = await response.json();
    } finally {
      clearTimeout(timer);
    }

    if (!data || !data.ok) {
      // details stay in your server logs only, never sent to the visitor
      console.error("Telegram API error:", data);
      return res.status(502).json({ ok: false, success: false, error: "Could not deliver the request", detail: "telegram " + (data && data.error_code ? data.error_code : "no-response") });
    }

    seenTxn.set(transactionId, Date.now());

    // Success only when Telegram has really received the request
    res.json({ ok: true, success: true });
  } catch (err) {
    console.error("Server error:", err && err.message ? err.message : err);
    res.status(500).json({ ok: false, success: false, error: "Server error" });
  }
});

// Unknown routes
app.use((req, res) => res.status(404).json({ ok: false, success: false, error: "Not found" }));

// Bad JSON / oversized body / any other error: clean answer, no stack traces
app.use((err, req, res, next) => {
  const tooBig = err && err.type === "entity.too.large";
  res
    .status(tooBig ? 413 : 400)
    .json({ ok: false, success: false, error: tooBig ? "Request too large" : "Invalid request" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
          
