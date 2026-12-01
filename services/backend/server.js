'use strict';
/**
 * Cryptonic Area - enquiry backend
 *
 *   POST /api/enquiry   multipart/form-data  ->  Telegram (message + attached PDF/DOCX files)
 *   GET  /health        liveness / config check
 *
 * Environment variables (set them in Render -> Environment):
 *   TELEGRAM_BOT_TOKEN   required  token from @BotFather
 *   TELEGRAM_CHAT_ID     required  chat / group / channel id that receives enquiries
 *   ALLOWED_ORIGINS      optional  comma separated website origins, default cryptonicarea.in (use * for any)
 *   TELEGRAM_THREAD_ID   optional  topic id if the group uses Topics
 *   PORT                 provided by Render
 */
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');

/* ---------------------------------- config ---------------------------------- */
const PORT = Number(process.env.PORT) || 3000;
const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const THREAD_ID = (process.env.TELEGRAM_THREAD_ID || '').trim();
const TG_API = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://cryptonicarea.in,https://www.cryptonicarea.in')
  .split(',').map(function (s) { return s.trim().replace(/\/+$/, ''); }).filter(Boolean);

const MAX_FILES = 3;
const MAX_BYTES = 10 * 1024 * 1024;
const MIN_FILL_MS = 2500;                 /* a human needs longer than this to fill the form */
const FALLBACK_MAIL = 'info@cryptonicarea.site';

const DOCS = {
  pdf: { mimes: ['application/pdf'] },
  docx: { mimes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'] }
};

/* --------------------------------- helpers ---------------------------------- */
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
const str = function (v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max); };
const esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };

function makeRef() {
  return 'CA-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
}

function istStamp() {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true
    }).format(new Date()) + ' IST';
  } catch (e) { return new Date().toISOString(); }
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}

