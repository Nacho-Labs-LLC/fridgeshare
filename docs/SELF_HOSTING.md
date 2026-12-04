# Self-Hosting

FridgeShare runs as a Node HTTP server with local file storage. No hosted accounts, billing, telemetry or call-home service is required.

> **Publication status:** this guide describes the implementation in this source checkout. Published images may predate these changes; build from source to test the candidate. Legacy boards can be upgraded in place using the owner-only PIN setup procedure below; old tokens no longer grant access.

## Installation

1. Download and review the Compose file:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/nacho-labs-llc/fridgeshare/master/docker-compose.yml -o docker-compose.yml
   ```

2. Provision `FRIDGE_SUPERADMIN_PIN` through the operator's launching environment on first start. It must be exactly eight digits. There is no public ownership-claim endpoint, and an unprovisioned server grants no administrative access. The existing credential file takes precedence on later starts; changing the environment does not reset a configured PIN.
3. Ensure all persistent files are in the mounted data directory, then start with `docker compose up -d`.
4. Open `http://localhost:4173/`, manually unlock as superadmin and create a board with a board-admin PIN and editor mode.
5. Share `/b/<slug>` with visitors. If editing is PIN-protected, share that board's editor PIN separately, not its admin PIN.

PINs are strings of exactly eight ASCII digits (`0`–`9`); leading zeroes count. Keep configured values quoted so deployment tooling does not interpret them as numbers. Use HTTPS outside a trusted local network: PINs and session credentials must not cross an unencrypted public connection.

Named shared boards appear in the root directory and use lowercase slugs. `/b/kitchen-board` opens a named board; `/local` is the separate browser-only local-storage experience, not a shared server board.

## Roles and Board Settings

| Role | Scope and permissions |
|---|---|
| Superadmin | Instance management, board creation/deletion and board administration |
| Board admin | Their board's settings, theme, clear-all, item locks, editor mode/PIN and own admin PIN |
| Editor | Add, change, move, resize and remove unlocked pieces; upload board photos |
| Viewer | Read public board content and follow safe links |

A board admin chooses either:

- **Open editing:** anyone visiting the board has ordinary editor rights without a PIN.
- **Editor PIN:** visitors start as viewers and manually unlock editor rights with the board's editor PIN.

Admin and editor PINs are separate. Changing editor mode or PIN is an admin action. After unlocking, an admin can change their own PIN by supplying the current and new PIN. Credential changes revoke applicable sessions. Only superadmin can create or delete boards; clearing a board's contents is not board deletion.

### Locked Pieces

Only admins can lock or unlock pieces. Editors cannot change their contents, position, size or lock status, or delete them. This applies to multi-item actions, undo/redo, bulk saves and direct API requests, not just disabled controls. Locked notes and safe project links remain visible and usable. Locking is write protection, not confidentiality.

### Unlock and Signout

- Manually unlock for elevated access, and explicitly sign out when finished on a shared tablet.
- The default inactivity timeout is **five minutes**. Foreground interaction can refresh an unexpired session; polling cannot.
- Reload loses elevation. There is no remember-me, persistent browser authentication or URL credential.
- Signout, expiry and reload restore the board's default: editor for open boards, viewer for editor-PIN boards.
- The client holds an opaque internal credential only in page memory and sends it as `X-Fridge-Session`. Do not bookmark, persist or share it.

PINs are hashed with scrypt and unique salts, not stored as recoverable plaintext. Old edit tokens cannot recover credentials or grant PIN roles; use the owner-only legacy-board upgrade procedure below when an admin PIN has never been configured. Protect installation configuration and backups. For hash-only provisioning, feed a PIN over stdin to `node apps/selfhost/pin-auth.js` and supply the resulting JSON as `FRIDGE_SUPERADMIN_PIN_HASH`; do not put the PIN in command arguments or shell history. The supplied Compose definition uses `FRIDGE_SUPERADMIN_PIN`; modify its environment mapping if using hash-only provisioning instead. Remove plaintext provisioning input after the first successful initialization. The supplied Compose interpolation still requires its input at launch, so remove that mapping after provisioning if restarting without it.

## Storage and Uploads

The downloaded Compose file mounts `./data` to `/app/server/data`:

```text
data/
  boards.json
  fridges/
    kitchen-board.json
  uploads/
    <asset-id>.<extension>
```

- `boards.json` stores board directory metadata.
- `fridges/` stores canvas state, theme, revision and items, including lock state. The historical directory name is retained.
- `uploads/` stores uploaded image bytes. Photo items reference `/api/assets/<asset-id>`.
- `.pin-credentials.json`, beside `boards.json`, stores private scrypt credential records with restrictive file permissions. Demo mode also stores `demo.json`, containing the next deadline and generation. Never publish credential files or include them in public board payloads.

