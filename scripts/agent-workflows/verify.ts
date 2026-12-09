import { readFile } from "node:fs/promises";
import { verifyWorkflowProof } from "../../src/lib/agent-workflows/native-proof.ts";
import { workflowPublicReader } from "./public-reader.ts";

const [proofPath, answerPath, trustedOwner] = process.argv.slice(2);
try {
  if (!proofPath || !answerPath || !trustedOwner || process.argv.length !== 5)
    throw Error(
      "Usage: node scripts/agent-workflows/verify.ts PROOF.json ANSWER.json TRUSTED_OWNER_ADDRESS",
    );
  const [proof, answer] = await Promise.all([
    readFile(proofPath, "utf8"),
    readFile(answerPath),
  ]);
  const receipt = JSON.parse(proof);
  const publicNetwork = workflowPublicReader(receipt.network);
  const result = await verifyWorkflowProof(
    receipt,
    answer,
    trustedOwner,
    publicNetwork.reader,
    publicNetwork.network,
  );
  console.log(JSON.stringify({ verified: true, ...result }, null, 2));
} catch (error) {
  console.error(
    "Verification incomplete:",
    error instanceof Error ? error.message : "Invalid receipt",
  );
  process.exitCode = 1;
}