/* ------------------------------- validation --------------------------------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^[+()\-\s\d]{7,20}$/;
const FREE_MAIL_RE = /@(gmail|yahoo|outlook|hotmail|live|rediffmail|icloud|proton(mail)?)\./i;

function validateFields(b) {
  b = b || {};
  const d = {
    name: str(b.name, 80),
    company: str(b.company, 100),
    email: str(b.email, 120),
    designation: str(b.designation, 80),
    phone: str(b.phone, 22),
    orgtype: str(b.orgtype || b.orgType, 100),
    service: str(b.service, 120),
    engagement: str(b.engagement, 60),
    timeline: str(b.timeline, 60),
    message: str(b.message, 2000),
    page: str(b.page, 300)
  };
  d.freeMail = FREE_MAIL_RE.test(d.email);

  if (d.name.length < 2) return fail('Please enter your name.');
  if (d.company.length < 2) return fail('Please enter your company or organisation.');
  if (!EMAIL_RE.test(d.email)) return fail('Please use a valid work email.');
  if (d.designation.length < 2) return fail('Please enter your designation.');
  if (!PHONE_RE.test(d.phone) || d.phone.replace(/\D/g, '').length < 7) return fail('Please enter a valid phone number.');
  if (!d.orgtype) return fail('Please select your organisation type.');
  if (!d.service) return fail('Please choose a service.');
  if (d.message.length < 20) return fail('Please describe your requirement (at least 20 characters).');
  return { ok: true, data: d };

  function fail(error) { return { ok: false, error: error }; }
}

function checkFiles(files) {
  files = files || [];
  if (files.length > MAX_FILES) return { ok: false, error: 'You can attach a maximum of ' + MAX_FILES + ' files.' };
  const clean = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const name = str(f.originalname, 120).replace(/[\\\/:*?"<>|]+/g, '_') || 'document';
    const ext = (name.split('.').pop() || '').toLowerCase();
    const kind = DOCS[ext];
    if (name.indexOf('.') < 0 || !kind) return { ok: false, error: '"' + name + '" is not allowed. Only PDF and DOCX files are accepted.' };
    const mime = String(f.mimetype || '').toLowerCase();
    if (mime && mime !== 'application/octet-stream' && kind.mimes.indexOf(mime) < 0) return { ok: false, error: '"' + name + '" does not look like a valid ' + ext.toUpperCase() + ' file.' };
    const buf = f.buffer;
    if (!buf || !buf.length) return { ok: false, error: '"' + name + '" is empty.' };
    if (buf.length > MAX_BYTES) return { ok: false, error: '"' + name + '" is larger than 10 MB.' };
    const genuine = ext === 'pdf'
      ? buf.slice(0, 5).toString('latin1') === '%PDF-' || buf.slice(0, 1024).toString('latin1').indexOf('%PDF-') >= 0
      : buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04 && buf.indexOf('word/') >= 0;
    if (!genuine) return { ok: false, error: '"' + name + '" is not a genuine ' + ext.toUpperCase() + ' document.' };
    clean.push({ name: name, ext: ext, buffer: buf, mime: kind.mimes[0] });
  }
  return { ok: true, files: clean };
}

/* ---------------------------------- telegram -------------------------------- */
async function tg(method, body, headers) {
  const retries = 2;
  for (let attempt = 0; ; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(function () { ctl.abort(); }, 25000);
    try {
      const res = await fetch(TG_API + '/bot' + BOT_TOKEN + '/' + method, { method: 'POST', body: body, headers: headers, signal: ctl.signal });
      const j = await res.json().catch(function () { return {}; });
      if (res.ok && j.ok) return j;
      if (res.status === 429 && attempt < retries) {
        await sleep(((j.parameters && j.parameters.retry_after) || 2) * 1000 + 200);
        continue;
      }
      if (res.status >= 500 && attempt < retries) { await sleep(800 * (attempt + 1)); continue; }
      const err = new Error('telegram ' + method + ' failed (' + res.status + (j.description ? ': ' + j.description : '') + ')');
      err.final = true;
      throw err;
    } catch (err) {
      if (!err.final && attempt < retries) { await sleep(800 * (attempt + 1)); continue; }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

function buildMessage(d, ref, fileCount) {
  const urgent = /urgent/i.test(d.timeline);
  const host = hostOf(d.page);
  const lines = [
    urgent ? '🚨 <b>URGENT ENQUIRY</b>' : '🔔 <b>New Enterprise Enquiry</b>',
    '<code>' + esc(ref) + '</code>',
    '',
    '👤 <b>Name:</b> ' + esc(d.name),
    '🏢 <b>Company:</b> ' + esc(d.company),
    '💼 <b>Role:</b> ' + esc(d.designation),
    '📧 <b>Email:</b> ' + esc(d.email) + (d.freeMail ? '  ⚠️ <i>personal mailbox</i>' : ''),
    '📞 <b>Phone:</b> ' + esc(d.phone),
    '🏛 <b>Organisation:</b> ' + esc(d.orgtype),
    '',
    '🛡 <b>Service:</b> ' + esc(d.service),
    '🤝 <b>Engagement:</b> ' + esc(d.engagement || 'Not specified'),
    '⏱ <b>Timeline:</b> ' + esc(d.timeline || 'Not specified'),
    '📎 <b>Attachments:</b> ' + (fileCount ? fileCount + ' file' + (fileCount > 1 ? 's' : '') : 'None'),
    '',
    '📝 <b>Requirement</b>',
    '<blockquote>' + esc(d.message) + '</blockquote>',
    '',
    '🕒 ' + istStamp() + (host ? '  ·  🌐 ' + esc(host) : '')
  ];
  return lines.join('\n').slice(0, 4000);
}

async function deliver(d, files, ref) {
  const base = { chat_id: CHAT_ID };
  if (THREAD_ID) base.message_thread_id = Number(THREAD_ID) || THREAD_ID;

  await tg('sendMessage', JSON.stringify(Object.assign({}, base, {
    text: buildMessage(d, ref, files.length),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  })), { 'content-type': 'application/json' });

  /* the enquiry itself is already delivered; attachment problems are logged, not shown to the visitor */
  let failed = 0;
  for (let i = 0; i < files.length; i++) {
    try {
      const fd = new FormData();
      fd.append('chat_id', base.chat_id);
      if (base.message_thread_id) fd.append('message_thread_id', String(base.message_thread_id));
      fd.append('caption', '📎 ' + esc(files[i].name) + '  ·  ' + esc(ref) + '  (' + (i + 1) + '/' + files.length + ')');
      fd.append('parse_mode', 'HTML');
      fd.append('document', new Blob([files[i].buffer], { type: files[i].mime }), files[i].name);
      await tg('sendDocument', fd);
    } catch (err) {
      failed++;
      console.error('[' + ref + '] attachment ' + (i + 1) + ' not delivered: ' + err.message);
    }
  }
  if (failed) {
    try {
      await tg('sendMessage', JSON.stringify(Object.assign({}, base, {
        text: '⚠️ <b>' + failed + ' attachment' + (failed > 1 ? 's' : '') + ' could not be delivered</b> for <code>' + esc(ref) + '</code>. Ask the sender to email it to ' + esc(FALLBACK_MAIL) + '.',
        parse_mode: 'HTML'
      })), { 'content-type': 'application/json' });
    } catch (e) { /* ignore */ }
  }
}

/* ------------------------------- duplicate guard ---------------------------- */
const recent = new Map();   /* fingerprint -> { ref, at } */
function fingerprint(d) {
  return crypto.createHash('sha1').update(d.email.toLowerCase() + '|' + d.service + '|' + d.message).digest('hex');
}
function remember(fp, ref) {
  recent.set(fp, { ref: ref, at: Date.now() });
  if (recent.size > 500) {
    const cutoff = Date.now() - 10 * 60 * 1000;
    recent.forEach(function (v, k) { if (v.at < cutoff) recent.delete(k); });
  }
}
function seen(fp) {
  const v = recent.get(fp);
  return v && Date.now() - v.at < 10 * 60 * 1000 ? v.ref : null;
}

/* ----------------------------------- app ------------------------------------ */
const app = express();
app.set('trust proxy', 1);                                   /* Render sits behind a proxy */
app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({
  origin: function (origin, cb) {
    if (!origin || ORIGINS.indexOf('*') >= 0 || ORIGINS.indexOf(origin) >= 0) return cb(null, true);
    return cb(new Error('CORS'));
  },
  methods: ['POST', 'GET', 'OPTIONS'],
  maxAge: 86400
}));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_FILES, fileSize: MAX_BYTES, fields: 30, fieldSize: 20 * 1024, parts: 40 }
});

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many enquiries from this connection. Please try again in a few minutes, or email ' + FALLBACK_MAIL + '.' }
});

