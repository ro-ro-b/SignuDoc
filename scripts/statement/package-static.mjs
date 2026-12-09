// Assemble the independent public verifier from the same source as the product.
// Create a fresh directory so an old release cannot leave stale verifier assets.
import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const output = await mkdtemp(join(tmpdir(), "signudoc-statement-check-"));
const publicRoot = new URL("../../public/verify/", import.meta.url);
await cp(new URL("statement/", publicRoot), output, { recursive: true });
await mkdir(join(output, "pqc"));
await cp(
  new URL("pqc/ml-dsa-65.mjs", publicRoot),
  join(output, "pqc/ml-dsa-65.mjs"),
);
await cp(
  new URL("static-host.json", import.meta.url),
  join(output, "vercel.json"),
);
console.log(output);
