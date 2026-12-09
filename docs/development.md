# Development

Use the [one-command install](../README.md#run-all-three-apps) to exercise the three product profiles together. To work on one Next.js process, install Node 24 and Docker Compose, then run `npm ci` from the checkout. Run `cp .env.example .env`, generate an installation-specific authentication secret and configure the local database URL. Start the development database with `npm run db:start`, then run `npm run dev`.

Run `npm run typecheck`, `npm run lint` and `npm test` for source checks. The CI workflow also runs database-backed and browser tests. The Local installer workflow builds from a fresh checkout with fresh volumes and exercises the Compose stack. [Sandbox walkthrough](dual-release-quickstart.md)
