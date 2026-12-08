// Shared helpers for Susan's change-request portal (/admin).
// Storage: Upstash Redis (free plan) via the Vercel Marketplace integration.
//   env: KV_REST_API_URL + KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
// Built to use as few Redis commands as possible (the free plan allows 500K commands/month).
// See docs/request-portal.md for the layout, statuses and bot API.
const crypto = require('crypto');
const { Redis } = require('@upstash/redis');

const K = {
  reqs: 'portal:reqs',            // HASH  id -> request JSON (one HGETALL lists everything)
  file: (p) => `portal:file:${p}`,// STRING base64 of one attachment (staged with a 24h TTL until attached)
  bytes: 'portal:bytes',          // STRING total base64 bytes of attached files (quota guard)
  rl: (h) => `portal:rl:${h}`,    // STRING failed-login counter with 15 min TTL
  purge: 'portal:purge-lock',     // STRING set NX for 24h: trash auto-purge runs at most once a day
  deleted: 'portal:deleted',      // LIST  newest-first log of 'deleted forever' entries {id,title,by,at}, capped at 100
};
const DELETED_LOG_MAX = 100;
const BOT_NAME = 'Site bot';
const PURGE_NAME = 'Auto-delete (30 days in trash)';
const UPLOAD_PREFIX = 'portal/uploads/';
const STORAGE_LIMIT_BYTES = 200 * 1024 * 1024; // free plan holds 256 MB; stop well before
const STAGE_TTL_SEC = 86400;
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

const MAX_FILE_BYTES = 4 * 1024 * 1024; // Vercel function body limit is 4.5 MB (base64 ~5.4 MB < Upstash 10 MB request cap)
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
function redisEnv() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}
function storageConfigured() { return Boolean(redisEnv()); }
function portalConfigured() {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.SESSION_SECRET && storageConfigured());
}
let _redis = null;
function redis() {
  if (!_redis) {
    const e = redisEnv();
    if (!e) throw Object.assign(new Error('Storage is not configured.'), { code: 503 });
    // Plain strings in and out (we store JSON / base64 ourselves).
    _redis = new Redis({ url: e.url, token: e.token, automaticDeserialization: false, responseEncoding: false, retry: { retries: 2 } });
  }
  return _redis;
}

// ---------- sessions (must match middleware.js) ----------
function sessionKeyMaterial() {
  // Changing ADMIN_PASSWORD or SESSION_SECRET signs everyone out.
  return process.env.SESSION_SECRET + '|' + sha256hex(process.env.ADMIN_PASSWORD || '');
}
function signPayload(payloadB64) {
  return b64u(crypto.createHmac('sha256', sessionKeyMaterial()).update(payloadB64).digest());
}
// Display name typed at sign-in: trimmed, no control characters, single spaces, max 60 chars.
// (Always HTML-escaped when shown.)
function cleanName(v) {
  return String(v == null ? '' : v).normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 60).trim();
}
// The name lives inside the signed session cookie (n), so it can't be changed without re-signing.
function makeSessionCookie(name) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + SESSION_DAYS * 86400;
  const payload = b64u(JSON.stringify({ u: 'susan', n: cleanName(name), iat, exp }));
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
    data.n = cleanName(data.n) || null; // sessions from before names existed have none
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
  if (write && !s.n) { send(res, 428, { error: 'Please enter your name first.', needName: true }); return null; }
  return s;
}

// Activity log entry on a record: {action, by, at}. Legacy records get the array on first write.
function addActivity(r, action, by, at) {
  if (!Array.isArray(r.activity)) r.activity = [];
  r.activity.push({ action, by: by || 'Unknown', at: at || now() });
  if (r.activity.length > 200) r.activity = r.activity.slice(-200);
  return r;
}

