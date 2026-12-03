# FridgeShare

![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

A virtual fridge door for your household. Share sticky notes, letter magnets, photos, emoji, and drawings on a board.

No accounts. No tracking on household installations. Your data stays on your server. A dedicated public demo can separately opt into aggregate-only analytics; it is off by default (see the self-hosting guide).

## Access and Sharing

Share an ordinary board URL such as `https://your-server/b/kitchen-board`. URLs contain no credentials. PINs are exactly **eight ASCII digits**, entered as strings; leading zeroes are valid.

- **Superadmin:** operator-provisioned instance owner; creates and deletes boards and manages the instance.
- **Board admin:** manages their board's settings, theme, item locks and editor access, clears its contents, and can change their own admin PIN after unlocking.
- **Editor:** adds, changes, moves and removes unlocked pieces. A board admin chooses open editing or an editor PIN.
- **Viewer:** reads a PIN-protected board without unlocking. Locked content and safe links remain readable.

Only admins can lock or unlock pieces. Editors cannot modify, move, resize or delete locked pieces, including through bulk operations.

Unlock is manual. Explicit signout, reload or five minutes of inactivity removes elevated access; background polling does not keep it alive. Open boards return to ordinary editor access, while PIN-protected boards return to viewing. There is no remember-me or secret edit link.

## Self-Hosting

See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) for installation, storage, backup and public-demo guidance.

These changes are implemented in this source checkout, not yet published as a container image. Existing token-based images are not equivalent; old tokens no longer grant access. The self-hosting guide describes owner-only, in-place PIN initialization for existing boards. Use the source-build instructions below to test this version.

Download the container definition:

```sh
curl -fsSL https://raw.githubusercontent.com/nacho-labs-llc/fridgeshare/master/docker-compose.yml -o docker-compose.yml
```

For a published PIN-capable image, review its image and persistent volume, then provision the first-start PIN without putting it in shell history:

```sh
read -rsp 'Choose an 8-digit superadmin PIN: ' FRIDGE_SUPERADMIN_PIN; printf '\n'
export FRIDGE_SUPERADMIN_PIN
docker compose up -d
unset FRIDGE_SUPERADMIN_PIN
```

The default port is `4173`, and the downloaded Compose file stores data in `./data`. Open `http://localhost:4173`, manually unlock as superadmin, then create a board with its admin PIN and editor mode. Share only the ordinary board URL; share any editor PIN separately.

## Features

- **Letter magnets:** multicolor alphabet magnets with style presets
- **Sticky notes:** different paper styles and colors
- **Photos:** uploaded images with optional captions
- **Emoji and drawings:** large emoji magnets and dry-erase-style sketches
- **Themes:** admin-selected fridge surfaces
- **Item locks:** protect important pieces while allowing ordinary editing around them
- **Public demo:** the actual app with locked project notes and visitor editing, isolated from household data and reset every four hours

## Development

Requires Node.js **26+**. Install dependencies, including the runtime logger (`pino`) and image processor (`sharp`), before running:

```sh
npm ci
npm test
npm start
```

Build and run from source with Docker:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build
```

Set `FRIDGE_SUPERADMIN_PIN` in the launching environment on first start, including source builds. The server stores only its salted hash in `.pin-credentials.json` beside `boards.json`; existing credentials take precedence on subsequent starts. See the self-hosting guide for hash-only provisioning and isolated demo configuration.

## Architecture

- `core/`: board validation and mutation logic without I/O
- `apps/selfhost/`: HTTP server, authorization and file-backed storage
- `src/`: vanilla JavaScript browser client
- `server/`: startup entrypoint

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT — see [LICENSE](LICENSE).
