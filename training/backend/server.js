'use strict';
/**
 * Cryptonic Area - enquiry API
 * POST /api/enquiry  (multipart/form-data)  ->  formatted message + documents on Telegram
 *
 * Zero dependencies (Node 18+). Secrets come only from environment variables:
 *   TELEGRAM_BOT_TOKEN   (required)  token from @BotFather
 *   TELEGRAM_CHAT_ID     (required)  chat / group / channel id (e.g. -1001234567890)
 *   ALLOWED_ORIGINS      (recommended) comma separated, e.g. https://cryptonicarea.in,https://www.cryptonicarea.in
 *                        defaults to the two production origins above; use * only for local testing
 *   TRUST_PROXY_HOPS     (optional)  number of reverse proxies in front of this app (default 1, Render = 1)
 *   TELEGRAM_THREAD_ID   (optional)  topic id when the chat is a forum group
 *   PORT                 (set by Render)
 */
const http = require('http');
const crypto = require('crypto');

/* ------------------------------------------------------------------ config */
const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const THREAD_ID = (process.env.TELEGRAM_THREAD_ID || '').trim();
const TG_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const PORT = parseInt(process.env.PORT || '3000', 10);
const ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://cryptonicarea.in,https://www.cryptonicarea.in').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);

const MAX_FILES = 3;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BODY_BYTES = 34 * 1024 * 1024;       /* 3 x 10 MB + form fields */
const MAX_FIELD_CHARS = 2000;                    /* message */
const MAX_SHORT_CHARS = 200;                     /* every other field */
const MAX_PARTS = 60;                            /* form fields + files per request */
const TRUST_HOPS = Math.max(0, parseInt(process.env.TRUST_PROXY_HOPS || '1', 10) || 0);
const MAX_ACTIVE = 8;                            /* simultaneous uploads being read */
const DEDUPE_MS = 10 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 6;                              /* enquiries per IP per window */
const MIN_FILL_MS = 2500;                        /* faster than this is a bot */

/* --------------------------------------------------------------- small utils */
const log = (...a) => console.log(new Date().toISOString(), ...a);
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/* strips control characters and bidi-override characters (used to spoof text) */
const clean = (s, n = MAX_FIELD_CHARS) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069\u200B-\u200F\uFEFF]/g, '').trim().slice(0, n);
/* The left-most X-Forwarded-For value can be forged by the visitor. Count from the right, past the proxies we trust. */
const clientIp = req => {
  const list = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  if (TRUST_HOPS && list.length) return list[Math.max(0, list.length - TRUST_HOPS)];
  return req.socket.remoteAddress || 'unknown';
};

function corsHeaders(req) {
  const origin = (req.headers.origin || '').replace(/\/+$/, '');
  const h = { 'Vary': 'Origin' };
  if (ORIGINS.includes('*')) h['Access-Control-Allow-Origin'] = '*';
  else if (origin && ORIGINS.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  h['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
  h['Access-Control-Allow-Headers'] = 'Content-Type';
  h['Access-Control-Max-Age'] = '86400';
  return h;
}
function send(req, res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
  }, corsHeaders(req)));
  res.end(data);
}

/* --------------------------------------------------------------- rate limit */
const hits = new Map();
function limited(ip) {
  if (hits.size > 50000) hits.clear();            /* memory guard */
  const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX) { hits.set(ip, arr); return true; }
  arr.push(now); hits.set(ip, arr); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) { const f = v.filter(t => now - t < RATE_WINDOW_MS); f.length ? hits.set(k, f) : hits.delete(k); } }, 5 * 60 * 1000).unref();

/* ------------------------------------------------- duplicate submissions */
const seen = new Map();
function duplicate(key) {
  const now = Date.now();
  if (seen.size > 5000) { for (const [k, t] of seen) if (now - t > DEDUPE_MS) seen.delete(k); if (seen.size > 5000) seen.clear(); }
  const t = seen.get(key);
  if (t && now - t < DEDUPE_MS) return true;
  seen.set(key, now); return false;
}

