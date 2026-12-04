# PIN Roles and Public Demo Implementation Plan

> **For Hermes:** Use subagent-driven-development to implement and independently review this plan.

**Goal:** Make FridgeShare usable as a family-tablet board and a genuine public product demo, without secret links or persistent admin unlock.

**Architecture:** Server-authorized PIN unlock creates short-lived, revocable sessions. Instance ownership and board administration are distinct from editor permission. Locked board items are enforced in domain/server mutation paths, not just the UI. Demo operation uses dedicated data and a deterministic seed/reset lifecycle.

**Tech stack:** Existing Node HTTP server, file-backed stores, vanilla JavaScript canvas client, Node tests and Playwright.

## Approved product contract

- PINs are exactly eight numeric digits; leading zeroes are valid. No accounts, token URL fragments, token compatibility, or migrations.
- Establish a superadmin PIN during installation/first-run setup. Never expose an unattended internet-accessible ownership claim; setup requires an operator-controlled boundary.
- Superadmin manages the instance and boards; board admins administer their boards. Admin can change their own PIN after unlocking.
- Admin enables editor access and chooses either everyone can edit or a board editor PIN. PIN-protected boards default to viewer access.
- Editors add, change and remove unlocked pieces. Only admins change theme/settings, clear the entire board, or lock/unlock pieces.
- Locked pieces cannot be changed, moved, resized, removed or unlocked by editors, including through bulk save, forged requests, undo/redo and alternate mutation paths. Their public content remains readable and safe links usable.
- Manual unlock and explicit sign out. No remember-me or durable automatic authentication. Default inactivity timeout is five minutes; ordinary polling must not keep an idle session alive. Explicit signout and timeout restore the board's configured default permission. Reload must not silently restore elevated privileges.
- Hash PINs with a password KDF and unique salt. No plaintext PIN persistence, logging or public serialization. Enforce guessing throttles per scope and client; protect cookie-backed writes against CSRF. Credential changes revoke applicable sessions.
- Demo mode opens the actual board at the root, automatically grants ordinary editor rights, and uses locked project-information pieces. State and visitor uploads reset to the seed every four hours, including a correct deadline after restarts. Expose reset timing clearly.
- Demo state is dedicated to the demo instance. Never clear arbitrary external directories or production/household boards.

## Scope boundaries

- Work in /workspace/fridgeshare; the marketing footer fix is a separate existing change in /workspace/fridgeshare-marketing.
- Do not commit, push, publish images, alter DNS/hosting, deploy publicly, or create production PINs without further authorization.
- No accounts, email recovery, individualized editor identity, old token migration or marketing rewrite.
- Existing tests for removed token behavior should be replaced with equivalent PIN/permission tests, not merely disabled.

## Implementation lanes and sequence

1. **Discover/freeze interfaces:** independently assess backend and client, then document exact endpoints, role response and session/activity contract below before parallel implementation.
2. **Backend/security lane:** write failing PIN/session/permission tests, implement installation boundary, auth and management endpoints, secure stores and server-enforced locks, then run targeted tests. Own apps/selfhost/, core/, backend tests and server startup/configuration files.
3. **Client lane:** after interface freeze, write failing UI tests, implement setup/unlock/signout, board settings, editor modes, PIN changes and item locking, removing token UI. Own src/, HTML/CSS and browser-specific tests.
4. **Demo/integration lane:** coordinate demo seed/reset with backend owner before changing shared server wiring; add reset/upload/restart tests and user documentation. Parent owns integration, final specification and deployment packaging.
5. **Spec review:** independent read-only review against every approved contract and acceptance criterion; resolve gaps.
6. **Quality/security review:** after spec compliance passes, independent read-only authorization/session/reset review; resolve important findings and re-review.
7. **Final verification:** fresh full Node check, browser E2E against this source and HTTP smoke; inspect diff and report actual verified coverage. No production cutover implied.

## Acceptance gates

- Fresh install cannot be taken over remotely; successful operator setup produces no plaintext PIN file or response.
- Exactly eight digits validation including leading zeroes; invalid PINs denied/throttled without role disclosure.
- Superadmin/admin/editor/viewer and open-editor behavior verified at the server and visible UI.
- Admin-only locked item editing, lock toggle and settings; editors cannot bypass via PATCH/PUT/clear/re-add or alternate operations.
- Signout, five-minute inactivity and reload downgrade work; polling does not renew idle sessions; PIN changes invalidate sessions.
- Demo opens at root, contains locked project info, accepts visitor edits, and restores seed/removes uploads at the four-hour boundary and across restart.
- Narrow tablet UI supports unlock, editable content and signout without inaccessible controls; no token-sharing affordances remain.
- Full test/check suite passes with no skipped replacement coverage; real browser exercises setup, unlock, locks, editor modes, timeout and signout.