function requireBot(req, res) {
  const token = process.env.PORTAL_BOT_TOKEN;
  if (!token || !storageConfigured()) { send(res, 503, { error: 'bot API not configured' }); return false; }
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

// Compare-and-set on the record's version field `v` (replaces the old Blob ETag/ifMatch logic).
// Returns 1 = saved, 0 = version changed underneath us (retry), -1 = record missing.
const CAS_LUA = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if not cur then return -1 end
local v = cjson.decode(cur)['v'] or 0
if tostring(v) ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
return 1`;

const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };

async function getRequest(id) {
  if (!validId(id)) return null;
  return parse(await redis().hget(K.reqs, id));
}

async function createRequest(record) {
  record.v = 1;
  const ok = await redis().hsetnx(K.reqs, record.id, JSON.stringify(record));
  if (!ok) throw new Error('Duplicate request id, please try again.');
  return record;
}

// Read-modify-write with a version check: 2 commands (HGET + EVAL) per save.
async function updateRequest(id, mutate) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await getRequest(id);
    if (!cur) return null;
    const prevV = cur.v || 0;
    const next = await mutate(JSON.parse(JSON.stringify(cur)));
    if (next === false) return cur; // no change
    next.updatedAt = now();
    next.v = prevV + 1;
    const r = await redis().eval(CAS_LUA, [K.reqs], [id, String(prevV), JSON.stringify(next)]);
    if (Number(r) === 1) return next;
    if (Number(r) === -1) return null;
  }
  throw new Error('Could not save (too many concurrent edits). Try again.');
}

function sortRecords(arr) {
  return arr.filter(Boolean).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
function hashToRecords(h) {
  if (!h) return [];
  if (Array.isArray(h)) { const o = {}; for (let i = 0; i < h.length; i += 2) o[h[i]] = h[i + 1]; h = o; }
  return sortRecords(Object.values(h).map((v) => (typeof v === 'string' ? parse(v) : v)));
}

// All requests in ONE command (HGETALL).
async function listRequests() {
  return hashToRecords(await redis().hgetall(K.reqs));
}

// Susan's list: HGETALL + a once-a-day purge lock, in one round trip (2 commands).
// Trash older than TRASH_DAYS is deleted for good only when the daily lock is won.
async function listRequestsWithDailyPurge() {
  const pl = redis().pipeline();
  pl.hgetall(K.reqs);
  pl.set(K.purge, now(), { nx: true, ex: 86400 });
  pl.lrange(K.deleted, 0, DELETED_LOG_MAX - 1);
  const [h, lock, dl] = await pl.exec();
  let deleted = (dl || []).map((x) => (typeof x === 'string' ? parse(x) : x)).filter(Boolean);
  let items = hashToRecords(h);
  let purged = 0;
  if (lock === 'OK') {
    const cutoff = Date.now() - TRASH_DAYS * 86400 * 1000;
    const keep = [];
    for (const r of items) {
      if (r.trashed && r.trashedAt && Date.parse(r.trashedAt) < cutoff) {
        try { const out = await deleteRequest(r.id, r, PURGE_NAME); deleted.unshift(out.logEntry); purged++; continue; } catch (e) { /* keep; retry tomorrow */ }
      }
      keep.push(r);
    }
    items = keep;
  }
  return { items, purged, deleted: deleted.slice(0, DELETED_LOG_MAX) };
}

// Removes the record and its attachments, gives their bytes back to the quota, and adds a
// {id,title,by,at} entry to the capped 'deleted forever' log, all in 1 transaction (1 round trip).
async function deleteRequest(id, known, by) {
  const rec = known || await getRequest(id);
  const atts = (rec && Array.isArray(rec.attachments)) ? rec.attachments.filter((a) => a.pathname) : [];
  const stored = atts.reduce((n, a) => n + (a.storedBytes || 0), 0);
  const tx = redis().multi();
  tx.hdel(K.reqs, id);
  if (atts.length) tx.del(...atts.map((a) => K.file(a.pathname)));
  if (stored) tx.decrby(K.bytes, stored);
  const logEntry = { id, title: rec ? rec.title : null, by: by || 'Unknown', at: now(), createdBy: rec ? (rec.createdBy || null) : null };
  if (rec) { tx.lpush(K.deleted, JSON.stringify(logEntry)); tx.ltrim(K.deleted, 0, DELETED_LOG_MAX - 1); }
  await tx.exec();
  return { deleted: 1 + atts.length, logEntry };
}

// ---------- attachment storage ----------
// Stage an upload: refused if attached files + this one would pass STORAGE_LIMIT_BYTES. 1 command.
const STAGE_LUA = `
local used = tonumber(redis.call('GET', KEYS[2]) or '0')
if used + string.len(ARGV[1]) > tonumber(ARGV[2]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
return 1`;
async function stageFile(pathname, buf) {
  const b64 = buf.toString('base64');
  const ok = await redis().eval(STAGE_LUA, [K.file(pathname), K.bytes], [b64, String(STORAGE_LIMIT_BYTES), String(STAGE_TTL_SEC)]);
  return Number(ok) === 1 ? b64.length : 0;
}
// Attach staged files to a request: remove the TTL and count their bytes. 1 command.
const COMMIT_LUA = `
local total = 0
local missing = 0
for i = 2, #KEYS do
  local n = redis.call('STRLEN', KEYS[i])
  if n > 0 then redis.call('PERSIST', KEYS[i]); total = total + n else missing = missing + 1 end
end
if total > 0 then redis.call('INCRBY', KEYS[1], total) end
return missing`;
async function commitFiles(files) {
  if (!files.length) return files;
  const missing = await redis().eval(COMMIT_LUA, [K.bytes, ...files.map((f) => K.file(f.pathname))], []);
  if (Number(missing) > 0) throw Object.assign(new Error('An attached file expired. Please attach it again.'), { code: 400 });
  return files;
}
async function readFile(pathname) {
  const b64 = await redis().get(K.file(pathname));
  return b64 ? Buffer.from(b64, 'base64') : null;
}

// ---------- login rate limit ----------
async function getFailCount(key) { return Number(await redis().get(K.rl(key))) || 0; }
async function addFail(key, windowSec) {
  const tx = redis().multi(); tx.incr(K.rl(key)); tx.expire(K.rl(key), windowSec, 'NX'); await tx.exec();
}
async function clearFails(key) { await redis().del(K.rl(key)); }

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
async function notifyRoutine(type, requestId, by) {
  const secret = process.env.ROUTINE_WEBHOOK_SECRET;
  const at = now();
  if (!secret) return { ok: false, status: 0, at, error: 'ROUTINE_WEBHOOK_SECRET not set' };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
      body: JSON.stringify(by ? { type, requestId, by } : { type, requestId }),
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
    return await updateRequest(id, (r) => {
      r.lastNotify = { type, ...result };
      if (!result.ok) r.history.push({ at: result.at, by: 'system', type: 'notify_failed', text: `Automatic notification failed (${result.status || result.error}).` });
      return r;
    });
  } catch (e) { return null; }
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
    createdBy: r.createdBy || 'Unknown', trashedBy: r.trashed ? (r.trashedBy || 'Unknown') : null,
    activity: Array.isArray(r.activity) ? r.activity : [],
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
  STATUSES, TRASH_DAYS, BOT_NAME, cleanName, addActivity, MAX_FILE_BYTES, MAX_FILES, ALLOWED_EXT, UPLOAD_PREFIX, STORAGE_LIMIT_BYTES, COOKIE,
  now, sha256hex, safeEqual, send, readRaw, readJson, clientIp,
  portalConfigured, makeSessionCookie, clearSessionCookie, getSession, requireSession, requireBot, sameOriginWrite,
  validId, newId, getRequest, createRequest, updateRequest, listRequests, listRequestsWithDailyPurge, deleteRequest,
  stageFile, commitFiles, readFile, getFailCount, addFail, clearFails, storageConfigured,
  cleanFileName, extOf, signUpload, verifyUploads, verifyDownload,
  notifyRoutine, recordNotify, publicRequest, botRequest, originOf,
};