Uploads use `POST /api/selfhost/uploads?boardId=<id>` and the board's editing permissions, not a separate administrative upload token. Assets are served by `GET /api/assets/<asset-id>`. Supported image types are PNG, JPEG, static GIF and WebP. Images must decode successfully, fit within 16 million pixels and one frame, and remain within the 4 MiB input/output limits. Animated images are rejected. Uploads are auto-oriented and re-encoded without source metadata; native image decoding is serialized with caching disabled. These controls apply to newly uploaded files, not retroactively to old stored assets.

Upload quotas include unreferenced/preexisting files and are rechecked after restart or reset. Defaults are **64 MiB / 128 files for a demo**, and **1 GiB / 4096 files for an ordinary installation**. Reaching a quota returns HTTP 413 without evicting existing photos. Ordinary board deletion does not imply upload garbage collection; demo resets explicitly remove visitor uploads. The public demo rejects inline photo data in board mutations so it cannot bypass validated uploads; legacy inline-photo imports remain supported on ordinary installations.

Board content is capped at **4 MiB of compact UTF-8 JSON**, retained canonical edit history at **1 MiB**, and the complete pretty-printed board file at **8 MiB**. Oldest history is pruned without moving/removing visible content; clients outside the retained history receive a snapshot. Oversized state is rejected atomically with HTTP 413 / `BOARD_TOO_LARGE`. Oversized existing files are not loaded or silently deleted. Limits are byte budgets, not a promise of unlimited photos or drawings.

The server admits at most **32 active requests**, including at most **8 mutations**, by default. Mutation slots include body ingestion, queued work and response lifetime; excess requests receive HTTP 503 / `SERVER_BUSY` with `Retry-After: 1`. Request bodies remain capped at 4 MiB and an absolute ingestion deadline. These application controls complement, rather than replace, proxy and container resource limits.

## Public Demo

Use an explicitly enabled **dedicated demo instance and private data root**, never the household instance's storage paths. The demo is the actual app, not a separate marketing mockup:

- `/` opens its demo board directly, with ordinary editor rights for visitors.
- Locked project-information pieces and safe usable project links survive visitor editing; visitors can add and change unlocked pieces.
- Admin settings, theme, locks and clear-all remain privileged. Demo mode never grants superadmin to visitors.
- Every **four hours**, reset board content to the seed and remove visitor uploads from that isolated instance.
- Persist the next reset deadline and generation. Restart must honor the existing deadline and catch up if overdue rather than start a fresh four-hour countdown.
- Show reset timing. Writes from an earlier generation are rejected so stale tabs cannot reintroduce pre-reset content or uploads.

Enable with `FRIDGE_DEMO=1` and an explicit absolute `FRIDGE_DEMO_DATA_DIR`, for example `/app/demo-data` mounted to its own dedicated volume. Do not reuse `/app/server/data`, household storage, or a parent/child of production storage. The server rejects known overlapping paths and symlink aliases. The seeded board is `demo-board`; demo reset removes its instance's `fridges/` and `uploads/`, then restores the seed. Confirm isolation on disposable state before publishing. Never point demo cleanup at arbitrary external directories or production data.

### Optional demo analytics

Analytics is **off by default**. Only a dedicated `FRIDGE_DEMO=1` instance can opt in by explicitly setting **both** `FRIDGE_ANALYTICS_SITE_ID` (positive integer) and `FRIDGE_ANALYTICS_ORIGIN` (canonical HTTPS origin, e.g. `https://analytics.example.com`, with no trailing slash, credentials, path, query, fragment or whitespace). Partial/invalid demo settings prevent startup without echoing their values. Ordinary installations ignore both settings entirely: no tracker, bootstrap analytics configuration or external CSP allowances. No collector/site ID is built in; verify the intended Matomo site in its administration interface before enabling it.

