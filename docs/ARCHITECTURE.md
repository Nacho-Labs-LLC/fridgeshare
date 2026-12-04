# Architecture

FridgeShare is a single self-hosted app: a vanilla JavaScript client, Node HTTP server and file-backed storage. There is no separate hosted product, billing or account system, and household installations never load analytics. Dedicated public demos may explicitly enable the optional aggregate-only analytics documented in SELF_HOSTING.md. Node.js 26+ is required; `pino` and `sharp` are runtime dependencies.

This document describes the PIN-role and public-demo implementation in this source checkout. See [SELF_HOSTING.md](SELF_HOSTING.md) for installation; older published images do not necessarily implement this behavior.

## Responsibility Boundaries

- `core/`: board validation, normalization and mutations; no imports of server, filesystem, authentication or browser code. Authorization-aware mutation invariants must protect locked items without coupling the engine to HTTP sessions.
- `apps/selfhost/`: HTTP handling, PIN verification, session authorization, permission enforcement and file-backed persistence.
- `server/`: startup entrypoint used by `npm start`.
- `src/`: board rendering, interaction, manual unlock/signout and transient session handling. UI restrictions never substitute for server authorization.
- `test/`: core and server behavior; browser tests exercise the user-facing flows.

Keep abstractions tied to actual self-hosted needs. Storage, directory resolution and realtime transport can gain adapters when a concrete need exists; avoid generic policy engines, marketplace layers or cloud/account scaffolding.

## Routes and State

- `/` serves the board directory in ordinary mode and the actual demo board in demo mode.
- `/b/:slug` opens a named shared board; disposable credential-bearing URL modes are not supported.
- `/local` is the separate browser-local experience.
- `/api/bootstrap?path=...` exposes public board context; demo context includes `demo`, `nextResetAt` and `generation`.
- `/api/boards/:id` is the canonical state API, with patch/change routes. Any retained `/api/fridges/:id` alias must enforce identical authorization.
- `/api/selfhost/boards` lists and manages the directory. Creation/deletion require superadmin and return ordinary URLs, not credentials.
- `/api/selfhost/uploads?boardId=...` accepts board-authorized image bytes; `/api/assets/:id` serves stored assets.

Directory metadata is separate from canvas JSON. Canvas items serialize their `locked` flag. Public payloads must never expose PINs, hashes, salts or sessions. Credential storage is private to the instance; PINs use a password KDF with unique salts and are never persisted or logged in plaintext. Old tokens grant no access; a live instance owner can initialize a missing board-admin PIN without replacing board content (see SELF_HOSTING.md).

## Authorization and Sessions

PINs are strings of exactly eight ASCII digits, including leading zeroes. Install ownership is provisioned through an operator-controlled CLI or environment input, never a public first-visitor setup endpoint. Guessing throttles apply per client and credential scope.

| Role | Authority |
|---|---|
| Superadmin | Instance administration, board creation/deletion and board administration |
| Board admin | Own board settings, theme, clear-all, locks, editor access and own admin PIN |
| Editor | Mutate unlocked items and upload photos to an editable board |
| Viewer | Read public board state |

Board editor mode is `open` or `pin`. Anonymous access is editor in open mode and viewer in PIN mode. Admin PIN and editor PIN grants remain separate; relevant credential changes revoke sessions.

The frozen session interface is:

- `POST /api/auth/unlock`: instance or board PIN verification, returning `{session, access}`.
- `GET /api/auth/session?boardId=...`: access inspection, without renewing inactivity.
- `POST /api/auth/activity`: refresh an unexpired session on genuine foreground interaction.
- `POST /api/auth/signout`: revoke the session.
- `PUT /api/instance/pin` and `PUT /api/boards/:id/admin-pin`: current/new PIN changes.
- `GET/PATCH /api/boards/:id/settings`: public settings and authorized updates; editor PIN is input-only.

The opaque credential travels in `X-Fridge-Session` and lives only in page memory: no cookies, URL fragments, localStorage or sessionStorage. Reload loses elevation. Explicit signout or the default 300000 ms inactivity timeout restores anonymous board permissions. Pointer/key/touch activity may be throttled into activity requests; polling and other GET requests cannot renew sessions. Access includes role, editor mode, expiry/timeout and capabilities (`editItems`, `manageLocks`, `manageBoard`, `manageInstance`).

## Lock Enforcement

Only admins change theme/settings, clear the board, or apply `item.setLocked`. Editors can mutate only unlocked pieces. Locked content stays readable and safe links remain usable; locks are not a privacy boundary.

Server/domain enforcement must cover content, position, size, deletion and lock state across PATCH batches, whole-state writes, alternate routes and undo/redo. Whole-state PUT is admin-only. Reject duplicate item IDs and reject unauthorized batches atomically: removing and re-adding an ID cannot replace a locked piece. Clearing contents must not bypass superadmin-only board deletion. Browser controls reflect these rights but are not their source of truth.

## Isolated Demo Lifecycle

Demo mode runs the same app and native role/lock model, not a second marketing implementation. Its root opens a seeded board with anonymous editor access and locked project-information pieces. It grants no visitor administrative rights.

Use a dedicated private data root, isolated from household boards and arbitrary external directories. Persist the next four-hour reset deadline and generation. Startup catches up overdue resets; restarting must not postpone the deadline. Serialize reset with writes, restore seed state and remove visitor uploads only inside that dedicated boundary.

Demo mutations carry their generation; uploads send it in `X-Fridge-Generation`. Reject stale PATCH/PUT/upload requests with HTTP `409` and `code: "DEMO_RESET"`. The client discards pending pre-reset saves and reloads seed state, rather than replaying stale content. Bootstrap exposes the next reset time so visitors can see that their edits are temporary.
