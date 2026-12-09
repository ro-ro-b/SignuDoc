// Lowercase unpadded base32 for [CIDv1, raw or dag-pb, sha2-256, 32, digest].
// The seventh symbol spans the byte-length field and the digest. The final
// symbol has two zero padding bits. Reject aliases and arbitrary IPFS paths.
export function archiveCidIsValid(cid: unknown): cid is string {
  return (
    typeof cid === "string" &&
    cid.length === 59 &&
    /^b(?:afkrei|afybei)[a-h][a-z2-7]{50}[aeimquy4]$/.test(cid)
  );
}