Use a reviewed **Matomo 5.1+ core tracker** without auto-tracking plugins. The demo loads `/matomo.js` from that single origin, permits it only in CSP script/connect/image directives, disables cookies, browser-feature/performance/campaign tracking and optional Heatmap/Session Recording, and honors Do Not Track. It sends one canonical-root page view with a fixed title, an origin-only web referrer, one trusted `Interact` event (canvas press or creation-button click, **not** a saved-edit count), and curated project-link clicks only. It does not enable generic link/content/form tracking or send board text, captions, photos, credentials, query strings or fragments. Tracker failures do not block editing. This is not a legal-compliance or IP-anonymization claim: review consent, disclosure, retention and collector-side privacy/plugin settings before public use. See the [Matomo client API](https://developer.matomo.org/api-reference/tracking-javascript).

### Internet-facing sandbox deployment

The interactive demo can serve the **public homepage** or a dedicated demo hostname, but always uses a **separate instance and storage from household boards**. It is the actual app, not an embedded marketing mockup: the app deliberately sends `frame-ancestors 'none'`. Root-relative app routes require the hostname's root, not an unconfigured `/demo/` path prefix. `demo.fridgeshare.com` in the examples is illustrative; substitute the approved homepage hostname when using that route. Neither example implies that DNS, certificates or deployment are operational.

The sample board contains 23 items with 177 visitor slots: connected meals/shopping and family plans, movie choices, an editable garden drawing, two bundled local photos and small magnets. Both locked information cards link to the GitHub repository. Its accepted initial framing is an overview; on narrow phones this is small and may clip outer paper edges. Native pinch-to-zoom and pan provide readable exploration. This seed does not implement an initial close-up with deliberately offscreen content.

The source-only `Dockerfile.demo` and `docker-compose.demo.yml` are separate from the household installation. They use a non-root process, a read-only root filesystem, dropped capabilities, no administrative PIN provisioning, bounded Node heap/CPU/memory/PIDs, rotated logs, and **no published host port**. Nginx must share the explicitly selected private Docker network and proxy to `http://fridge-demo:4173`.

This sandbox uses a **96 MiB RAM-backed data mount** with a separate 16 MiB temporary mount. Upload quotas leave space for board state and atomic-write temporary files. RAM-backed data is deliberately disposable: it is cleared when the container stops/restarts. While the container remains running, ordinary four-hour resets still apply. If reset deadlines must survive container replacement, a dedicated persistent volume with an operator-enforced filesystem quota is an alternative; never substitute household storage or an unbounded host bind mount.

After reviewing the source and substituting actual network/proxy values, the deployment commands are:

```sh
export FRIDGE_DEMO_PROXY_NETWORK='<existing private proxy network>'
export FRIDGE_DEMO_TRUSTED_PROXIES='<exact socket IPs of your Nginx proxy>'
docker compose -f docker-compose.demo.yml config
docker compose -f docker-compose.demo.yml build
docker compose -f docker-compose.demo.yml up -d
```

Do not execute these against the live host as part of a local code review. These are operator deployment steps, not evidence of a completed deployment. Leave administrative provisioning inputs unset for this public sandbox. Maintain seed content in source; real household credentials and storage belong to a different instance.

`deploy/nginx-demo.conf.example` demonstrates HTTPS, request/connection limits, bounded upstream timeouts, and blocking public administrative unlock. It is a **standard Nginx `http`-context example**, not a drop-in Nginx Proxy Manager Advanced-tab fragment. Adapt the existing proxy's supported configuration points rather than replacing its configuration. Replace hostname/certificate paths and run that proxy's configuration test before reload.

Forwarded identity must be **overwritten** with the proxy's established client address, not appended from arbitrary visitor headers. Trust only the proxy's exact socket IPs in `FRIDGE_TRUSTED_PROXIES` (including IPv4-mapped IPv6 spelling if that is what Node receives); this setting does not accept CIDR ranges. If there is a CDN, first configure its authenticated/allowlisted real-client-IP handling at Nginx. Never trust every forwarded address or expose the application's HTTP listener directly to the internet.

Before opening DNS/proxy access: build and smoke-test the actual demo image, validate Nginx configuration and TLS, verify public requests cannot reach household data or administrative unlock, confirm image/quota/rate-limit behavior through the proxy, and check reset/health recovery. Passing source tests alone does not verify the deployed image, proxy, or certificate.

## Backup and Restore

Back up the **entire instance data root**, including directory metadata, board state, uploads, credential records and demo lifecycle metadata if applicable. Back up operator configuration separately and protect both as sensitive data. In-memory sessions are not backup material.

For the default downloaded Compose layout, stop writes for a consistent snapshot:

```sh
docker compose down
tar -czf fridge-data-$(date +%Y%m%d-%H%M%S).tgz data
docker compose up -d
```

Before restoring, inspect the archive (`tar -tzf <backup-file>`) and verify its top-level path matches the host directory mounted by Compose. Stop the server, move the current data directory to a separately named rollback location, and extract the inspected archive into a staging directory. Check ownership, permissions and the complete snapshot before placing it at the configured data path and restarting. Do not delete the current data as a restore prerequisite, merge unrelated snapshots, or extract an untrusted archive directly over live data.

Restore metadata, board files, uploads and credentials together. Check board listing, photos, locks and PIN unlock afterward; retain the rollback copy until verified. The source-build override uses `./server/data` rather than `./data`, so adjust backup paths to the actual mount.

## Runtime Configuration

Storage, provisioning and HTTP settings:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4173` | HTTP listener port |
| `FRIDGE_DATA_DIR` | `server/data/fridges` | Board state directory |
| `FRIDGE_UPLOAD_DIR` | `server/data/uploads` | Uploaded image directory |
| `BOARD_DIRECTORY_PATH` | `server/data/boards.json` | Board metadata file |
| `FRIDGE_MAX_UPLOAD_BYTES` | `4194304` | Maximum upload request bytes |
| `FRIDGE_MAX_IMAGE_OUTPUT_BYTES` | `4194304` | Maximum re-encoded image bytes; cannot exceed 4 MiB |
| `FRIDGE_MAX_IMAGE_PIXELS` | `16000000` | Maximum decoded pixels; cannot exceed this default |
| `FRIDGE_UPLOAD_QUOTA_BYTES` | demo `67108864`; ordinary `1073741824` | Cumulative upload-storage byte budget |
| `FRIDGE_UPLOAD_QUOTA_FILES` | demo `128`; ordinary `4096` | Cumulative upload file-count budget |
| `FRIDGE_MAX_ACTIVE_REQUESTS` | `32` | Admitted requests through handler/response completion |
| `FRIDGE_MAX_ACTIVE_MUTATIONS` | `8` | Admitted mutations; must reserve capacity for reads |
| `FRIDGE_WRITE_RATE_WINDOW_MS` | `60000` | Write limiter window in milliseconds |
| `FRIDGE_WRITE_RATE_LIMIT` | `60` | Writes per client IP and board within the window |
| `FRIDGE_SUPERADMIN_PIN` | unset | Operator-only first-start eight-digit PIN input |
| `FRIDGE_SUPERADMIN_PIN_HASH` | unset | Alternative first-start scrypt-record JSON |
| `FRIDGE_DEMO` | unset | Set to `1` for an isolated public demo |
| `FRIDGE_DEMO_DATA_DIR` | unset | Required absolute dedicated root in demo mode |
| `FRIDGE_TRUST_PROXY` | unset | Set to `1` only with an explicitly trusted proxy list |
| `FRIDGE_TRUSTED_PROXIES` | unset | Comma-separated trusted socket IP addresses |

Production inactivity and reset intervals are five minutes and four hours. `FRIDGE_TEST_CONFIG=1` enables `FRIDGE_TEST_IDLE_MS` and `FRIDGE_TEST_RESET_MS` for disposable automated tests only; do not enable it on public or household deployments.

Keep every persistent path inside mounted storage. If changing the listener port, change both `PORT` and the container-side port mapping. Only enable forwarded-client-IP trust for an explicitly configured trusted reverse proxy; otherwise use the socket address for rate limiting. Write limits are distinct from PIN-guessing throttles and do not replace them.

## Upgrades

Stop writes and take a complete backup before pulling or rebuilding. Preserve the same mounted paths; test the candidate build against an isolated copy of data before replacing a public deployment. Verify boards, photos, roles, locks and signout after restart.

### Upgrade an existing token-era board without recreating it

1. Keep the original data mount, board JSON files, `boards.json` and uploads together. Do **not** delete/recreate boards, change slugs, or remove credential files to force setup. Keep rollback data and its matching image together.
2. Start the candidate against your isolated backup first. If this installation has never had an instance PIN, provision one through the operator environment (or hash input) described above. A valid existing instance credential always takes precedence; the environment is not a password-reset mechanism.
3. Open the root board directory and manually unlock as **Superadmin** with the instance PIN. Existing boards with no valid admin credential show **Initial board admin PIN** and **Set initial admin PIN**. Enter a new eight-digit board-admin PIN and submit. This initializes only the missing private credential; board IDs, slugs, titles, canvas content, theme, locks and uploaded files are retained. Nothing automatically changes editor access to open.
4. Follow that row's **Open /b/<slug>** link. Unlock as **Admin** with the new board-admin PIN. Open **Board settings**, select **Editor PIN required**, enter a **New editor PIN** and save. Legacy boards without an explicit editor mode default to PIN-protected viewing until an editor PIN is provisioned; old edit-token metadata is not authority. Share only the ordinary board URL and, separately, the editor PIN.
5. Verify content, photos and locked pieces, then sign out/reload and test both admin and editor unlock. Restart against the same mounted data and verify again before upgrading the live instance. PINs persist as private scrypt records; browser elevation does not survive reload or restart.

The supported API equivalent is `POST /api/selfhost/boards/<id>/admin-pin` with a JSON body containing an `adminPin` string and the live instance-owner `X-Fridge-Session` header. It is disabled in demo mode. Anonymous visitors, editors and board admins cannot initialize credentials. A supplied expired session returns 401; malformed PINs return 400; a valid existing admin credential returns 409 and is never replaced by this endpoint. Concurrent setup requests have only one winner. Credential-setup status is included in directory rows only for a live instance owner. Use HTTPS outside a trusted LAN and keep PINs/session credentials out of URLs, logs and browser storage.

If the setup form is absent because the board already has a valid admin PIN, use **Board settings → Change admin PIN**, supplying its current PIN. Missing-only initialization is not recovery for a forgotten configured PIN, and old tokens never bypass it.