/* ------------------------------------------------------ multipart/form-data */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const len = parseInt(req.headers['content-length'] || '0', 10);
    if (len > limit) { req.resume(); return reject(Object.assign(new Error('Payload too large'), { status: 413 })); }
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { req.destroy(); return reject(Object.assign(new Error('Payload too large'), { status: 413 })); }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) throw Object.assign(new Error('Invalid form data'), { status: 400 });
  const delim = Buffer.from('--' + (m[1] || m[2]));
  const fields = {}, files = [];
  let pos = buf.indexOf(delim), parts = 0;
  while (pos !== -1) {
    if (++parts > MAX_PARTS) throw Object.assign(new Error('Too many fields'), { status: 400 });
    const start = pos + delim.length;
    if (buf.slice(start, start + 2).toString() === '--') break;             /* closing boundary */
    const next = buf.indexOf(delim, start);
    if (next === -1) break;
    let part = buf.slice(start + 2, next - 2);                                 /* strip CRLF around the part */
    const headEnd = part.indexOf('\r\n\r\n');
    if (headEnd !== -1) {
      const head = part.slice(0, headEnd).toString('utf8');
      const body = part.slice(headEnd + 4);
      const name = (/name="([^"]*)"/i.exec(head) || [])[1];
      const fname = /filename="([^"]*)"/i.exec(head);
      if (name) {
        if (fname) { if (fname[1] && body.length) files.push({ field: name, filename: fname[1], data: body }); }
        else if (!(name in fields)) fields[name] = body.toString('utf8');
      }
    }
    pos = next;
  }
  return { fields, files };
}

/* -------------------------------------------------------------- file checks */
function checkFile(f) {
  const ext = (f.filename.split('.').pop() || '').toLowerCase();
  if (f.filename.length > 150) return 'File name is too long.';
  if (ext !== 'pdf' && ext !== 'docx') return 'Only PDF or DOCX files are accepted.';
  if (f.data.length > MAX_FILE_BYTES) return `"${f.filename}" is larger than 10 MB.`;
  const head = f.data.slice(0, 5);
  const isPdf = head.slice(0, 5).toString('latin1') === '%PDF-';
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;   /* docx is a zip container */
  if ((ext === 'pdf' && !isPdf) || (ext === 'docx' && !isZip)) return `"${f.filename}" is not a valid ${ext.toUpperCase()} file.`;
  return null;
}
const safeName = n => (n.replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(0, 90)) || 'document';

/* ----------------------------------------------------------- message design */
const LABEL = {
  audienceLabel: 'Enquiry for', company: 'Organisation', industry: 'Industry', size: 'Company size', location: 'Location',
  name: 'Name', designation: 'Designation / role', email: 'Email', phone: 'Phone',
  orgtype: 'Organisation type', unit: 'Wing / unit', insttype: 'Institution type', dept: 'Department',
  teams: 'Teams / units to train', engage: 'Wants to run', program: 'Training area', service: 'Service required',
  count: 'Participants', participants: 'Participants', orgType: 'Organisation type', level: 'Audience', mode: 'Preferred mode', start: 'Preferred timeline', timeline: 'Timeline',
  engagement: 'Engagement type', loc2: 'Training location', conf: 'Confidentiality', proc: 'Procurement route',
  status: 'Current status', exp: 'Experience', lmode: 'Learning style', goal: 'Main goal'
};
const GROUPS = [
  ['👤', 'Contact', ['name', 'designation', 'email', 'phone']],
  ['🏢', 'Organisation', ['company', 'industry', 'size', 'orgtype', 'insttype', 'dept', 'unit', 'location']],
  ['🎯', 'Requirement', ['program', 'service', 'teams', 'engage', 'level', 'count', 'engagement', 'participants', 'mode', 'start', 'timeline', 'loc2', 'conf', 'proc', 'status', 'exp', 'lmode', 'goal']]
];
const AUD_ICON = { corporate: '🏢', government: '🏛', university: '🎓', individual: '🧑‍💻' };
function istStamp() {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date()) + ' IST';
}
function buildMessage(d, ref, nFiles) {
  const training = d.enquiryType === 'training';
  const title = training ? '🎓 NEW TRAINING ENQUIRY' : '🛡 NEW SECURITY SERVICE ENQUIRY';
  const out = [];
  out.push(`<b>${title}</b>`);
  if (training && d.audienceLabel) out.push(`${AUD_ICON[d.audience] || '📌'} <b>${esc(d.audienceLabel)}</b>`);
  out.push(`🧾 <code>${ref}</code>  •  🕒 ${istStamp()}`);
  const used = new Set(['audience', 'audienceLabel', 'enquiryType', 'message', 'files', 'freeMail', 'elapsed', 'page', 'website', 'consent', 'orgType']);
  GROUPS.forEach(([ic, name, keys]) => {
    const lines = [];
    keys.forEach(k => { used.add(k); if (d[k]) lines.push(`<b>${LABEL[k] || k}:</b> ${esc(d[k])}`); });
    if (lines.length) out.push(`\n${ic} <b>${name.toUpperCase()}</b>\n${lines.join('\n')}`);
  });
  const extra = Object.keys(d).filter(k => !used.has(k) && d[k]);
  if (extra.length) out.push(`\n📌 <b>OTHER</b>\n${extra.map(k => `<b>${esc(LABEL[k] || k)}:</b> ${esc(d[k])}`).join('\n')}`);
  const flags = [];
  if (d.freeMail === '1') flags.push('⚠️ Personal email domain used');
  if (nFiles) flags.push(`📎 ${nFiles} document${nFiles > 1 ? 's' : ''} attached below`);
  if (flags.length) out.push('\n' + flags.join('\n'));
  let msg = d.message ? `\n\n💬 <b>MESSAGE</b>\n<blockquote>${esc(d.message)}</blockquote>` : '';
  let text = out.join('\n') + msg;
  if (d.page) text += `\n\n🌐 ${esc(d.page.slice(0, 150))}`;
  if (text.length > 4000) {                                                   /* Telegram limit is 4096 */
    const room = 4000 - (text.length - (d.message || '').length) - 20;
    msg = `\n\n💬 <b>MESSAGE</b>\n<blockquote>${esc((d.message || '').slice(0, Math.max(200, room)))}…</blockquote>`;
    text = out.join('\n') + msg;
  }
  return text.slice(0, 4090);
}

