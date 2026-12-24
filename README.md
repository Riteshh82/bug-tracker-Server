# BugTracker Server

REST + realtime API for BugTracker: projects → modules → features → bugs,
with comments/mentions, notifications, dashboard analytics, Excel
import/template, screenshot uploads and a soft-delete trash.

**Stack:** Node.js (≥18), Express 4, MongoDB/Mongoose 8, Socket.IO, JWT auth.

## Quick start

```bash
npm install
cp .env.example .env   # then fill in MONGO_URI and JWT_SECRET
npm run seed           # optional: create the first Admin (see below)
npm run dev            # or: npm start
```

The API listens on `PORT` (default `5001`). Check it with
`GET /api/health`.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGO_URI` | yes | MongoDB connection string |
| `JWT_SECRET` | yes | Signs JWTs and screenshot links |
| `JWT_EXPIRE` | no | Token lifetime (default `7d`) |
| `PORT` | no | Port (default `5001`) |
| `NODE_ENV` | no | `production` masks error details, enables HSTS, disables request logging |
| `CLIENT_URLS` | no | Comma-separated exact frontend origins allowed by CORS |
| `CLIENT_URL` | no | Single-origin fallback when `CLIENT_URLS` is unset |
| `TRUST_PROXY` | no | `true` only behind a trusted reverse proxy (correct client IP for rate limiting) |
| `SEED_ADMIN_NAME` / `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` | seed only | First Admin account for `npm run seed` |

CORS is an exact allowlist — wildcard subdomains are not accepted with
credentials. `http://localhost:5173` is always allowed for local development.
The same allowlist applies to Socket.IO.

## Accounts and roles

Self-registration (`POST /api/auth/register`) always creates a **Developer**;
any `role` sent by the client is ignored. Passwords must be at least
8 characters and emails are normalized (trimmed/lowercased). Login and
register are rate-limited (20 attempts per IP per 15 minutes).

To create the first **Admin**, supply the seed variables and run:

```bash
SEED_ADMIN_NAME="Your Name" SEED_ADMIN_EMAIL="you@example.com" \
SEED_ADMIN_PASSWORD="a-strong-password" npm run seed
```

If that email already exists it is promoted to Admin (password unchanged
unless `SEED_ADMIN_RESET_PASSWORD=true`).

## Authorization model

Every project-scoped resource (project, module, feature, bug, comment,
dashboard, notification) is checked against project ownership/membership.
People outside a project get a plain `404`, so other teams' data is neither
readable nor discoverable. Only the project owner can delete the project or
add/remove members. Create/update endpoints use field allowlists, so clients
cannot set `owner`, `isDeleted`, `bugId`, `history`, etc. directly.

## API overview

All responses are JSON. Errors are `{ "success": false, "message": "..." }`.
List endpoints include pagination meta (`total`, `page`, `limit`, `pages`)
alongside their items; bug lists allow up to 500 per page (Kanban board).

| Area | Endpoints |
| --- | --- |
| Auth | `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `PUT /api/auth/profile` |
| Users | `GET /api/auth/users?projectId=<id>` (owner + members) or `?search=<exact email>`; otherwise `[]` |
| Projects | `GET/POST /api/projects`, `GET/PUT/DELETE /api/projects/:id`, `POST /api/projects/:id/members`, `DELETE /api/projects/:id/members/:userId` |
| Modules | `GET/POST /api/projects/:projectId/modules`, `PUT/DELETE /api/projects/:projectId/modules/:id` |
| Features | `GET/POST /api/modules/:moduleId/features`, `PUT/DELETE /api/modules/:moduleId/features/:id` |
| Bugs | `GET/POST /api/bugs`, `GET/PUT/DELETE /api/bugs/:id`, `PUT /api/bugs/:id/restore`, `GET /api/bugs/:id/activity` |
| Comments | `GET/POST /api/bugs/:bugId/comments`, `PUT/DELETE /api/comments/:id` |
| Dashboard | `GET /api/dashboard/analytics?project=&module=&feature=` (filters intersect your projects) |
| Notifications | `GET /api/notifications`, `PUT /api/notifications/read-all`, `PUT /api/notifications/:id/read` |
| Excel | `GET /api/bugs/import/template`, `POST /api/bugs/import` |
| Uploads | `GET /api/uploads/<filename>?exp=&sig=` (signed, expiring) |
| Health | `GET /api/health` |

Authenticated requests send `Authorization: Bearer <token>`.

### Screenshots

`POST /api/bugs` accepts up to 5 `screenshots` files (10 MB each;
JPEG/PNG/GIF/WebP/PDF, verified by extension, MIME type and file content).
Files are **not** served publicly: bug responses rewrite each screenshot URL
to a signed link (`/api/uploads/<file>?exp=<unix>&sig=<hmac>`, valid 1 hour).
External `https://` screenshot URLs are returned unchanged.

### Excel import

`POST /api/bugs/import` takes a multipart `file` plus `projectId` (form field
or query parameter) for the project you are importing into — a
"Project Name" column is ignored, so a sheet cannot land in the wrong
project. Maximum 500 rows. Module/Feature names are matched
case-insensitively within that project. The response reports
`imported`/`failed` counts with per-row results and errors.

### Realtime notifications

Connect Socket.IO with the JWT in the handshake:
`io(url, { auth: { token } })`. The server verifies it and joins the socket
to its private room; client-sent room joins are ignored. New notifications
are emitted as a `notification` event (and stored for `GET /api/notifications`).

## Tests

```bash
npm test   # node:test unit tests for the pure helpers
```

## Deployment notes

- Needs a long-lived Node server (Socket.IO) — e.g. Render, Railway or Fly —
  plus MongoDB Atlas. It is not serverless-friendly.
- Uploads are stored on local disk (`uploads/`, git-ignored). On hosts with
  ephemeral filesystems, mount a persistent volume or move uploads to object
  storage; otherwise screenshots disappear on redeploy.
- The rate limiter is in-memory and per-instance; use a shared store
  (e.g. Redis) if you scale to multiple instances.
