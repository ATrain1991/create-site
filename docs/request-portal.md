# Request portal (Susan's self-serve change requests)

Susan Plummer sends website change requests at **https://create-found.org/admin** (unlinked, `noindex`,
password-gated). An automated assistant routine does the edits on a preview branch. Susan reviews the
preview and clicks **Approve (go live)**, and the routine then merges to `main`. Susan can also **Delete** a request: it goes to a Trash tab, where she can **Restore** it or **Delete forever**. Alex decided that
Susan's approval goes live right away, with no second sign-off.

## Pieces

| Piece | Where |
|---|---|
| Portal UI (list, new request, review, approve) | `admin.html` (served at `/admin`) |
| Sign-in gate (fails closed) | `middleware.js` (matches `/admin`, `/admin.html`, `/admin/*`) |
| Susan's API (session cookie) | `api/portal/login.js`, `requests.js`, `upload.js`, `action.js`, `file.js` |
| Assistant API (bearer token) | `api/portal/bot.js` |
| Shared code | `api/_lib/portal.js` |
| Storage | Private Vercel Blob store **create-portal** (`store_jnT7euuTQw0J5j6e`), connected to the project as `BLOB_READ_WRITE_TOKEN` |

### Environment variables (Vercel project `create-site`, production + preview)

| Name | Purpose |
|---|---|
| `ADMIN_PASSWORD` | Susan's portal password. If it's missing, `/admin` returns 503 and every portal API returns 503 (fails closed). |
| `SESSION_SECRET` | HMAC key for the session cookie and upload handles. Changing it (or `ADMIN_PASSWORD`) signs everyone out. |
| `PORTAL_BOT_TOKEN` | Bearer token for the assistant API. Box copy: `/home/box/.secrets/create-portal-bot-token` (chmod 600). |
| `ROUTINE_WEBHOOK_SECRET` | Bearer the site sends to the routine webhook. |
| `BLOB_READ_WRITE_TOKEN` | Added automatically by the Blob store connection. |

Env var changes only take effect on the **next deployment**.

## Sign-in and security

- `/admin` with no valid session shows a sign-in form. It posts to `/api/portal/login`, which sets
  `__Host-cp_session`: httpOnly, Secure, SameSite=Lax, valid 30 days, signed with HMAC-SHA256 over
  `SESSION_SECRET` and the password hash.
- Each failed login waits about 1 s. After 8 failures from one IP in 15 minutes, logins from that IP
  get 429 until the window ends. Counters are kept in `portal/ratelimit/`.
- Cookie-authenticated writes must send the header `X-Portal: 1` and come from the same origin (CSRF guard).
- Uploads: PDF, DOC/DOCX, PNG/JPG/GIF/WEBP/HEIC, up to 4 MB each and 6 per message. The browser shrinks
  big photos before upload.

## Storage layout (private Blob)

```
portal/requests/<requestId>.json      one JSON document per request (source of truth)
portal/uploads/<yyyy-mm-dd>/<rand>/<file>   attachments (private; download via /api/portal/file)
portal/ratelimit/<hash>.json          failed-login counters
```

Request IDs look like `r20261205-k3x9m`: `r`, then the Chicago date, then 5 random characters.

### Request JSON

```jsonc
{
  "id": "r20261205-k3x9m",
  "title": "Update volunteer link",
  "description": "…",
  "status": "submitted",              // see Statuses
  "createdAt": "2026-12-05T22:10:21.304Z", "updatedAt": "…",   // ISO, UTC
  "branch": "portal-r20261205-k3x9m",
  "previewUrl": null,                  // set by the assistant
  "note": null,                        // current note from the assistant (shown on the card)
  "commit": null,                      // preview commit SHA (optional)
  "attachments": [ { "pathname": "portal/uploads/…/file.pdf", "name": "file.pdf", "size": 1234,
                     "contentType": "application/pdf", "at": "…", "by": "susan" } ],
  "history": [ { "at": "…", "by": "susan|assistant|system", "type": "new|changes|reply|approve|note|status|notify_failed",
                 "text": "…", "files": ["file.pdf"] } ],
  "approval": null,                    // set ONLY by Susan's authenticated Approve:
  // "approval": { "approvedAt": "…", "by": "susan", "previewUrl": "<preview she approved>", "commit": "…", "userAgent": "…" },
  "readyAt": "…", "liveAt": null, "liveCommit": null,
  "trashed": false, "trashedAt": null,   // soft delete flag; status is left exactly as it was
  "lastNotify": { "type": "new", "ok": true, "status": 200, "at": "…" }
}
```

