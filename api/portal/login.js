// POST /api/portal/login   {password, name}  -> sets the 30-day httpOnly session cookie (name signed inside it)
// POST /api/portal/login   {action:"setname", name}  (signed in, no name yet) -> re-issues the cookie with the name
// POST /api/portal/login   {action:"logout"} -> clears it
// Failed logins: ~1s delay each, and max 8 failures per IP per 15 minutes (429 after).
// Redis: 1 command per attempt (GET), +1 per failure (INCR+EXPIRE), +1 on success after failures (DEL).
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

  if (body.action === 'setname') {
    if (!P.sameOriginWrite(req)) return P.send(res, 403, { error: 'Blocked' });
    const s = P.getSession(req);
    if (!s) return P.send(res, 401, { error: 'Please sign in again.' });
    const nm = P.cleanName(body.name);
    if (!nm) return P.send(res, 400, { error: 'Please enter your name.' });
    return P.send(res, 200, { ok: true, name: nm }, { 'Set-Cookie': P.makeSessionCookie(nm) });
  }

  const name = P.cleanName(body.name);
  if (!name) {
    if (isForm) { res.statusCode = 303; res.setHeader('Location', '/admin?login=noname'); return res.end(); }
    return P.send(res, 400, { error: 'Please enter your name.' });
  }

  const key = P.sha256hex('login|' + P.clientIp(req)).slice(0, 32);
  let fails = 0;
  try { fails = await P.getFailCount(key); } catch (e) { /* storage down: still allow the password check */ }
  if (fails >= MAX_FAILS) {
    return P.send(res, 429, { error: 'Too many tries. Please wait about 15 minutes and try again.' });
  }

  const password = String(body.password || '');
  if (!password || !P.safeEqual(password, process.env.ADMIN_PASSWORD)) {
    try { await P.addFail(key, WINDOW_MS / 1000); } catch (e) { /* best effort */ }
    await sleep(1000);
    if (isForm) { res.statusCode = 303; res.setHeader('Location', '/admin?login=failed'); return res.end(); }
    return P.send(res, 401, { error: 'That password didn’t work. Please try again.' });
  }

  if (fails) { try { await P.clearFails(key); } catch (e) { /* ignore */ } }
  if (isForm) {
    res.statusCode = 303; res.setHeader('Set-Cookie', P.makeSessionCookie(name)); res.setHeader('Location', '/admin');
    res.setHeader('Cache-Control', 'no-store'); return res.end();
  }
  return P.send(res, 200, { ok: true }, { 'Set-Cookie': P.makeSessionCookie(name) });
};
