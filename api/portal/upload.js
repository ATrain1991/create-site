// POST /api/portal/upload?name=<file name>   (raw file bytes as the body; Susan's session)
// Stages the file in Redis (24h TTL until it's attached to a request) and returns a signed handle
// to pass to /api/portal/requests or /api/portal/action as `attachments: [handle, ...]`.
// Refused with 507 when stored files would pass ~200 MB (free plan holds 256 MB). 1 Redis command.
const crypto = require('crypto');
const P = require('../_lib/portal');

module.exports = async function handler(req, res) {
  try {
    if (req.method !== 'POST') return P.send(res, 405, { error: 'POST only' });
    if (!P.requireSession(req, res, { write: true })) return;
    const url = new URL(req.url, 'http://x');
    const name = P.cleanFileName(url.searchParams.get('name'));
    const ext = P.extOf(name);
    const contentType = P.ALLOWED_EXT[ext];
    if (!contentType) return P.send(res, 400, { error: 'That file type isn’t allowed. Please use PDF, Word (DOC/DOCX) or an image.' });
    let buf;
    try { buf = await P.readRaw(req, P.MAX_FILE_BYTES); }
    catch (e) { return P.send(res, 413, { error: 'That file is too big (4 MB max). Please email it to Alex instead.' }); }
    if (!buf.length) return P.send(res, 400, { error: 'That file is empty.' });
    const pathname = `${P.UPLOAD_PREFIX}${new Date().toISOString().slice(0, 10)}/${crypto.randomBytes(9).toString('base64url')}/${name}`;
    const storedBytes = await P.stageFile(pathname, buf);
    if (!storedBytes) {
      return P.send(res, 507, { error: 'The file storage is almost full, so new files can’t be added right now. Please send this file to Alex by email, or delete old requests with big files (Trash → Delete forever).' });
    }
    const meta = { pathname, name, size: buf.length, contentType, storedBytes };
    return P.send(res, 200, { ok: true, handle: P.signUpload(meta), name, size: buf.length });
  } catch (e) {
    return P.send(res, e.code && e.code < 600 ? e.code : 500, { error: e.code ? e.message : 'Upload failed. Please try again.' });
  }
};
