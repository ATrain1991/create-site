// POST /api/portal/login   {password}  -> sets the 30-day httpOnly session cookie
// POST /api/portal/login   {action:"logout"} -> clears it
// Failed logins: ~1s delay each, and max 8 failures per IP per 15 minutes (429 after).
const P = require('../_lib/portal');

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readBody(req) {
  const ct = String(req.headers['content-type'] || '');
  if (ct.includes('application/x-www-form-urlencoded')) {
    const raw = await P.readRaw(req, 8 * 1024);
    return Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
  }
  return P.readJson(req, 8 * 1024);
}

async function getFails(key) {
  try { const r = await P.readBlobJson(P.RL_PREFIX + key + '.json'); return r ? r.data : null; } catch (e) { return null; }
}
async function setFails(key, data) {
  try { await P.writeBlobJson(P.RL_PREFIX + key + '.json', data); } catch (e) { /* best effort */ }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return P.send(res, 405, { error: 'POST only' });
  if (!P.portalConfigured()) return P.send(res, 503, { error: 'The portal is not set up yet. Please contact Alex.' });
  let body;
  try { body = await readBody(req); } catch (e) { return P.send(res, e.code || 400, { error: 'Bad request' }); }
  const isForm = String(req.headers['content-type'] || '').includes('form-urlencoded');

  if (body.action === 'logout') {
    if (isForm || P.sameOriginWrite(req)) {
      if (isForm) { res.statusCode = 303; res.setHeader('Set-Cookie', P.clearSessionCookie()); res.setHeader('Location', '/admin'); return res.end(); }
      return P.send(res, 200, { ok: true }, { 'Set-Cookie': P.clearSessionCookie() });
    }
    return P.send(res, 403, { error: 'Blocked' });
  }

  const key = P.sha256hex('login|' + P.clientIp(req)).slice(0, 32);
  const rec = await getFails(key);
  const fresh = rec && Date.now() - rec.first < WINDOW_MS ? rec : null;
  if (fresh && fresh.count >= MAX_FAILS) {
    const wait = Math.ceil((fresh.first + WINDOW_MS - Date.now()) / 60000);
    return P.send(res, 429, { error: `Too many tries. Please wait about ${wait} minute${wait === 1 ? '' : 's'} and try again.` });
  }

  const password = String(body.password || '');
  if (!password || !P.safeEqual(password, process.env.ADMIN_PASSWORD)) {
    await setFails(key, fresh ? { first: fresh.first, count: fresh.count + 1 } : { first: Date.now(), count: 1 });
    await sleep(1000);
    if (isForm) { res.statusCode = 303; res.setHeader('Location', '/admin?login=failed'); return res.end(); }
    return P.send(res, 401, { error: 'That password didn’t work. Please try again.' });
  }

  if (fresh) await setFails(key, { first: 0, count: 0 });
  if (isForm) {
    res.statusCode = 303; res.setHeader('Set-Cookie', P.makeSessionCookie()); res.setHeader('Location', '/admin');
    res.setHeader('Cache-Control', 'no-store'); return res.end();
  }
  return P.send(res, 200, { ok: true }, { 'Set-Cookie': P.makeSessionCookie() });
};
