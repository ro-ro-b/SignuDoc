// A stand-in for Dual (accounts, organizations, Sandbox balance and faucet)
// for a production build run and tested on this machine. Point the app at
// it with DUAL_WORKSPACE_STAND_IN_URL=http://127.0.0.1:<port>; the app
// refuses that setting anywhere but on localhost. Runs until stopped.
//
//   GET /health                  200 once listening
//   GET /outbox?email=<address>  the codes and invitation links "Dual"
//                                emailed, newest last (kind "invite": the link)
//
// Nothing here reaches the network. See src/lib/dual-workspace/stand-in.ts.

import { startDualStandInServer } from "../../src/lib/dual-workspace/stand-in.ts";

const port = Number(process.env.E2E_DUAL_PORT ?? 3199);
const server = await startDualStandInServer(port);

console.log(`[dual stand-in] Dual at ${server.url} (identity and sandbox)`);

async function stop() {
  await server.close();
  process.exit(0);
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
