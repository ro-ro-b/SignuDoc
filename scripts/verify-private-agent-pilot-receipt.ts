import { readFile } from "node:fs/promises";
import { verifyPrivatePilotProof } from "../src/lib/agent-pilot-dual/native.ts";
import { sandboxReader } from "./agent-workflows/public-reader.ts";

const usage =
  "Usage: node --experimental-strip-types scripts/verify-private-agent-pilot-receipt.ts --proof /secure/path/proof.json --issuer 0x...";
const values = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!key?.startsWith("--") || !value) throw Error(usage);
  values.set(key.slice(2), value);
}
const proofPath = values.get("proof");
const issuer = values.get("issuer");
if (!proofPath || !issuer || values.size !== 2) throw Error(usage);

const proof = JSON.parse(await readFile(proofPath, "utf8"));
const { reader } = sandboxReader();
const receipt = await verifyPrivatePilotProof(proof, issuer, reader);
console.log(JSON.stringify({ verified: true, receipt }, null, 2));
