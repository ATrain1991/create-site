// Assistant (routine) API. Auth: Authorization: Bearer $PORTAL_BOT_TOKEN
//   GET    /api/portal/bot                 -> {requests:[summary...]}  (trashed ones are hidden; add ?includeTrashed=1)
//   GET    /api/portal/bot?id=<id>         -> {request: full record, attachments with 1-hour downloadUrl}
//   POST   /api/portal/bot  {id, status?, previewUrl?, note?, branch?, commit?, liveCommit?}
//   DELETE /api/portal/bot?id=<id>         -> delete the request JSON and its attachments
// Bot writes are logged in history/activity as "Site bot".
// Rules: writes to a trashed request are rejected with 409. The bot can't set "approved" (only Susan can); "ready" needs a previewUrl and clears any old
// approval; "live" needs a recorded approval; "needs_info" needs a note (the question for Susan).
const P = require('../_lib/portal');

const BOT_STATUSES = ['submitted', 'working', 'ready', 'needs_info', 'live', 'problem'];

module.exports = async function handler(req, res) {
  try {
    if (!P.requireBot(req, res)) return;
    const url = new URL(req.url, 'http://x');
    const qid = url.searchParams.get('id');

    if (req.method === 'GET') {
      if (qid) {
        const r = await P.getRequest(qid);
        if (!r) return P.send(res, 404, { error: 'not found' });
        return P.send(res, 200, { request: P.botRequest(r, P.originOf(req)) });
      }
      const all = await P.listRequests();
      const withTrash = url.searchParams.get('includeTrashed') === '1';
      const items = withTrash ? all : all.filter((r) => !r.trashed);
      return P.send(res, 200, {
        statuses: P.STATUSES,
        requests: items.map((r) => ({ id: r.id, title: r.title, status: r.status, statusLabel: P.STATUSES[r.status],
          createdAt: r.createdAt, updatedAt: r.updatedAt, branch: r.branch, previewUrl: r.previewUrl,
          trashed: Boolean(r.trashed), trashedAt: r.trashedAt || null,
          approvedAt: r.approval ? r.approval.approvedAt : null, attachments: (r.attachments || []).length })),
      });
    }

    if (req.method === 'DELETE') {
      if (!P.validId(qid)) return P.send(res, 400, { error: 'id required' });
      const out = await P.deleteRequest(qid, null, P.BOT_NAME);
      return P.send(res, 200, { ok: true, ...out });
    }

    if (req.method !== 'POST') return P.send(res, 405, { error: 'GET, POST or DELETE' });
    const body = await P.readJson(req);
    const id = String(body.id || body.requestId || '');
    if (!P.validId(id)) return P.send(res, 400, { error: 'id required' });
    if (body.status !== undefined && !BOT_STATUSES.includes(body.status)) {
      return P.send(res, 400, { error: `status must be one of ${BOT_STATUSES.join(', ')} (only Susan can approve)` });
    }
    if (body.previewUrl !== undefined && body.previewUrl !== null && !/^https:\/\/\S+$/.test(String(body.previewUrl))) {
      return P.send(res, 400, { error: 'previewUrl must be an https URL' });
    }
    let err = null;
    const updated = await P.updateRequest(id, (r) => {
      if (r.trashed) { err = 'request is in the trash: no changes allowed (Susan must restore it first)'; return false; }
      const at = P.now();
      const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 4000) : undefined;
      if (body.previewUrl !== undefined) r.previewUrl = body.previewUrl || null;
      if (body.branch !== undefined) r.branch = String(body.branch).slice(0, 120);
      if (body.commit !== undefined) r.commit = String(body.commit).slice(0, 64);
      const s = body.status;
      if (s === 'ready' && !r.previewUrl) { err = 'set previewUrl before (or with) status ready'; return false; }
      if (s === 'needs_info' && !note) { err = 'needs_info requires a note (the question for Susan)'; return false; }
      if (s === 'live' && !(r.approval && r.approval.approvedAt)) { err = 'cannot set live: no approval recorded'; return false; }
      if (s && s !== r.status) {
        if (s === 'ready') { r.approval = null; r.readyAt = at; }
        if (s === 'live') { r.liveAt = at; if (body.liveCommit) r.liveCommit = String(body.liveCommit).slice(0, 64); }
        r.history.push({ at, by: 'system', name: P.BOT_NAME, type: 'status', text: `Status: ${P.STATUSES[s]}`, status: s });
        P.addActivity(r, `status: ${P.STATUSES[s]}`, P.BOT_NAME, at);
        r.status = s;
      }
      if (note !== undefined) {
        r.note = note || null;
        if (note) { r.history.push({ at, by: 'assistant', name: P.BOT_NAME, type: 'note', text: note }); P.addActivity(r, 'note added', P.BOT_NAME, at); }
      }
      return r;
    });
    if (!updated) return P.send(res, 404, { error: 'not found' });
    if (err) return P.send(res, 409, { error: err });
    return P.send(res, 200, { ok: true, request: P.botRequest(updated, P.originOf(req)) });
  } catch (e) {
    return P.send(res, e.code && e.code < 600 ? e.code : 500, { error: e.message || 'error' });
  }
};
