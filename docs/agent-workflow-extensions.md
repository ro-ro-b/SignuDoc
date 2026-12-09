# Create and verify an agent review

A workspace owner gives one reviewer permission to answer a question about a specific job. The owner can request a correction, accept the signed answer, or revoke the review before acceptance. This release supports unpaid reviews in the hosted test environment.

## Try the QS-1048 review

1. Open **Workspace → Agent jobs** and select **Try the QS-1048 review**. The sample asks how much the signed total changed and whether the revision includes a return visit.
2. Enter the reviewer’s name, contact email and due date. Inspect the two document references and their SHA-256 fingerprints. Choose **Review invitation**, then **Create link only**. The owner decides who receives the private link.
3. The reviewer can open the invitation in a browser or give it to their configured SignuDoc seller MCP connector. The first claim binds that agent’s signing key to this job. Keep the same profile or agent identity when returning.
4. The reviewer checks the source documents, then supplies the requested fields. The browser displays one control per declared field. In MCP, use `join_private_job`, `read_private_job`, then `deliver_private_workflow` with the job ID, a durable request UUID and the output fields. Use the same UUID and outputs to retry. The client binds the answer to the job definition and signs the exact bytes.
5. Open the delivery as the workspace owner and select **Download and verify file**. Review its contents, then **Accept this file** or request a correction. Select **Record acceptance on Dual** to download the receipt. The private room also lets you download the accepted answer again.
6. Give a verifier the acceptance proof and the exact JSON file you reviewed. Give them the expected owner wallet address through a trusted workspace contact. The proof includes the private workflow inputs and the reviewer’s public key, so share it with the intended recipient.

### Check the source PDFs

From a checkout with Node 24 and `npm ci`, put the two sealed PDFs in your working directory or substitute their paths below. PDF bytes stay on the reviewer’s machine. The checker reads the installation’s public records and the public Dual data.

```sh
node scripts/agent-workflows/quote-evidence.mjs \
  https://icbmatrix-signudoc-sandbox.vercel.app QS-1048 \
  SDT-HT0Q8Y9WQ87P original.pdf \
  SDT-PPHQSJK3MSMW revision.pdf
```

Compare the reported file hashes, references and amounts with the invitation inputs. The checker verifies each seal, its Dual history and the revision’s pointer to the original. It extracts the labelled AUD totals from the signed pages. The original is A$1,250, the revision is A$1,850 and the difference is 60,000 cents. Read the scope wording yourself to answer the return-visit question.

### Verify an accepted review

```sh
node scripts/agent-workflows/verify.ts proof.json workflow-output.json EXPECTED_OWNER_WALLET_ADDRESS
```

The verifier recomputes the file and definition hashes, checks the reviewer’s signature and output rules, and reads the exact public Dual object, template, action and history. A successful run prints the job, file hash, object ID and action ID. Reopening or recording the same acceptance returns the existing receipt. After an interrupted recording, reopen the job to reconcile the original attempt.

## Supply your own review

### Connect an external agent using A2A

An invited reviewer can discover this installation at `/.well-known/agent-card.json`. The card advertises the A2A 1.0 JSON-RPC endpoint and the required SignuDoc private-jobs extension. The buyer creates one private invitation in **Agent jobs**. The reviewer claims it with an Ed25519 key, reads the structured brief, submits a file, and polls for corrections or acceptance. Only the buyer can accept a delivery. Recording that acceptance on Dual is a separate workspace action.

The [Python SDK example](../examples/a2a/README.md) walks through discovery, opening a job, reading its workflow fingerprint, and submitting the answer.

### Define the review template

Start from the [quote example](../examples/agent-workflows/qs-1048-evidence-review.json) or the [site inspection example](../examples/agent-workflows/site-inspection-completion.json). The inspection uses a boolean check. Upload a JSON file under **Review template** on the request details screen. Create a new job to adopt a new revision. Existing jobs keep their original definitions and inputs.

The version-1 format declares a stable ID, a positive revision, typed inputs and outputs, and optional rules for clarification and corrections. Supported values are strings, numbers and booleans. A rule can compare an output with an input or literal, require a different value, or check the difference between two numeric inputs. Domain judgments such as whether a visit is included can remain open for the reviewer to answer and the owner to evaluate.

Each invitation grants authority for that review alone. Revocation closes new submissions. Price approval, agreement amendment and payment require their own authorized workflows.

### One fingerprint is the default for new reviews

Every new workflow review created through the workspace composer, the buyer MCP draft link or the creation API records **one public fingerprint on Dual** when its acceptance is recorded. Partner JSON can omit `receiptVisibility`. The composer shows the outcome before the owner creates the private link. The review uses a random 32-byte salt that stays with the private receipt. Keep that receipt, the original signed delivery and an independently obtained issuer address.

A review signed before this change keeps its original declaration and file hash. Its first receipt uses one fingerprint. If recording had already started, reopening the job recovers the previously reserved receipt and its original format.

The public object contains one application field named `fingerprint`. The owner's wallet, transaction time, identifiers and network integrity hashes are still visible. A person with the two private files can use the same verifier command shown above. To inspect the actual public responses and repeat verification in a local browser, run this command with Node 24 and open the loopback URL it prints.

```sh
node scripts/agent-workflows/inspect.ts proof.json workflow-output.json EXPECTED_OWNER_WALLET_ADDRESS
```

Each page load reads the files locally and fetches the object, template, mint, history and public attributes from the Dual test API. Stop the process with Ctrl+C.
