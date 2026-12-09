# Enrol an organisation to issue PDFs

A Dual Sandbox workspace owner can issue from their own SignuDoc installation after Dual confirms their organization, owner role and custodial wallet. Open **Issue a file**, review the original PDF, PNG or JPEG and publish it. Keep the issued file and share the verifier link from the same installation. A recipient can open that link without an account.

Recipients can verify the file and the publishing wallet against the recorded mint, including the original object state change. The verifier labels this as Sandbox issuance with an unreviewed legal identity. Keep the issuing service and its database available so its verifier can retrieve the detached signed receipts. The bundled First Quote Studio and Wattle Creek examples keep their historical receipts and identities.

Reviewed organisational identity follows the enrolment steps below. A workspace owner or MCP client cannot approve their own legal identity.

## How recipients verify signatures

For a hybrid receipt, the public checker verifies both ECDSA P-256 and ML-DSA-65 over the same document fingerprint, reference, issuer information and keys. It compares the signed receipt with the recorded fingerprint on Dual. Recipients can see the signature suite in the result. Earlier receipts use their original ECDSA signature. Each issuance has its own receipt keys. Version 4 Sandbox workspace receipts also sign the Dual organisation ID and publishing wallet. For reviewed organisations, the directory and the recorded publisher establish issuer authority. [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final)

The public checker ships a self-hosted ML-DSA module. Its source dependencies and integrity hashes are pinned in `scripts/pqc/package-lock.json`. Rebuild it with `npm ci --prefix scripts/pqc` and `npm run build --prefix scripts/pqc`. The unit suite checks the resulting module against an official NIST sample and OpenSSL. For the independent static checker, run `node scripts/statement/package-static.mjs` and deploy the resulting directory.

## Enrolment steps

