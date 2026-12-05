// GET /api/portal/file?id=<requestId>&p=<pathname>[&exp=&sig=]
// Streams a private attachment. Auth: Susan's session, the bot bearer token, or a signed link (exp+sig).
const { get } = require('@vercel/blob');
const P = require('../_lib/portal');

module.exports = async function handler(req, res) {
  try {
    const url = new URL(req.url, 'http://x');
    const id = url.searchParams.get('id') || '';
    const p = url.searchParams.get('p') || '';
    const signed = url.searchParams.get('sig') && P.verifyDownload(id, p, url.searchParams.get('exp'), url.searchParams.get('sig'));
    const bot = /^Bearer /.test(String(req.headers.authorization || '')) && process.env.PORTAL_BOT_TOKEN &&
      P.safeEqual(String(req.headers.authorization).slice(7).trim(), process.env.PORTAL_BOT_TOKEN);
    if (!signed && !bot && !P.getSession(req)) return P.send(res, 401, { error: 'Please sign in again.' });
    const rec = await P.getRequest(id);
    const att = rec && (rec.attachments || []).find((a) => a.pathname === p);
    if (!att) return P.send(res, 404, { error: 'File not found.' });
    const r = await get(att.pathname, { access: 'private' });
    if (!r || r.statusCode !== 200) return P.send(res, 404, { error: 'File not found.' });
    res.statusCode = 200;
    res.setHeader('Content-Type', att.contentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${att.name.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const buf = Buffer.from(await new Response(r.stream).arrayBuffer());
    res.end(buf);
  } catch (e) {
    return P.send(res, 500, { error: 'Could not load the file.' });
  }
};
