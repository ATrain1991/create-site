// POST /api/portal/action   (Susan's session)
//   {requestId, type:"approve"}                         only when status is ready  -> approved (+ approval record)
//   {requestId, type:"changes", text, attachments?}     only when status is ready  -> submitted
//   {requestId, type:"reply",   text, attachments?}     only when status is needs_info -> submitted
// Each one POSTs {type, requestId} to the assistant routine webhook.
const P = require('../_lib/portal');

module.exports = async function handler(req, res) {
  try {
    if (req.method !== 'POST') return P.send(res, 405, { error: 'POST only' });
    if (!P.requireSession(req, res, { write: true })) return;
    const body = await P.readJson(req);
    const id = String(body.requestId || '');
    const type = String(body.type || '');
    if (!P.validId(id)) return P.send(res, 400, { error: 'Unknown request.' });
    if (!['approve', 'changes', 'reply'].includes(type)) return P.send(res, 400, { error: 'Unknown action.' });
    const text = String(body.text || '').trim().slice(0, 8000);
    const files = type === 'approve' ? [] : P.verifyUploads(body.attachments || []);
    if (type !== 'approve' && !text && !files.length) return P.send(res, 400, { error: 'Please write a short message first.' });

    let conflict = null;
    const updated = await P.updateRequest(id, (r) => {
      const at = P.now();
      if (type === 'approve') {
        if (r.status !== 'ready') { conflict = 'This request isn’t waiting for approval right now.'; return false; }
        if (!r.previewUrl) { conflict = 'There’s no preview to approve yet.'; return false; }
        r.status = 'approved';
        r.approval = { approvedAt: at, by: 'susan', previewUrl: r.previewUrl, commit: r.commit || null,
          userAgent: String(req.headers['user-agent'] || '').slice(0, 200) };
        r.history.push({ at, by: 'susan', type: 'approve', text: 'Approved — go live.' });
        return r;
      }
      if (type === 'changes' && r.status !== 'ready') { conflict = 'This request isn’t waiting for review right now.'; return false; }
      if (type === 'reply' && r.status !== 'needs_info') { conflict = 'This request isn’t waiting for an answer right now.'; return false; }
      r.status = 'submitted';
      r.approval = null;
      r.attachments = (r.attachments || []).concat(files.map((f) => ({ ...f, at, by: 'susan' })));
      r.history.push({ at, by: 'susan', type, text, files: files.map((f) => f.name) });
      return r;
    });
    if (!updated) return P.send(res, 404, { error: 'Request not found.' });
    if (conflict) return P.send(res, 409, { error: conflict, request: P.publicRequest(updated) });
    const n = await P.notifyRoutine(type, id);
    await P.recordNotify(id, type, n);
    const saved = await P.getRequest(id);
    return P.send(res, 200, { ok: true, request: P.publicRequest(saved || updated), notified: n.ok });
  } catch (e) {
    return P.send(res, e.code && e.code < 600 ? e.code : 500, { error: e.code ? e.message : 'Something went wrong. Please try again.' });
  }
};