## Frozen integration interface

All agents must use the absolute application checkout `/workspace/fridgeshare`; tool defaults may point to the unrelated marketing checkout.

- Authentication uses an opaque session credential held only in page memory and sent in `X-Fridge-Session`; no cookie/localStorage/sessionStorage/URL persistence. This is an internal transport detail, not a shareable edit-link mechanism. Reload loses elevation. Server enforces inactivity; GET/polling never refresh it.
- `GET /api/bootstrap?path=...` retains the existing locator and adds `demo`, `nextResetAt`, `generation` when applicable. No secrets.
- `POST /api/auth/unlock` accepts `{scope:"instance",pin}` or `{scope:"board",boardId,role:"admin"|"editor",pin}` and returns `{session,access}`. PIN is exactly eight ASCII digits as a string.
- `GET /api/auth/session?boardId=...` returns `{access}`. `POST /api/auth/activity` with `{boardId}` refreshes unexpired foreground sessions; `POST /api/auth/signout` revokes the session.
- Access has `{role,editorMode,expiresAt,idleTimeoutMs,capabilities:{editItems,manageLocks,manageBoard,manageInstance}}`. Roles are `viewer`, `editor`, `admin`, `superadmin`; modes are `open`, `pin`.
- `PUT /api/instance/pin` takes `{currentPin,newPin}`. Operator provisions install PIN through an interactive CLI or operator-only environment input, immediately hashed; no public setup claim endpoint.
- Existing `GET/POST /api/selfhost/boards` stay. Create takes `{slug,title,adminPin,editorMode,editorPin?}` and returns ordinary board URL, no secret. Create/delete require superadmin.
- `GET/PATCH /api/boards/:id/settings` returns/accepts public configuration `{title,editorMode}` plus optional input-only `editorPin`. Enabling PIN mode requires a configured PIN. `PUT /api/boards/:id/admin-pin` takes `{currentPin,newPin}`. Relevant changes revoke grants.
- Existing board GET/PATCH and changes routes remain; add `{type:"item.setLocked",id,locked}` op and serialized `locked` item field. Whole-state PUT and theme changes are admin-only; content DELETE cannot bypass instance deletion permission. All aliases enforce identical rights. Reject duplicate item.add IDs and entire unauthorized batches atomically.
- Upload uses `/api/selfhost/uploads?boardId=...` with raw image bytes and session header when needed. Public open-board editing needs no session. `generation` is required on demo PATCH/PUT/upload requests, passed in `X-Fridge-Generation` for uploads.
- Mutation result includes generation; stale demo writes fail `409` with `code:"DEMO_RESET"`. Client discards pending saves and reloads seed. Other failures use `{error,code}` with 401 expired, 403 forbidden/locked, 409 revision conflict and 429 throttled.
- Dedicated demo mode is enabled explicitly by operator configuration with its own private data root. Root bootstraps `demo` board; seed includes locked project notes and safe usable project links. Four-hour persisted deadline, startup catch-up, serialized reset and upload deletion. Demo information is available in bootstrap, no automatic superadmin grant.
- Frontend activity is throttled from actual pointer/key/touch events, never polling. Default idle timeout 300000ms; test configuration may shorten it. UI locks on expiry/signout/reload and restores anonymous editor rights for open boards.

## Implementation and verification

Implemented in this source checkout. The full `npm run check` gate passes 110 Node tests; the full `npm run test:e2e` gate passes 27 Chromium browser tests with no skips. Tablet demo framing was checked at 768×1024, 1024×768 and 1440×900. Independent spec review passed after fixes; independent security review approved the final slow-body isolation, credential-wide throttling and post-body session-expiry fixes. Actual LAN HTTP previews exposed a secure-context-only `randomUUID` dependency; client identifiers now use `getRandomValues`, covered by a browser save regression and actual LAN unlock/signout checks.

Container-runtime verification is blocked by the unavailable Docker daemon. No commit, push, container publication, production PIN provisioning or public-site cutover has occurred. The live marketing site remains unchanged; deployment is a separate gate.