## Statuses

| key | label Susan sees | who sets it | meaning |
|---|---|---|---|
| `submitted` | Submitted | Susan (new request, Request changes, reply) | Waiting for the assistant |
| `working` | Working on it | assistant | Building on the preview branch |
| `ready` | Ready for review | assistant (needs `previewUrl`) | Susan sees **Approve (go live)** and **Request changes**. Setting it clears any old approval. |
| `needs_info` | Needs info | assistant (needs `note` = the question) | Susan sees a reply box |
| `approved` | Approved | **Susan only** (Approve button) | Routine must merge to `main` and go live |
| `live` | Live | assistant (only if an approval is recorded) | On create-found.org |
| `problem` | Problem | assistant | Something failed. Put the details in `note` and tell Alex. |

### Trash (soft delete)

- **Delete** sets `trashed: true` and `trashedAt`. `status`, `previewUrl`, `note`, `approval` and everything else stay
  untouched, so **Restore** (`trashed: false`) puts the request back exactly as it was.
- Delete is refused (409) while `status == "approved"` because the request is going live. Delete forever is only
  allowed for requests already in the trash.
- **A trashed request is locked.** Approve, Request changes and reply return 409, and so do bot writes
  (`POST /api/portal/bot` returns 409 with "request is in the trash"). A request can't be approved or merged from the trash.
- **Delete forever** (Susan, from the Trash tab) deletes the JSON record and all its attachment blobs. It sends no webhook.
- Auto-purge: trash older than **30 days** is deleted for good whenever Susan's list is read. The Trash tab says so.
- The bot list (`GET /api/portal/bot`) **hides trashed requests**. Add `?includeTrashed=1` to see them.

## Webhook to the routine

Each Susan action POSTs this to `https://api2.cursor.sh/automations/webhook/a639a67d-5b48-57ce-b095-66d0450fe821`
with `Authorization: Bearer $ROUTINE_WEBHOOK_SECRET`:

```json
{ "type": "new" | "changes" | "reply" | "approve" | "trashed" | "restored", "requestId": "r20261205-k3x9m" }
```

