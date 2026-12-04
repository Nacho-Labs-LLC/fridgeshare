# Contributing

## Running locally

Node.js 26+ required. Install the locked dependencies first. The server uses
`pino` for logging and `sharp` for bounded image decoding and re-encoding.

```sh
npm ci
npm run check          # syntax and full Node unit/API suite
npx playwright install chromium
CI=1 npm run test:e2e  # full Chromium browser suite
npm run test:runtime  # Docker build/persistence/demo smoke (requires Docker daemon)
npm start             # start the server at http://localhost:4173
```

## Project layout

- `core/` - board state validation, normalization, and patch logic
- `apps/selfhost/` - HTTP server and file-backed storage
- `src/` - browser client
- `test/` - test suite (Node native test runner)

## Guidelines

- Prefer Node.js built-ins; add production dependencies only for a concrete need.
- Run the applicable check, browser and runtime gates before opening a PR; report unavailable gates rather than claiming they passed.
- Follow the existing style: no bundler, no TypeScript, no frameworks.
- Core logic (`core/`) must stay I/O-free and focused on board state behavior.

## Pull requests

Open a PR against `master`. Include a clear description of what changed and why. For significant changes, open an issue first to discuss the approach.
