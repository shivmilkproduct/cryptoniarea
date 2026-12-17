'use strict';
/*
                     e.g. https://cryptonicarea.in,https://www.cryptonicarea.in
*/
const http = require('http');

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const CHAT_ID = (process.env.CHAT_ID || '').trim();
const PORT = process.env.PORT || 3000;
const ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://cryptonicarea.in,https://www.cryptonicarea.in')
  .split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
const TG_API = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/$/, '');

/* ---------- helpers ---------- */
const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const clean = (v, max = 120) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const digits = v => String(v || '').replace(/\D/g, '');

function istNow() {
  return new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true
  }).replace(',', ' ·').toUpperCase() + ' IST';
}

/* phone: expects "+<code> <number>" */
function parsePhone(v) {
  const m = String(v || '').trim().match(/^\+(\d{1,4})[\s-]?(\d{4,15})$/);
  if (!m) return null;
  const code = '+' + m[1], national = m[2];
  let min = 6, max = 14, start = null;
  if (code === '+91') { min = max = 10; start = /^[6-9]/; }
  else if (code === '+1' || code === '+44') { min = max = 10; }
  if (national.length < min || national.length > max) return null;
  if (start && !start.test(national)) return null;
  return { code, national, full: code + ' ' + national, wa: m[1] + national };
}
const validName = v => /^[\p{L}][\p{L} .'\-]*$/u.test(v) && v.replace(/[^\p{L}]/gu, '').length >= 2;
const validText = v => /\p{L}{2,}/u.test(v);
const validMail = v => /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(v);

/* ---------- message templates ---------- */
const LINE = '━━━━━━━━━━━━━━━━━━━━';

function programMessage(d) {
  return [
    '🔥 <b>NEW CALL-BACK REQUEST</b>',
    '<i>Programs · Website Enquiry</i>',
    LINE,
    '👤 <b>' + esc(d.name) + '</b>',
    '',
    '🎓 <b>Interested in</b>',
    '     ' + esc(d.interest),
    '',
    '⏰ <b>Best time to call</b>',
    '     ' + esc(d.time),
    '',
    '📞 <b>Mobile</b>',
    '     <code>' + esc(d.mobile.full) + '</code>',
    '💬 <b>WhatsApp</b>',
    '     <code>' + esc(d.whatsapp.full) + '</code>',
    '✉️ <b>Email</b>',
    '     ' + esc(d.email),
    LINE,
    '🕐 ' + istNow(),
    '🌐 cryptonicarea · Programs'
  ].join('\n');
}

function partnerMessage(d) {
  return [
    '💎 <b>NEW PARTNERSHIP ENQUIRY</b>',
    '<i>Partnerships · Website Enquiry</i>',
    LINE,
    '👤 <b>' + esc(d.name) + '</b>',
    '💼 ' + esc(d.role) + '  ·  ' + esc(d.org),
    '',
    '🤝 <b>Partnering as</b>',
    '     ' + esc(d.who),
    '',
    '🎯 <b>Wants to do</b>',
    '     ' + esc(d.what),
    '',
    '👥 <b>Team / audience size</b>',
    '     ' + esc(d.size),
    '',
    '📞 <b>Mobile</b>',
    '     <code>' + esc(d.mobile.full) + '</code>',
    '✉️ <b>Work email</b>',
    '     ' + esc(d.email),
    LINE,
    '🕐 ' + istNow(),
    '🌐 cryptonicarea · Partnerships'
  ].join('\n');
}

/* ---------- validation ---------- */
function validateProgram(b) {
  const d = {
    name: clean(b.name, 80), email: clean(b.email, 120).toLowerCase(),
    interest: clean(b.interest, 100), time: clean(b.time, 60),
    mobile: parsePhone(clean(b.mobile, 30)), whatsapp: parsePhone(clean(b.whatsapp, 30))
  };
  if (!validName(d.name)) return { error: 'Invalid name' };
  if (!validMail(d.email)) return { error: 'Invalid email' };
  if (!d.mobile) return { error: 'Invalid mobile number' };
  if (!d.whatsapp) d.whatsapp = d.mobile;
  if (!d.interest) return { error: 'Please select what you are interested in' };
  if (!d.time) return { error: 'Please select a best time to call' };
  return { data: d, wa: d.whatsapp.wa };
}
function validatePartner(b) {
  const d = {
    name: clean(b.name, 80), role: clean(b.role, 80), org: clean(b.org, 120),
    email: clean(b.email, 120).toLowerCase(),
    who: clean(b.who, 80), what: clean(b.what, 80), size: clean(b.size, 40),
    mobile: parsePhone(clean(b.mobile, 30))
  };
  if (!validName(d.name)) return { error: 'Invalid name' };
  if (!validText(d.role)) return { error: 'Invalid designation' };
  if (!validText(d.org)) return { error: 'Invalid organisation' };
  if (!validMail(d.email)) return { error: 'Invalid email' };
  if (!d.mobile) return { error: 'Invalid mobile number' };
  if (!d.who || !d.what || !d.size) return { error: 'Missing selection' };
  return { data: d, wa: d.mobile.wa };
}

/* ---------- Telegram ---------- */
async function sendTelegram(text, waNumber) {
  const body = { chat_id: CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true };
  if (waNumber) body.reply_markup = { inline_keyboard: [[{ text: '💬 Chat on WhatsApp', url: 'https://wa.me/' + waNumber }]] };
  const r = await fetch(TG_API + '/bot' + BOT_TOKEN + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
  });
  if (!r.ok) throw new Error('Telegram ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

/* ---------- abuse protection ---------- */
// per IP: 6 requests / 10 min, whole site: 60 requests / 10 min, same phone: once / 10 min
const hits = new Map(), sent = new Map();
let globalHits = [];
const WINDOW = 600000;
function clientIp(req) {
  // Render sits behind Cloudflare, which sets (and overwrites) this header with the visitor's IP
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  // fallback: last X-Forwarded-For entry (earlier entries can be faked)
  const parts = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : (req.socket.remoteAddress || 'unknown');
}
function limited(ip) {
  const now = Date.now();
  globalHits = globalHits.filter(t => now - t < WINDOW);
  if (globalHits.length >= 60) return true;
  if (!hits.has(ip) && hits.size > 5000) return true; // memory guard
  const arr = (hits.get(ip) || []).filter(t => now - t < WINDOW);
  if (arr.length >= 6) { hits.set(ip, arr); return true; }
  arr.push(now); hits.set(ip, arr); globalHits.push(now);
  return false;
}
// identical request (double click / retry): share the first send's real result, never fake a success
function deliver(key, send) {
  const old = sent.get(key);
  if (old && Date.now() - old.at < WINDOW) return old.result;
  const result = send();
  sent.set(key, { at: Date.now(), result });
  result.catch(() => sent.delete(key)); // failed: allow retry
  return result;
}
setInterval(() => {
  const n = Date.now();
  for (const [k, v] of hits) if (!v.some(t => n - t < WINDOW)) hits.delete(k);
  for (const [k, v] of sent) if (n - v.at > WINDOW) sent.delete(k);
}, 300000).unref();

/* ---------- server ---------- */
function cors(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  const o = req.headers.origin;
  if (ORIGINS.includes('*')) res.setHeader('Access-Control-Allow-Origin', '*');
  else if (o && ORIGINS.includes(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    req.on('data', c => { size += c.length; if (size > 20000) { reject(new Error('big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const routes = {
  '/api/enquiry': { name: 'p', validate: validateProgram, message: programMessage },
  '/api/partnership': { name: 'x', validate: validatePartner, message: partnerMessage }
};

const server = http.createServer(async (req, res) => {
  cors(req, res);
  const path = (req.url || '/').split('?')[0];
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && (path === '/' || path === '/health')) return json(res, 200, { ok: true, service: 'cryptonic-area-backend' });

  const route = routes[path];
  if (!route || req.method !== 'POST') return json(res, 404, { ok: false, error: 'Not found' });

  const origin = req.headers.origin;
  if (!ORIGINS.includes('*') && !ORIGINS.includes(origin)) return json(res, 403, { ok: false, error: 'Forbidden' });

  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return json(res, 415, { ok: false, error: 'JSON only' });

  const ip = clientIp(req);
  if (limited(ip)) return json(res, 429, { ok: false, error: 'Too many requests. Please try again later.' });

  let body;
  try { body = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: 'Bad request' }); }
  if (body && body.website) return json(res, 200, { ok: true }); // honeypot

  const v = route.validate(body || {});
  if (v.error) return json(res, 422, { ok: false, error: v.error });
  if (!BOT_TOKEN || !CHAT_ID) { console.error('BOT_TOKEN / CHAT_ID not set'); return json(res, 500, { ok: false, error: 'Server not configured' }); }

  try {
    await deliver(route.name + JSON.stringify(v.data), () => sendTelegram(route.message(v.data), v.wa));
    json(res, 200, { ok: true });
  } catch (e) {
    console.error('Telegram send failed:', e.message);
    json(res, 502, { ok: false, error: 'Could not deliver enquiry' });
  }
});
server.requestTimeout = 15000;   // drop slow / hanging clients
server.headersTimeout = 10000;
server.listen(PORT, () => {
  console.log('Backend running on port ' + PORT);
  if (!BOT_TOKEN || !CHAT_ID) console.warn('WARNING: BOT_TOKEN / CHAT_ID not set');
  if (ORIGINS.includes('*')) console.warn('WARNING: ALLOWED_ORIGINS is * - any website can call this API');
});
