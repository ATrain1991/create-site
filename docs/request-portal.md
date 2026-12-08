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
| Storage | **Upstash Redis, Free plan** (Vercel Marketplace), connected to the project. Before Dec 7, 2026 this was a Vercel Blob store, which was suspended after it went over the free operation limit. |

### Environment variables (Vercel project `create-site`, production + preview)

| Name | Purpose |
|---|---|
| `ADMIN_PASSWORD` | Susan's portal password. If it's missing, `/admin` returns 503 and every portal API returns 503 (fails closed). |
| `SESSION_SECRET` | HMAC key for the session cookie and upload handles. Changing it (or `ADMIN_PASSWORD`) signs everyone out. |
| `PORTAL_BOT_TOKEN` | Bearer token for the assistant API. Box copy: `/home/box/.secrets/create-portal-bot-token` (chmod 600). |
| `ROUTINE_WEBHOOK_SECRET` | Bearer the site sends to the routine webhook. |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Added automatically by the Upstash Redis integration. `UPSTASH_REDIS_REST_URL`/`_TOKEN` also work. Without them, the portal fails closed (503). |

Env var changes only take effect on the **next deployment**.

## Sign-in and security

- `/admin` with no valid session shows a sign-in form. It posts to `/api/portal/login`, which sets
  `__Host-cp_session`: httpOnly, Secure, SameSite=Lax, valid 30 days, signed with HMAC-SHA256 over
  `SESSION_SECRET` and the password hash.
- Each failed login waits about 1 s. After 8 failures from one IP in 15 minutes, logins from that IP
  get 429 until the window ends. Counters are kept in Redis `portal:rl:<hash>` with a 15-minute TTL.
- Cookie-authenticated writes must send the header `X-Portal: 1` and come from the same origin (CSRF guard).
- **Name:** sign-in also requires "Your name" (trimmed, control characters removed, max 60 chars). The name is
  stored **inside the signed session cookie** (`n`), so the client can't change it without breaking the signature.
  Sessions from before this existed have no name. Their writes get HTTP **428** `{needName:true}` until the person
  enters a name through the inline "What's your name?" prompt (`POST /api/portal/login {action:"setname", name}`,
  which re-issues the cookie). Reading the list still works for those sessions.
- Bot/routine writes through the bot token are recorded as **"Site bot"**. Auto-purge of 30-day-old trash is
  recorded as **"Auto-delete (30 days in trash)"**. Records without a name show **"Unknown"**.
- The UI shows "Submitted by X · date" on every card, "Trashed by X · date" in Trash, an expandable **Activity**
  list on each request, "Signed in as X" in the header, and **Recently deleted forever** (up to 100) in the Trash tab.
- Uploads: PDF, DOC/DOCX, PNG/JPG/GIF/WEBP/HEIC, up to 4 MB each and 6 per message. The browser shrinks
  big photos before upload.

## Storage layout (Upstash Redis, free plan)

```
portal:reqs                   HASH   requestId -> request JSON (source of truth; one HGETALL lists all)
portal:file:<pathname>        STRING base64 of one attachment, e.g. portal:file:portal/uploads/2026-12-07/<rand>/a.pdf
                                     (staged with a 24h TTL at upload; the TTL is removed when it's attached)
portal:bytes                  STRING total base64 bytes of attached files (quota guard)
portal:rl:<hash>              STRING failed-login counter (15-minute TTL)
portal:purge-lock             STRING set NX for 24h, so trash auto-purge runs at most once a day
portal:deleted                LIST   newest-first "deleted forever" log: {id,title,by,at,createdBy}, capped at 100
```

- **Writes are atomic.** Each record has a version field `v`. Updates read the record, change it, and save it
  with a Lua compare-and-set, retrying if `v` changed in between. This replaced the old Blob ETag/ifMatch logic.
- **Quota:** uploads are refused (HTTP 507, with a friendly message) once attached files would pass about 200 MB.
  The free plan holds 256 MB. Delete forever and auto-purge give the bytes back.