app.get('/', function (req, res) { res.json({ ok: true, service: 'cryptonic-enquiry-api' }); });
app.get('/health', function (req, res) { res.json({ ok: true, telegram: !!(BOT_TOKEN && CHAT_ID), time: new Date().toISOString() }); });

app.post('/api/enquiry', limiter, upload.array('files', MAX_FILES), async function (req, res) {
  try {
    const b = req.body || {};

    /* bots: filled honeypot or a form "submitted" faster than a person can type. Look successful, send nothing. */
    const elapsed = Number(b.elapsed);
    if (str(b.website, 200) || (Number.isFinite(elapsed) && elapsed > 0 && elapsed < MIN_FILL_MS)) {
      return res.json({ ok: true, ref: makeRef() });
    }

    const v = validateFields(b);
    if (!v.ok) return res.status(400).json({ ok: false, error: v.error });

    const f = checkFiles(req.files);
    if (!f.ok) return res.status(400).json({ ok: false, error: f.error });

    if (!BOT_TOKEN || !CHAT_ID) {
      console.error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set');
      return res.status(503).json({ ok: false, error: 'Enquiries are temporarily unavailable. Please email ' + FALLBACK_MAIL + '.' });
    }

    const fp = fingerprint(v.data);
    const dup = seen(fp);
    if (dup) return res.json({ ok: true, ref: dup });

    const ref = makeRef();
    try {
      await deliver(v.data, f.files, ref);
    } catch (err) {
      console.error('[' + ref + '] delivery failed: ' + err.message);
      return res.status(502).json({ ok: false, error: 'We could not deliver your enquiry right now. Please try again shortly, or email ' + FALLBACK_MAIL + '.' });
    }
    remember(fp, ref);
    console.log('[' + ref + '] enquiry delivered (' + f.files.length + ' attachment' + (f.files.length === 1 ? '' : 's') + ')');
    return res.json({ ok: true, ref: ref });
  } catch (err) {
    console.error('enquiry handler error: ' + err.message);
    return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again, or email ' + FALLBACK_MAIL + '.' });
  }
});

app.use(function (req, res) { res.status(404).json({ ok: false, error: 'Not found' }); });

app.use(function (err, req, res, next) {   /* eslint-disable-line no-unused-vars */
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ ok: false, error: 'Each file must be 10 MB or smaller.' });
  if (err && (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE')) return res.status(400).json({ ok: false, error: 'You can attach a maximum of ' + MAX_FILES + ' files.' });
  if (err && err.message === 'CORS') return res.status(403).json({ ok: false, error: 'This website is not allowed to use this service.' });
  if (err instanceof multer.MulterError) return res.status(400).json({ ok: false, error: 'The upload could not be processed. Please check your files and try again.' });
  console.error('unhandled error: ' + (err && err.message));
  return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again, or email ' + FALLBACK_MAIL + '.' });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', function () {
    console.log('Enquiry API listening on :' + PORT + ' | telegram configured: ' + !!(BOT_TOKEN && CHAT_ID) + ' | origins: ' + ORIGINS.join(', '));
    if (!BOT_TOKEN || !CHAT_ID) console.warn('WARNING: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in the environment.');
  });
}

module.exports = { app, validateFields, checkFiles, buildMessage, deliver, tg };
