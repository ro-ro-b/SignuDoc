import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

import next from "next";

import {
  runLocalSettlement,
  settlementPath,
} from "./settle-agreements.mjs";

const { host, hostname, origin, port, protocol } = new URL(process.env.APP_URL);
const localWorker =
  process.env.SIGNUDOC_LOCAL_AGREEMENT_WORKER === "1" &&
  process.env.SIGNUDOC_LOCAL_INSTALL === "1" &&
  process.env.SIGNUDOC_APP === "agreements" &&
  process.env.DUAL_WORKSPACE_NETWORK === "sandbox" &&
  hostname === "localhost" &&
  protocol === "http:";
const controller = localWorker ? new AbortController() : null;
let workerSecret;
if (localWorker) {
  workerSecret = (await readFile("/run/signudoc/agreement-worker/secret", "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(workerSecret))
    throw new Error("The installation's agreement settlement key is invalid.");
  process.env.SIGNUDOC_LOCAL_AGREEMENT_WORKER_SECRET = workerSecret;
}

// Preserve the exact public loopback origin inside route handlers. Next
// constructs request URLs from the configured hostname and port. Bind to the
// container interface separately so Docker can forward the host loopback port.
const app = next({ dev: false, hostname, port: Number(port) });
await app.prepare();
const handler = app.getRequestHandler();
const server = createServer((request, response) => {
  // The host port is loopback-only. Also reject noncanonical hosts, including
  // requests sent to an unrelated DNS name that resolves to loopback.
  if (request.headers.host !== host) {
    response.writeHead(421).end("Open the configured SignuDoc address.");
    return;
  }
  if (request.url?.split("?", 1)[0] === settlementPath &&
      (!localWorker || request.socket.remoteAddress !== "127.0.0.1")) {
    response.writeHead(404).end();
    return;
  }
  for (const name of [
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-forwarded-proto",
  ]) {
    delete request.headers[name];
  }

  handler(request, response).catch((error) => {
    console.error("[install] Request failed:", error);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
});

server.listen(Number(port), "0.0.0.0", () => {
  console.log(`[install] ${process.env.SIGNUDOC_APP}: ${process.env.APP_URL}`);
  if (controller) {
    console.log("[install] Local agreement settlement is scheduled.");
    void runLocalSettlement(origin, workerSecret, controller.signal);
  }
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    controller?.abort();
    server.close(() => process.exit(0));
  });
}