1. Identify the issuing legal entity in an authoritative register. Record the legal name, registration number, register name and link to the specific public entry. An Australian reviewer can use [ABN Lookup](https://abr.business.gov.au/) for entity names and ABNs. Use a relevant regulator or accreditation register as well if the displayed claim includes a regulated or accredited status.
2. Establish the official hostname through an independent source connecting that legal entity to that domain. Retain the public evidence URL. Contact an authorised representative using an independently sourced channel and confirm their authority to delegate document issuance, the Dual organisation ID, issuing wallet and effective dates. A trading name, an email from a new contact or a logo on a PDF is insufficient evidence.
3. Have the organisation publish its delegation as JSON on its own HTTPS domain at `/.well-known/signudoc-issuer.json`. The fixed path takes no reference or file hash. Serve it directly with a JSON content type, anonymous cross-origin GET access and no redirects. Use the [fictional issuer declaration](https://icbmatrix-signudoc-sandbox.vercel.app/.well-known/signudoc-issuer.json) for its schema. The organisation controls this file and can narrow or revoke the delegation.
4. Add the reviewed entry to `public/verify/statement/issuer-directory.mjs`. Supply the independent register and domain evidence, review time, exact legal name, domain, network, organisation ID, wallet and validity window. Keep personal contacts and private review evidence outside public source. Add the precise declaration URL to the standalone verifier’s `connect-src` in `scripts/statement/static-host.json`. The integrated verifier derives its allowed declaration URLs from the directory. Exercise a correct PDF, a changed copy and a revoked declaration, then release the directory and both verifiers together.
5. The workspace owner can issue via the website or delegate issuance to an MCP client using the document-issuance permission. SignuDoc checks the active Dual session and owner role and binds each reserved file to the enrolled wallet. For a real organisation it checks the official delegation before writing to Dual. A recipient can verify without an account.

## Withdrawal and renewal

Set the declaration status to `revoked` to withdraw a delegation. SignuDoc can also revoke the reviewed directory entry independently if the recorded evidence becomes unreliable. Re-check the legal entity, domain and wallet before renewing or changing a registration. A fresh check shows the current result even when an earlier PDF still matches its signed receipt. Keep the old acceptance evidence when reviewing a change of identity or issuing wallet.

The organisation check relies on SignuDoc’s reviewed directory, the organisation’s independently identified HTTPS domain and the public Dual issuance record. An exact match identifies the issuer of those file bytes. The verifier does not assess the truth of a balance, qualification, employment claim or any other statement in the PDF.

## Encrypted backup and recovery for issuer-held PDFs

The backup option is available to a workspace owner when the operator sets `SIGNUDOC_DOCUMENT_IPFS_RPC_URL` to an approved Kubo RPC. Use HTTPS, or use loopback HTTP for a local node. `SIGNUDOC_DOCUMENT_IPFS_RPC_AUTHORIZATION` can supply the full request header value for the approved endpoint. Restrict RPC access to the SignuDoc service and keep the pinned repo available for as long as issuers need recovery. Use Kubo’s default balanced UnixFS layout and 256 KiB chunking with CIDv1 SHA-256 raw leaves. The proxy needs to allow the pin and exact CID read requests. SignuDoc reads the node's local content and checks the ciphertext returned for the exact CID before reporting a saved backup. Pinning keeps the copy on that node while it remains pinned and the node and its data are maintained.

For an independent second copy, configure `SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_URL` and, if required, `SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_AUTHORIZATION`. Use a node operated separately from the primary. Set `SIGNUDOC_DOCUMENT_IPFS_PRIMARY_NAME` and `SIGNUDOC_DOCUMENT_IPFS_REPLICA_NAME` to the storage labels owners should see. Set `SIGNUDOC_DOCUMENT_IPFS_RETENTION_OWNER` to the person, team or role responsible for maintaining the pins. Each configured node must support the exact pin lookup and offline CID read.

1. Open **Encrypted IPFS backup** on the issuance receipt, or on the issuer-held document in **Recent documents**. If prompted, choose the exact original PDF.
2. Select **Prepare backup**. Your browser checks the PDF against the issued receipt and encrypts it with a fresh AES-256-GCM key. SignuDoc calculates the content address from the encrypted bytes before a pin is created.
3. Select **Download recovery kit**, save the JSON file somewhere private, and select **Save encrypted backup**. The kit contains the address (CID), the ciphertext fingerprint and the decryption key. Keep the kit and the original PDF under your control. Someone who obtains both the kit and the encrypted copy can read the PDF.
4. Select **Check backup** to confirm each configured node still has the pin and returns the correct ciphertext. The health panel shows each result, its check time and the retention owner. Download the signed receipt and keep it with the private kit if you need to verify a recovery during an outage.
5. To recover, return to the same issued document, select your recovery kit and select **Recover PDF**. Your browser checks the encrypted copy, decrypts it and checks the PDF’s SHA-256 against the issued receipt before enabling **Download recovered PDF**. The recovered file matches the original byte for byte. If a save was interrupted, try recovering from the kit first. If the copy is still unavailable and you have the original PDF, choose both files and select **Resume backup** to save the same encrypted copy.

The backup index stores the reference, CID and ciphertext fingerprint. SignuDoc also keeps the most recent check result for each configured endpoint. When the primary copy is unavailable, SignuDoc tries the replica. The PDF and the recovery key stay with the issuer, and none of the backup steps writes to Dual. If the approved node and all copies of its pinned data are lost, the recovery kit alone cannot reconstruct the PDF. The CID can also be used to read the encrypted envelope from a retained Kubo repo. The recovery kit uses SignuDoc’s v1 `SDARCH` envelope format (`src/lib/dual-archive/envelope.ts`). Independent recovery should verify the kit’s `fileSha256` against the issued receipt and use it as the expected plaintext SHA-256.

To recover without the SignuDoc website, have the storage operator provide the encrypted bytes by reading the kit’s CID with `ipfs cat --offline <cid> > encrypted.bin` on the retained node. Separately obtain the PDF SHA-256 from the verified issuance receipt. From a SignuDoc checkout with Node.js 24, run the local recovery command with the private kit, encrypted copy, and that receipt fingerprint.

```sh
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module - recovery.json encrypted.bin "$receipt_sha256" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
import { decryptArchivePdf } from "./src/lib/dual-archive/crypto.ts";
import { documentBackupKit } from "./src/lib/demo-statement/document-backup-contract.ts";
const [kitFile, encryptedFile, receiptSha256] = process.argv.slice(2);
const kit = documentBackupKit.parse(JSON.parse(readFileSync(kitFile, "utf8")));
if (kit.fileSha256 !== receiptSha256) throw new Error("Kit and receipt differ.");
const pdf = decryptArchivePdf(readFileSync(encryptedFile), kit.recoveryKey, {
  sealedPdfSha256: receiptSha256,
  ciphertextSha256: kit.ciphertextSha256,
});
try {
  writeFileSync("recovered.pdf", pdf, { flag: "wx", mode: 0o600 });
} finally {
  pdf.fill(0);
}
JS
```
