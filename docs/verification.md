# Verify a SignuDoc document or receipt

Start with the exact file you received and the SignuDoc verification link or reference shared with it. The result shows which checks apply to that type of record.

| Record | What to check |
| --- | --- |
| **Issued PDF, PNG or JPEG** | The file fingerprint matches the signed receipt. For a version 3 or 4 receipt, both ML-DSA-65 and ECDSA P-256 signatures pass and the receipt fingerprint matches the Dual record. Earlier receipts display the checks for their original format. |
| **Sealed agreement** | The sealed PDF matches the completed agreement. For an agreement sealed with ML-DSA-65, look for the seal passing and the agreement matching the Dual record. Choose the `.signudoc` verification bundle, or add the holder receipt before choosing the sealed PDF. |
| **Accepted agent review** | Verify the signed delivery in SignuDoc. For a published acceptance, compare the exact accepted delivery and receipt, then check the receipt fingerprint, object ID and completed mint action on Dual. |

Use the verifier link the sender provided. On the issuing installation, the Issuance verifier is at `/verify/statement/index.html`. On the Agreements installation, the sealed-agreement verifier is at `/verify/tenant`. A reference can identify a receipt held by that installation. [Verify a paired review](guides/paired-sandbox-review.md#check-the-receipt-yourself)

## Document issuance

Open the issuer’s verifier link and choose the exact PDF, PNG or JPEG you received. A reference in the link lets the checker retrieve the detached receipt from the issuing installation. For versions 3 and 4, look for the matching SHA-256 file fingerprint, both ECDSA P-256 and NIST FIPS 204 ML-DSA-65 receipt signatures, and confirmation against the public issuance on Dual. Earlier receipts verify in their original format.

Version 4 Sandbox receipts bind the issuing organisation and its publishing wallet. A wallet match establishes the Sandbox publisher. Legal identity requires its own issuer evidence. For tracked receipts, **Current** describes the version status at the time of the check. [Receipt formats](product-mcp.md#receipt-format-and-fingerprints) · [Issuer enrolment](issuer-enrolment.md)

An enrolled Mainnet workspace owner issues from the browser after authorising the network fees for the specific file and purpose. **Issued** in the workspace means Dual confirmed publication of the signed receipt. The public verifier checks the file fingerprint, receipt signatures and Mainnet record. In a Mainnet result, **Version status** is unavailable. Ask the issuer about newer versions or withdrawals.

### What the issuer is confirming

Select the purpose when you issue a file. The signed receipt identifies that purpose and the exact file. Include any details a recipient will rely on in the file itself. The private workspace title helps the issuer find a record.

| Purpose | What to include and check |
| --- | --- |
| Student transcript | The registrar checks the source against the student record. The recipient checks the issuing institution, the student and the record date before relying on the grades. |
| Artwork approval | Identify the approved revision and print job. The printer checks the production file before printing. |
| Rental condition | Include the asset, inspection date and relevant photos in the condition report. The renter or operator can check the same report at return. |
| Construction inspection | Identify the site, stage, date and inspected work. The project manager can check the file the inspector issued. |
| Image licence | Include the licensed work, permissions, territory and expiry in the issued licence. The publisher checks those terms and the licensor’s authority. |
| Insurance claim | Identify the claim and the evidence the assessor reviewed. The claim decision remains with the insurer. |
| Product recall | Include the affected product, lots and instructions. A retailer can check that it received the issuer’s current notice. |
| Art certificate | Include the work, identifying marks, photographs and the issuer’s statement. A buyer can check which certificate the gallery issued. |

For a single image, share the original file and the verifier link together. A crop, screenshot or recompressed copy has different bytes. For several photos or terms that need to travel with a picture, issue one PDF containing the whole report. The receipt identifies what the issuer supplied. Capture history, ownership and institutional authority need their own evidence.

## Agreements

New agreements use the installation’s configured PDF seal. The standard installation generates an ML-DSA-65 sealing identity.

1. Download the `.signudoc` verification bundle from the completed agreement or the signing guest’s completion email. The bundle contains the sealed PDF and holder receipt.
2. Open **Verify sealed agreement** and choose the bundle. With separate files, select **Add a holder receipt** before choosing the matching sealed PDF. Earlier public agreements can still use their original verification link and sealed PDF.
3. Read **File unchanged since sealing** and the separate checks for **PDF seal (NIST FIPS 204 ML-DSA-65)** and the **agreement record** on Dual. A historical RSA seal can pass as **PDF seal (RSA)** against its original certificate. On other installations the verifier reports the seal it checked. Read the agreement version result separately when deciding whether its terms still apply.
4. If the verifier says **PDF differs from the sealed copy**, ask the sender for the original verification bundle or the matching sealed PDF and holder receipt.

After holder verification, newly recorded agreements on the test network and Mainnet show **Agreement type**, such as **Service quote amendment**. The receipt’s private snapshots bind the type to their fingerprints on Dual, and earlier receipts verify in their original format.

Use SignuDoc Verify for the seal and recorded agreement checks. If you also inspect the PDF with a different reader, it needs support for the signature algorithm and certificate chain in the file. [Send and verify an agreement](dual-tenant-sending.md#verifying-a-new-signed-agreement) · [Installation seals and historical certificates](self-hosting.md#signed-pdfs-and-the-seal)

## Fingerprints, signatures and publication

New publications use generic labels for Dual objects and opaque names for templates and encrypted assets on each supported network. The workspace and the holder’s signed receipt carry the document or job type. Existing records verify using their original names. Dual still exposes network metadata such as record IDs, owners, timestamps and action history.

- **SHA-256 fingerprint.** SignuDoc computes a digest of the exact bytes. The verifier can compare the digest of the PDF you hold with the one recorded for issuance or sealing. Exporting, editing or re-saving the file can change its fingerprint. Keep the original downloaded PDF.
- **Digital signature.** SignuDoc uses NIST FIPS 204 ML-DSA-65 alongside ECDSA P-256 on version 3 and 4 issuance receipts. Agreements configured for post-quantum sealing use ML-DSA-65 on the PDF seal. For the ML-DSA-65 CMS seal, SHA-512 covers the signed PDF byte ranges. SHA-256 remains the fingerprint used for the whole file and applicable receipt, certificate and record comparisons. Agents delivery signatures use Ed25519. FIPS 204 specifies the signature algorithm. Validation of a cryptographic module, transport security and Dual network authorisation each require separate evidence. [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) · [Issuer enrolment and receipt checks](issuer-enrolment.md)
- **Dual record.** The verifier compares the receipt fingerprint or completed agreement with its corresponding network record. For private agent reviews, the public record includes an acceptance fingerprint. The private proof and exact accepted file can be checked by the intended recipient. [Private agent commerce receipts](private-agent-commerce-receipts.md) · [Agent review verification](agent-workflow-extensions.md#verify-an-accepted-review)

## Recovery

In Issuance or Agreements, open **More → Guides → Proof and recovery**. Follow the recovery instructions for the archive or backup you set up and retain its recovery information. After recovering the file, run the same verifier with the original reference and compare the result with your existing receipt.

The proof and recovery guide is at `/workspace/proof-and-recovery` on your Issuance or Agreements app. An installation restore needs the matching database, stored files and keys. An issuer-held encrypted archive also needs the original recovery key and a retained copy of the ciphertext. Reopen the exact verification link after recovery. [Installation backup and restore](backup-and-restore.md) · [Issuer-held backup and recovery](issuer-enrolment.md#encrypted-backup-and-recovery-for-issuer-held-pdfs)
