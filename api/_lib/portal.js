// Shared helpers for Susan's change-request portal (/admin).
// Storage: private Vercel Blob store "create-portal" (BLOB_READ_WRITE_TOKEN).
// See docs/request-portal.md for the layout, statuses and bot API.
const crypto = require('crypto');
const { put, get, head, del, list, BlobPreconditionFailedError } = require('@vercel/blob');

// get() returns the HTTP ETag header (often quoted, sometimes weak). put({ifMatch})
// expects the store ETag from head()/put(). Normalize and prefer head().

const REQ_PREFIX = 'portal/requests/';
const UPLOAD_PREFIX = 'portal/uploads/';
const RL_PREFIX = 'portal/ratelimit/';
const COOKIE = '__Host-cp_session';
const SESSION_DAYS = 30;
const TRASH_DAYS = 30;
const WEBHOOK_URL = 'https://api2.cursor.sh/automations/webhook/a639a67d-5b48-57ce-b095-66d0450fe821';

const STATUSES = {
  submitted: 'Submitted',
  working: 'Working on it',
  ready: 'Ready for review',
  needs_info: 'Needs info',
  approved: 'Approved',
  live: 'Live',
  problem: 'Problem',
};

const MAX_FILE_BYTES = 4 * 1024 * 1024; // Vercel function body limit is 4.5 MB
const MAX_FILES = 6;
const ALLOWED_EXT = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
};

// ---------- small utils ----------
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const now = () => new Date().toISOString();

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a).length === String(b).length;
}

function send(res, status, body, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too_large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = 256 * 1024) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const raw = await readRaw(req, limit);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch (e) { throw Object.assign(new Error('bad_json'), { code: 400 }); }
}

function clientIp(req) {
  return String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
}

// ---------- config / fail-closed ----------
function portalConfigured() {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.SESSION_SECRET && process.env.BLOB_READ_WRITE_TOKEN);
}

// ---------- sessions (must match middleware.js) ----------
function sessionKeyMaterial() {
  // Changing ADMIN_PASSWORD or SESSION_SECRET signs everyone out.
  return process.env.SESSION_SECRET + '|' + sha256hex(process.env.ADMIN_PASSWORD || '');
}
function signPayload(payloadB64) {
  return b64u(crypto.createHmac('sha256', sessionKeyMaterial()).update(payloadB64).digest());
}
function makeSessionCookie() {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + SESSION_DAYS * 86400;
  const payload = b64u(JSON.stringify({ u: 'susan', iat, exp }));
  const value = payload + '.' + signPayload(payload);
  return `${COOKIE}=${value}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}
function clearSessionCookie() {
  return `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return out;
}
function getSession(req) {
  if (!portalConfigured()) return null;
  const v = parseCookies(req)[COOKIE];
  if (!v || v.indexOf('.') < 0) return null;
  const [payload, sig] = v.split('.');
  if (!safeEqual(sig, signPayload(payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Date.now() / 1000) return null;
    return data;
  } catch (e) { return null; }
}

// CSRF guard for cookie-authenticated writes: custom header (forces CORS preflight,
// which we never allow) + same-origin check when the browser sends Origin.
function sameOriginWrite(req) {
  if (req.headers['x-portal'] !== '1') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return new URL(origin).host === host;
  } catch (e) { return false; }
}

function requireSession(req, res, { write = false } = {}) {
  if (!portalConfigured()) { send(res, 503, { error: 'Portal is not configured yet.' }); return null; }
  const s = getSession(req);
  if (!s) { send(res, 401, { error: 'Please sign in again.' }); return null; }
  if (write && !sameOriginWrite(req)) { send(res, 403, { error: 'Blocked (cross-site request).' }); return null; }
  return s;
}

function requireBot(req, res) {
  const token = process.env.PORTAL_BOT_TOKEN;
  if (!token || !process.env.BLOB_READ_WRITE_TOKEN) { send(res, 503, { error: 'bot API not configured' }); return false; }
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Bearer ') || !safeEqual(h.slice(7).trim(), token)) {
    send(res, 401, { error: 'unauthorized' }); return false;
  }
  return true;
}

// ---------- storage ----------
function validId(id) { return typeof id === 'string' && /^r\d{8}-[a-z0-9]{4,8}$/.test(id); }
function newId() {
  const d = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date()).replace(/-/g, '');
  const rand = Array.from(crypto.randomBytes(5)).map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  return `r${d}-${rand}`;
}
const reqPath = (id) => `${REQ_PREFIX}${id}.json`;

