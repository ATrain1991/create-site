// GET  /api/portal/requests          -> Susan's requests (session)
// POST /api/portal/requests          {title, description, attachments:[handles]} -> new request
const P = require('../_lib/portal');

module.exports = async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      if (!P.requireSession(req, res)) return;
      const { items, purged } = await P.purgeExpiredTrash(await P.listRequests());
      return P.send(res, 200, { requests: items.map(P.publicRequest), statuses: P.STATUSES, trashDays: P.TRASH_DAYS, purged });
    }
    if (req.method !== 'POST') return P.send(res, 405, { error: 'GET or POST' });
    if (!P.requireSession(req, res, { write: true })) return;
    const body = await P.readJson(req);
    const title = String(body.title || '').trim().slice(0, 140);
    const description = String(body.description || '').trim().slice(0, 8000);
    if (!title) return P.send(res, 400, { error: 'Please add a short title.' });
    if (!description) return P.send(res, 400, { error: 'Please describe what you’d like changed.' });
    const files = P.verifyUploads(body.attachments || []);
    const at = P.now();
    const id = P.newId();
    const record = {
      id, title, description, status: 'submitted', createdAt: at, updatedAt: at,
      branch: `portal-${id}`, previewUrl: null, note: null, commit: null,
      attachments: files.map((f) => ({ ...f, at, by: 'susan' })),
      history: [{ at, by: 'susan', type: 'new', text: description, files: files.map((f) => f.name) }],
      approval: null, liveAt: null, lastNotify: null, trashed: false, trashedAt: null,
    };
    await P.createRequest(record);
    const n = await P.notifyRoutine('new', id);
    await P.recordNotify(id, 'new', n);
    const saved = await P.getRequest(id);
    return P.send(res, 200, { ok: true, request: P.publicRequest(saved || record), notified: n.ok });
  } catch (e) {
    return P.send(res, e.code && e.code < 600 ? e.code : 500, { error: e.code ? e.message : 'Something went wrong. Please try again.' });
  }
};