- **Free plan limits** (Upstash): 256 MB data, 500K commands/month, 10 GB bandwidth/month, 10 MB max request.
  The free plan has no billing: going over is rate-limited, not charged.
- **Approximate Redis commands:**
  - Susan opening /admin: 3 (HGETALL + daily purge lock + deleted-forever log, one round trip). There's no background polling. The page refreshes when
    Susan returns to the tab, at most once every 5 minutes, or when she clicks Refresh.
  - New request: about 4. Approve, Request changes, reply, trash or restore: about 4. Upload: 1 per file. Download: 2.
  - Login: 1, plus 1 per failed attempt. Bot list: 1. Bot read: 1. Bot update: 2.
  - Delete forever and auto-purge add the log entry in the same transaction (LPUSH+LTRIM), so no extra round trip.
  - Entering a name in the name prompt: 0 Redis commands (it's stored in the cookie).
  - A full e2e run: about 95 on Redis (123 counted locally, including login checks and legacy-session checks).
    Run it once per change, not in a loop.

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
  "v": 7,                              // version for compare-and-set (bumped on every save)
  "attachments": [ { "pathname": "portal/uploads/…/file.pdf", "name": "file.pdf", "size": 1234, "storedBytes": 1648,
                     "contentType": "application/pdf", "at": "…", "by": "susan" } ],
  "history": [ { "at": "…", "by": "susan|assistant|system", "name": "Susan P (the person) or Site bot", "type": "new|changes|reply|approve|trash|restore|note|status|notify_failed",
                 "text": "…", "files": ["file.pdf"] } ],
  "approval": null,                    // set ONLY by Susan's authenticated Approve:
  // "approval": { "approvedAt": "…", "by": "susan", "previewUrl": "<preview she approved>", "commit": "…", "userAgent": "…" },
  "readyAt": "…", "liveAt": null, "liveCommit": null,
  "trashed": false, "trashedAt": null,   // soft delete flag; status is left exactly as it was
  "createdBy": "Susan P",              // name typed at sign-in (older records: missing -> UI shows "Unknown")
  "trashedBy": null,                   // name of who moved it to the trash
  "activity": [ { "action": "created|changes requested|replied|approved|trashed|restored|status: …|note added",
                  "by": "Susan P|Site bot|Auto-delete (30 days in trash)", "at": "…" } ]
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
- **Delete forever** (Susan, from the Trash tab) deletes the JSON record and all its attachment files, and frees their storage. It sends no webhook.
- Auto-purge: trash older than **30 days** is deleted for good whenever Susan's list is read. The Trash tab says so.
- The bot list (`GET /api/portal/bot`) **hides trashed requests**. Add `?includeTrashed=1` to see them.

## Webhook to the routine

Each Susan action POSTs this to `https://api2.cursor.sh/automations/webhook/a639a67d-5b48-57ce-b095-66d0450fe821`
with `Authorization: Bearer $ROUTINE_WEBHOOK_SECRET`:

```json
{ "type": "new" | "changes" | "reply" | "approve" | "trashed" | "restored", "requestId": "r20261205-k3x9m", "by": "Susan P" }
```

- `new`, `changes`, `reply`: build or rework the change (see Routine steps).
- `approve`: merge and go live (only if storage shows an approval and the request isn't trashed).
- **`trashed`: Susan deleted the request. Do nothing, or at most delete the unmerged `portal-<requestId>` preview branch.
  Never merge. Don't call the bot API for it.** If the request was `working`, the in-progress run ends on its own, because its next write returns 409.
- **`restored`: leave it alone.** Don't rebuild or change anything. The request returns to the status it had, and Susan
  continues from there (for example, she can still approve a `ready` one).

`by` is the signed-in person's name (new since Dec 7, 2026). The payload doesn't include the request itself, so always read the request from the bot API. If the POST fails, the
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

Webhook received: `{type, requestId, by}` (`by` = the signed-in person's name).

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