function normalizeEtag(etag) {
  return String(etag || '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
}

async function readBlobJson(pathname) {
  const r = await get(pathname, { access: 'private', useCache: false });
  if (!r || r.statusCode !== 200) return null;
  const text = await new Response(r.stream).text();
  let etag = normalizeEtag(r.blob.etag);
  try {
    const h = await head(pathname);
    if (h && h.etag) etag = normalizeEtag(h.etag);
  } catch (e) { /* fall back to the get() etag */ }
  return { data: JSON.parse(text), etag };
}

async function writeBlobJson(pathname, data, etag) {
  const opts = { access: 'private', contentType: 'application/json', addRandomSuffix: false, cacheControlMaxAge: 60 };
  if (etag) opts.ifMatch = etag; else opts.allowOverwrite = true;
  return put(pathname, JSON.stringify(data, null, 2), opts);
}

async function getRequest(id) {
  if (!validId(id)) return null;
  const r = await readBlobJson(reqPath(id));
  return r ? r.data : null;
}

async function createRequest(record) {
  await put(reqPath(record.id), JSON.stringify(record, null, 2), {
    access: 'private', contentType: 'application/json', addRandomSuffix: false, cacheControlMaxAge: 60,
  });
  return record;
}

// Read-modify-write with ETag; retries on concurrent edits.
async function updateRequest(id, mutate) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await readBlobJson(reqPath(id));
    if (!cur) return null;
    const next = await mutate(cur.data);
    if (next === false) return cur.data; // no change
    next.updatedAt = now();
    try {
      await writeBlobJson(reqPath(id), next, cur.etag);
      return next;
    } catch (e) {
      if (e instanceof BlobPreconditionFailedError || /precondition/i.test(String(e && e.message))) continue;
      throw e;
    }
  }
  throw new Error('Could not save (too many concurrent edits). Try again.');
}

async function listRequests() {
  const paths = [];
  let cursor;
  do {
    const page = await list({ prefix: REQ_PREFIX, cursor, limit: 1000 });
    page.blobs.forEach((b) => paths.push(b.pathname));
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  const out = await Promise.all(paths.map((p) => readBlobJson(p).then((r) => r && r.data).catch(() => null)));
  return out.filter(Boolean).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

// Trash older than TRASH_DAYS is deleted for good whenever Susan's list is read.
async function purgeExpiredTrash(items) {
  const cutoff = Date.now() - TRASH_DAYS * 86400 * 1000;
  const keep = [];
  let purged = 0;
  for (const r of items) {
    if (r.trashed && r.trashedAt && Date.parse(r.trashedAt) < cutoff) {
      try { await deleteRequest(r.id); purged++; continue; } catch (e) { /* keep it, try next time */ }
    }
    keep.push(r);
  }
  return { items: keep, purged };
}

async function deleteRequest(id) {
  const rec = await getRequest(id);
  const toDelete = [reqPath(id)];
  if (rec && Array.isArray(rec.attachments)) rec.attachments.forEach((a) => a.pathname && toDelete.push(a.pathname));
  await del(toDelete);
  return { deleted: toDelete.length };
}

// ---------- attachments ----------
function cleanFileName(name) {
  const base = String(name || 'file').split(/[\\/]/).pop().normalize('NFKD').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, '-');
  return (base || 'file').slice(-90);
}
function extOf(name) { const m = /\.([a-z0-9]+)$/i.exec(name || ''); return m ? m[1].toLowerCase() : ''; }

// Upload tokens: the upload endpoint returns a signed handle; requests/actions accept
// only handles signed by us, so a client can't attach arbitrary store paths.
function signUpload(meta) {
  const payload = b64u(JSON.stringify(meta));
  const sig = b64u(crypto.createHmac('sha256', 'upload|' + process.env.SESSION_SECRET).update(payload).digest());
  return payload + '.' + sig;
}
function verifyUploads(handles) {
  if (!Array.isArray(handles)) return [];
  if (handles.length > MAX_FILES) throw Object.assign(new Error(`Up to ${MAX_FILES} files at a time.`), { code: 400 });
  return handles.map((h) => {
    const [payload, sig] = String(h).split('.');
    const want = b64u(crypto.createHmac('sha256', 'upload|' + process.env.SESSION_SECRET).update(payload || '').digest());
    if (!payload || !safeEqual(sig || '', want)) throw Object.assign(new Error('Bad attachment.'), { code: 400 });
    const meta = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!String(meta.pathname || '').startsWith(UPLOAD_PREFIX)) throw Object.assign(new Error('Bad attachment.'), { code: 400 });
    return meta;
  });
}