/* ----------------------------------------------------------------- telegram */
async function tg(method, body, isForm) {
  const url = `${TG_BASE}/bot${TOKEN}/${method}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let r, j;
    try {
      r = await fetch(url, isForm ? { method: 'POST', body } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      j = await r.json().catch(() => ({}));
    } catch (e) { if (attempt === 2) throw new Error('Telegram unreachable'); await new Promise(s => setTimeout(s, 800 * (attempt + 1))); continue; }
    if (r.ok && j.ok) return j;
    if (r.status === 429 && attempt < 2) { await new Promise(s => setTimeout(s, Math.min(((j.parameters && j.parameters.retry_after) || 2), 8) * 1000)); continue; }
    if (r.status >= 500 && attempt < 2) { await new Promise(s => setTimeout(s, 800 * (attempt + 1))); continue; }
    throw new Error(`Telegram error ${r.status}: ${(j.description || '').slice(0, 120)}`);
  }
  throw new Error('Telegram error');
}
async function notify(text, files, ref) {
  const base = { chat_id: CHAT_ID };
  if (THREAD_ID) base.message_thread_id = Number(THREAD_ID);
  await tg('sendMessage', Object.assign({ text, parse_mode: 'HTML', disable_web_page_preview: true }, base));
  for (const f of files) {
    const fd = new FormData();
    fd.append('chat_id', CHAT_ID);
    if (THREAD_ID) fd.append('message_thread_id', THREAD_ID);
    fd.append('caption', `📎 ${ref}`);
    fd.append('document', new Blob([f.data]), safeName(f.filename));
    /* the enquiry text is already delivered, so a failed attachment must not make the visitor resubmit */
    try { await tg('sendDocument', fd, true); }
    catch (e) {
      log('ERROR sending document', ref, String(e.message).replace(TOKEN, '***'));
      try { await tg('sendMessage', Object.assign({ text: `⚠️ ${ref}: attachment "${esc(safeName(f.filename))}" could not be forwarded. Please ask the sender to email it.`, parse_mode: 'HTML' }, base)); } catch (_) {}
    }
  }
}

/* ------------------------------------------------------------------ handler */
let active = 0;
async function handleEnquiry(req, res) {
  active++;
  try { return await handleEnquiryInner(req, res); } finally { active--; }
}
async function handleEnquiryInner(req, res) {
  if (!TOKEN || !CHAT_ID) { log('ERROR: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set'); return send(req, res, 503, { ok: false, error: 'Service temporarily unavailable. Please email us instead.' }); }
  const ip = clientIp(req);
  if (active >= MAX_ACTIVE) return send(req, res, 503, { ok: false, error: 'We are busy right now. Please try again in a minute.' });
  if (limited(ip)) return send(req, res, 429, { ok: false, error: 'Too many requests. Please try again in a few minutes.' });
  const ct = req.headers['content-type'] || '';
  if (!/^multipart\/form-data/i.test(ct)) return send(req, res, 415, { ok: false, error: 'Unsupported request.' });

  let parsed;
  try { parsed = parseMultipart(await readBody(req, MAX_BODY_BYTES), ct); }
  catch (e) { return send(req, res, e.status || 400, { ok: false, error: e.status === 413 ? 'Attachments are too large (max 10 MB per file).' : 'Invalid form submission.' }); }

  const d = {}; Object.keys(parsed.fields).forEach(k => { if (/^[a-zA-Z0-9_]{1,30}$/.test(k)) d[k] = clean(parsed.fields[k], k === 'message' ? MAX_FIELD_CHARS : k === 'page' ? 300 : MAX_SHORT_CHARS); });
  const ref = 'CA-' + crypto.randomBytes(3).toString('hex').toUpperCase();

  /* bots: pretend success, send nothing */
  if (d.website || (d.elapsed && Number(d.elapsed) < MIN_FILL_MS)) { log('dropped bot submission', ip); return send(req, res, 200, { ok: true, ref }); }

  /* server-side validation */
  const training = d.enquiryType === 'training';
  if (!d.name || d.name.length < 2) return send(req, res, 422, { ok: false, error: 'Please enter your name.' });
  if (d.email && d.email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(d.email || '')) return send(req, res, 422, { ok: false, error: 'Please enter a valid email.' });
  if (!d.message || d.message.length < 10) return send(req, res, 422, { ok: false, error: 'Please describe your requirement.' });
  if (training && !AUD_ICON[d.audience]) return send(req, res, 422, { ok: false, error: 'Please choose who the training is for.' });
  if (d.phone && !/^[+()\-\s\d]{7,20}$/.test(d.phone)) return send(req, res, 422, { ok: false, error: 'Please enter a valid phone number.' });
  if (training) d.audienceLabel = ({ corporate: 'Corporate / Enterprise', government: 'Government & PSU', university: 'University / Institution', individual: 'Individual learner' })[d.audience];

  const files = parsed.files.filter(f => f.field === 'files');
  if (files.length > MAX_FILES) return send(req, res, 422, { ok: false, error: `You can attach up to ${MAX_FILES} files.` });
  for (const f of files) { const err = checkFile(f); if (err) return send(req, res, 422, { ok: false, error: err }); }

  if (duplicate(crypto.createHash('sha1').update((d.email || '').toLowerCase() + '|' + d.message).digest('hex'))) { log('duplicate ignored', ip); return send(req, res, 200, { ok: true, ref }); }

  try {
    await notify(buildMessage(d, ref, files.length), files, ref);
    log('enquiry sent', ref, training ? d.audience : 'services', `files=${files.length}`);
    return send(req, res, 200, { ok: true, ref });
  } catch (e) {
    log('ERROR sending to Telegram:', String(e.message).replace(TOKEN, '***'));
    return send(req, res, 502, { ok: false, error: 'We could not deliver your enquiry right now. Please try again or email us.' });
  }
}

const server = http.createServer((req, res) => {
  const path = (req.url || '').split('?')[0];
  if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders(req)); return res.end(); }
  if (path === '/health' || path === '/') return send(req, res, 200, { ok: true, service: 'cryptonic-enquiry-api' });
  if (path === '/api/enquiry' && req.method === 'POST') {
    const origin = (req.headers.origin || '').replace(/\/+$/, '');
    /* browsers always send Origin on a cross-site POST; scripts that omit it are refused */
    if (!ORIGINS.includes('*') && !ORIGINS.includes(origin)) return send(req, res, 403, { ok: false, error: 'Origin not allowed.' });
    return handleEnquiry(req, res).catch(e => { log('ERROR', e.message); if (!res.headersSent) send(req, res, 500, { ok: false, error: 'Unexpected error. Please try again.' }); });
  }
  send(req, res, 404, { ok: false, error: 'Not found.' });
});
server.requestTimeout = 60000;
server.headersTimeout = 20000;
server.keepAliveTimeout = 65000;               /* longer than Render's proxy idle timeout */
server.on('error', e => { log('server error', e && e.message); process.exit(1); });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { log('shutting down'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); });
server.listen(PORT, () => {
  log(`enquiry api listening on :${PORT}`);
  if (!TOKEN || !CHAT_ID) log('WARNING: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID');
  if (ORIGINS.includes('*')) log('WARNING: ALLOWED_ORIGINS not set, accepting requests from any website');
});
process.on('unhandledRejection', e => log('unhandledRejection', e && e.message));
