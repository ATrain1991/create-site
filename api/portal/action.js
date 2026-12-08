// POST /api/portal/action   (Susan's session)
//   {requestId, type:"approve"}                         only when status is ready  -> approved (+ approval record)
//   {requestId, type:"changes", text, attachments?}     only when status is ready  -> submitted
//   {requestId, type:"reply",   text, attachments?}     only when status is needs_info -> submitted
//   {requestId, type:"trash"}                           soft delete (keeps status; not allowed while "approved")
//   {requestId, type:"restore"}                         undo trash (status exactly as before)
//   {requestId, type:"purge"}                           delete forever (only when already in the trash; no webhook)
// approve/changes/reply/trash/restore POST {type, requestId, by} to the assistant routine webhook (by = signed-in name).
// Every action is added to the record's activity log {action, by, at}; delete forever goes to the 'deleted forever' log.
// Anything except restore/purge on a trashed request is rejected with 409.
const P = require('../_lib/portal');

module.exports = async function handler(req, res) {
  try {
    if (req.method !== 'POST') return P.send(res, 405, { error: 'POST only' });
    const sess = P.requireSession(req, res, { write: true }); if (!sess) return;
    const by = sess.n;
    const body = await P.readJson(req);
    const id = String(body.requestId || '');
    const type = String(body.type || '');
    if (!P.validId(id)) return P.send(res, 400, { error: 'Unknown request.' });
    if (!['approve', 'changes', 'reply', 'trash', 'restore', 'purge'].includes(type)) return P.send(res, 400, { error: 'Unknown action.' });

    if (type === 'purge') {
      const rec = await P.getRequest(id);
      if (!rec) return P.send(res, 404, { error: 'Request not found.' });
      if (!rec.trashed) return P.send(res, 409, { error: 'Only requests in the trash can be deleted forever.', request: P.publicRequest(rec) });
      const out = await P.deleteRequest(id, rec, by);
      return P.send(res, 200, { ok: true, purged: id, deletedEntry: out.logEntry });
    }

    const text = String(body.text || '').trim().slice(0, 8000);
    const needsText = type === 'changes' || type === 'reply';
    const files = needsText ? P.verifyUploads(body.attachments || []) : [];
    if (files.length) await P.commitFiles(files);
    if (needsText && !text && !files.length) return P.send(res, 400, { error: 'Please write a short message first.' });

    let conflict = null;
    const updated = await P.updateRequest(id, (r) => {
      const at = P.now();
      if (type === 'restore') {
        if (!r.trashed) { conflict = 'This request isn’t in the trash.'; return false; }
        r.trashed = false; r.trashedAt = null; r.trashedBy = null;
        r.history.push({ at, by: 'susan', name: by, type: 'restore', text: 'Restored from the trash.' });
        P.addActivity(r, 'restored', by, at);
        return r;
      }
      if (r.trashed) { conflict = 'This request is in the trash. Restore it first.'; return false; }
      if (type === 'trash') {
        if (r.status === 'approved') { conflict = 'This one was just approved and is going live, so it can’t be deleted right now.'; return false; }
        r.trashed = true; r.trashedAt = at; r.trashedBy = by;
        r.history.push({ at, by: 'susan', name: by, type: 'trash', text: 'Moved to the trash.' });
        P.addActivity(r, 'trashed', by, at);
        return r;
      }
      if (type === 'approve') {
        if (r.status !== 'ready') { conflict = 'This request isn’t waiting for approval right now.'; return false; }
        if (!r.previewUrl) { conflict = 'There’s no preview to approve yet.'; return false; }
        r.status = 'approved';
        r.approval = { approvedAt: at, by: 'susan', name: by, previewUrl: r.previewUrl, commit: r.commit || null,
          userAgent: String(req.headers['user-agent'] || '').slice(0, 200) };
        r.history.push({ at, by: 'susan', name: by, type: 'approve', text: 'Approved — go live.' });
        P.addActivity(r, 'approved', by, at);
        return r;
      }
      if (type === 'changes' && r.status !== 'ready') { conflict = 'This request isn’t waiting for review right now.'; return false; }
      if (type === 'reply' && r.status !== 'needs_info') { conflict = 'This request isn’t waiting for an answer right now.'; return false; }
      r.status = 'submitted';
      r.approval = null;
      r.attachments = (r.attachments || []).concat(files.map((f) => ({ ...f, at, by: 'susan', name_by: by })));
      r.history.push({ at, by: 'susan', name: by, type, text, files: files.map((f) => f.name) });
      P.addActivity(r, type === 'changes' ? 'changes requested' : 'replied', by, at);
      return r;
    });
    if (!updated) return P.send(res, 404, { error: 'Request not found.' });
    if (conflict) return P.send(res, 409, { error: conflict, request: P.publicRequest(updated) });
    const event = type === 'trash' ? 'trashed' : type === 'restore' ? 'restored' : type;
    const n = await P.notifyRoutine(event, id, by);
    const saved = await P.recordNotify(id, event, n);
    return P.send(res, 200, { ok: true, request: P.publicRequest(saved || updated), notified: n.ok });
  } catch (e) {
    return P.send(res, e.code && e.code < 600 ? e.code : 500, { error: e.code ? e.message : 'Something went wrong. Please try again.' });
  }
};