- `new`, `changes`, `reply`: build or rework the change (see Routine steps).
- `approve`: merge and go live (only if storage shows an approval and the request isn't trashed).
- **`trashed`: Susan deleted the request. Do nothing, or at most delete the unmerged `portal-<requestId>` preview branch.
  Never merge. Don't call the bot API for it.** If the request was `working`, the in-progress run ends on its own, because its next write returns 409.
- **`restored`: leave it alone.** Don't rebuild or change anything. The request returns to the status it had, and Susan
  continues from there (for example, she can still approve a `ready` one).

The payload carries only the ID, so always read the request from the bot API. If the POST fails, the
request still saves. `lastNotify.ok` becomes `false`, a `notify_failed` history entry is added, and Susan
is asked to tell Alex.

## Bot API (assistant)

Base: `https://create-found.org/api/portal/bot`. Every call needs `Authorization: Bearer <PORTAL_BOT_TOKEN>`.
Read the token from the file. Never print it.

```bash
TOKEN_FILE=/home/box/.secrets/create-portal-bot-token
API=https://create-found.org/api/portal/bot
auth() { printf 'Authorization: Bearer %s' "$(cat "$TOKEN_FILE")"; }

# List all requests (summaries)
curl -s -H "$(auth)" "$API"

# Read one request: full record, history, and attachments with 1-hour signed downloadUrl links
curl -s -H "$(auth)" "$API?id=r20261205-k3x9m"

# Download an attachment (use the downloadUrl from the record; no header needed while it's valid)
curl -s -o file.pdf "<downloadUrl>"

# Update status / preview / note (any subset of: status, previewUrl, note, branch, commit, liveCommit)
curl -s -X POST -H "$(auth)" -H 'Content-Type: application/json' "$API" \
  -d '{"id":"r20261205-k3x9m","status":"working","note":"Working on it now."}'

curl -s -X POST -H "$(auth)" -H 'Content-Type: application/json' "$API" \
  -d '{"id":"r20261205-k3x9m","status":"ready","previewUrl":"https://create-site-git-portal-r20261205-k3x9m-atrain1991s-projects.vercel.app","commit":"abc1234","note":"Changed X on the U.S. Open page. Please check the Volunteer section."}'

curl -s -X POST -H "$(auth)" -H 'Content-Type: application/json' "$API" \
  -d '{"id":"r20261205-k3x9m","status":"needs_info","note":"Which page should the new PDF go on?"}'

curl -s -X POST -H "$(auth)" -H 'Content-Type: application/json' "$API" \
  -d '{"id":"r20261205-k3x9m","status":"live","liveCommit":"def5678","note":"Live on create-found.org."}'

# Include trashed requests in the list (hidden by default)
curl -s -H "$(auth)" "$API?includeTrashed=1"

# Delete a request and its attachments (tests/cleanup only; works even when trashed)
curl -s -X DELETE -H "$(auth)" "$API?id=r20261205-k3x9m"
```

Errors: `400` bad input, `401` bad token, `404` unknown ID, and `409` for a rule violation
(`ready` without `previewUrl`, `needs_info` without `note`, `live` without a recorded approval, or **any write to a trashed request**).
The bot can never set `approved`.

## Branches

- One branch per request: **`portal-<requestId>`**, e.g. `portal-r20261205-k3x9m`, cut from the latest `origin/main`.
- Vercel builds a preview at `https://create-site-git-portal-<requestId>-atrain1991s-projects.vercel.app`.
  If that alias doesn't resolve, use the deployment URL from the Vercel deployments list (filter by branch).
- Never touch `main` before approval. Leave the email preview branch `email-volunteer-webcast-20261204` alone.

## Routine steps (do these exactly)

Webhook received: `{type, requestId}`.

0. **If `type` is `trashed` or `restored`: stop here.** For `trashed` you may delete the unmerged `portal-<requestId>` branch
   (`git push origin --delete portal-<requestId>`) if it exists and isn't merged. Never merge it, and don't touch `main`.
   For `restored`, do nothing at all.

1. **Read the request**: `GET $API?id=<requestId>`. If it's missing (deleted) or `trashed` is true, stop.
   If the title is `TEST - ignore`, it's an automated test. Do nothing except optionally note it, then stop.
2. **type `new`, `changes` or `reply`:**
   1. Set **Working on it**: `POST {"id","status":"working","note":"Working on it."}`.
   2. Read `description`, the whole `history` (the latest Susan message comes last), and the attachments
      (download them with `downloadUrl`).
   3. If something is unclear, set `needs_info` with a short plain-language question in `note`, then stop.
      Her reply arrives as a `reply` webhook.
   4. Check out `portal-<requestId>`. Create it from `origin/main` if new. If it exists, merge `origin/main`
      into it first. Make the change and follow the site rules: no "championship", no VEX/V5/VRC/VIQ
      wording, "event" vs "tournaments", and Google Doc values override the HTML fallbacks. Commit, then push the branch.
   5. Wait for the preview deployment of that commit to be **READY**. Use the Vercel deployments list,
      filtered to project `prj_XuJOZ5Lt6cCchZtOYZG87vbC3VFD`, the branch and the SHA. Check it on phone and desktop.
   6. Set **Ready for review**: `POST {"id","status":"ready","previewUrl":"<preview URL>","commit":"<sha>","note":"<what changed, plain language>"}`.
3. **type `approve`:**
   1. **Re-check storage.** `GET $API?id=<requestId>` and continue only if `trashed` is not true, `status == "approved"`,
      `approval.approvedAt` is set, and `approval.previewUrl == previewUrl`. Otherwise stop.
      Susan approves only from her signed-in session, so these fields can't be faked by the webhook caller.
   2. Merge `portal-<requestId>` into `main`. Fast-forward, or merge `origin/main` into the branch first if
      `main` moved, and re-check that the build passes. Then push `main`.
   3. Wait for the **production** deployment of that `main` SHA to be **READY**, then spot-check create-found.org.
   4. Set **Live**: `POST {"id","status":"live","liveCommit":"<main sha>","note":"Live on create-found.org."}`.
   5. On any failure, set `problem` with a short note, don't leave `main` half-done, and tell Alex.
4. Keep notes short and non-technical. Susan reads them.