// Short-lived signed download links (for the bot; Susan's browser uses her session).
function signDownload(id, pathname, ttlSec = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = b64u(crypto.createHmac('sha256', 'dl|' + process.env.PORTAL_BOT_TOKEN).update(`${id}|${pathname}|${exp}`).digest());
  return { exp, sig };
}
function verifyDownload(id, pathname, exp, sig) {
  if (!process.env.PORTAL_BOT_TOKEN || !exp || Number(exp) < Date.now() / 1000) return false;
  const want = b64u(crypto.createHmac('sha256', 'dl|' + process.env.PORTAL_BOT_TOKEN).update(`${id}|${pathname}|${exp}`).digest());
  return safeEqual(String(sig || ''), want);
}

// ---------- routine webhook ----------
async function notifyRoutine(type, requestId) {
  const secret = process.env.ROUTINE_WEBHOOK_SECRET;
  const at = now();
  if (!secret) return { ok: false, status: 0, at, error: 'ROUTINE_WEBHOOK_SECRET not set' };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ type, requestId }),
      signal: ctl.signal,
    });
    return { ok: r.ok, status: r.status, at };
  } catch (e) {
    return { ok: false, status: 0, at, error: String(e && e.name === 'AbortError' ? 'timeout' : e.message || e) };
  } finally { clearTimeout(t); }
}

// Record the notify result on the request (best effort).
async function recordNotify(id, type, result) {
  try {
    await updateRequest(id, (r) => {
      r.lastNotify = { type, ...result };
      if (!result.ok) r.history.push({ at: result.at, by: 'system', type: 'notify_failed', text: `Automatic notification failed (${result.status || result.error}).` });
      return r;
    });
  } catch (e) { /* ignore */ }
}

// ---------- public shapes ----------
function publicRequest(r) {
  // What Susan's browser sees (no internal fields beyond what she needs).
  return {
    id: r.id, title: r.title, description: r.description, status: r.status, statusLabel: STATUSES[r.status] || r.status,
    createdAt: r.createdAt, updatedAt: r.updatedAt, previewUrl: r.previewUrl || null, note: r.note || null,
    attachments: (r.attachments || []).map((a) => ({ name: a.name, size: a.size, contentType: a.contentType, at: a.at, by: a.by,
      url: `/api/portal/file?id=${encodeURIComponent(r.id)}&p=${encodeURIComponent(a.pathname)}` })),
    history: r.history || [],
    approval: r.approval || null, liveAt: r.liveAt || null,
    trashed: Boolean(r.trashed), trashedAt: r.trashedAt || null,
    notifyOk: r.lastNotify ? r.lastNotify.ok : null,
  };
}

function botRequest(r, origin) {
  return {
    ...r,
    statusLabel: STATUSES[r.status] || r.status,
    attachments: (r.attachments || []).map((a) => {
      const { exp, sig } = signDownload(r.id, a.pathname);
      return { ...a, downloadUrl: `${origin}/api/portal/file?id=${encodeURIComponent(r.id)}&p=${encodeURIComponent(a.pathname)}&exp=${exp}&sig=${sig}` };
    }),
  };
}

function originOf(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'create-found.org';
  return `https://${host}`;
}

module.exports = {
  STATUSES, TRASH_DAYS, MAX_FILE_BYTES, MAX_FILES, ALLOWED_EXT, UPLOAD_PREFIX, RL_PREFIX, COOKIE,
  now, sha256hex, safeEqual, send, readRaw, readJson, clientIp,
  portalConfigured, makeSessionCookie, clearSessionCookie, getSession, requireSession, requireBot, sameOriginWrite,
  validId, newId, getRequest, createRequest, updateRequest, listRequests, purgeExpiredTrash, deleteRequest, readBlobJson, writeBlobJson,
  cleanFileName, extOf, signUpload, verifyUploads, verifyDownload,
  notifyRoutine, recordNotify, publicRequest, botRequest, originOf,
};
