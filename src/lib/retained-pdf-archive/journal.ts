import { queryOne, type DbExecutor } from "../db/connection.ts";
import type { ArchiveProvider } from "../dual-archive/storage.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import type {
  RetainedPdfRecord,
  RetainedPdfRecordIdentity,
} from "./service.ts";

const archives = "public.signudoc_retained_pdf_archives";
const copies = "public.signudoc_retained_pdf_copies";
const owns = (alias: string) =>
  `${alias}.network = $1 and ${alias}.workspace_id = $2 and ${alias}.product = $3 and ${alias}.resource_id = $4`;

export type CopyRow = {
  state: "waiting" | "pending" | "refused" | "verified";
  asset_id: string | null;
  opaque_name: string | null;
  ipfs_path: string | null;
  verified_at: string | null;
};

type ArchiveRow = {
  organization_id: string;
  pdf_sha256: string;
  byte_length: number;
  ciphertext_sha256: string;
  asset_sha256: string;
  gcs: CopyRow;
  ipfs: CopyRow;
};

export const archiveKey = (record: RetainedPdfRecordIdentity) =>
  ["sandbox", record.workspaceId, record.product, record.resourceId] as const;

export const readArchive = (
  db: DbExecutor,
  record: RetainedPdfRecordIdentity,
) =>
  queryOne<ArchiveRow>(
    db,
    `select a.organization_id,a.pdf_sha256,a.byte_length,a.ciphertext_sha256,a.asset_sha256,
            to_jsonb(gcs) as gcs,to_jsonb(ipfs) as ipfs
       from ${archives} a
       join ${copies} gcs using (network,workspace_id,product,resource_id)
       join ${copies} ipfs using (network,workspace_id,product,resource_id)
      where ${owns("a")} and gcs.provider='gcs' and ipfs.provider='ipfs'`,
    archiveKey(record),
  );

export async function reserveArchive(
  db: DbExecutor,
  record: RetainedPdfRecord,
  stage: {
    ciphertextSha256: string;
    assetSha256: string;
    keySealed: Buffer;
    asset: Buffer;
  },
) {
  await db.query(
    `with reserved as (
       insert into ${archives}
         (network,workspace_id,product,resource_id,organization_id,pdf_sha256,byte_length,
          ciphertext_sha256,asset_sha256,key_sealed,staging_asset)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (network,workspace_id,product,resource_id) do nothing
       returning network,workspace_id,product,resource_id
     )
     insert into ${copies} (network,workspace_id,product,resource_id,provider)
       select network,workspace_id,product,resource_id,provider
         from reserved cross join (values ('gcs'), ('ipfs')) as providers(provider)`,
    [
      ...archiveKey(record),
      record.organizationId,
      record.sha256,
      record.byteLength,
      stage.ciphertextSha256,
      stage.assetSha256,
      stage.keySealed,
      stage.asset,
    ],
  );
}

// The committed state change is the one-use right to send this provider upload.
// A crash or lost answer leaves it pending for read-only reconciliation.
export async function claimUpload(
  db: DbExecutor,
  record: RetainedPdfRecord,
  provider: ArchiveProvider,
  opaqueName: string,
) {
  return queryOne<{ staging_asset: Buffer; opaque_name: string }>(
    db,
    `update ${copies} c set state='pending', opaque_name=coalesce(c.opaque_name,$6)
       from ${archives} a
      where ${owns("c")} and ${owns("a")} and c.provider=$5
        and c.state in ('waiting','refused') and a.staging_asset is not null
      returning a.staging_asset,c.opaque_name`,
    [...archiveKey(record), provider, opaqueName],
  );
}

export async function markUploadRefused(
  db: DbExecutor,
  record: RetainedPdfRecord,
  provider: ArchiveProvider,
) {
  await db.query(
    `update ${copies} c set state='refused'
      where ${owns("c")} and c.provider=$5 and c.state='pending' and c.asset_id is null`,
    [...archiveKey(record), provider],
  );
}

export async function bindAssetId(
  db: DbExecutor,
  record: RetainedPdfRecord,
  provider: ArchiveProvider,
  id: string,
) {
  const bound = await db.query(
    `update ${copies} c set asset_id=$6,state=case when state='refused' then 'pending' else state end
      where ${owns("c")} and c.provider=$5 and (
        (c.state in ('pending','refused') and c.asset_id is null) or c.asset_id=$6
      )`,
    [...archiveKey(record), provider, id],
  );
  if (bound.rowCount !== 1)
    throw new TenantError("mismatch", "The archive asset identity changed.");
}

export async function confirmCopy(
  db: DbExecutor,
  record: RetainedPdfRecord,
  provider: ArchiveProvider,
  evidence: { id: string; ipfsPath: string | null },
) {
  const confirmed = await db.query(
    `update ${copies} c set state='verified',ipfs_path=$7,verified_at=coalesce(verified_at,now())
      where ${owns("c")} and c.provider=$5 and c.asset_id=$6 and (
        c.state='pending' or (c.state='verified' and c.ipfs_path is not distinct from $7)
      )`,
    [...archiveKey(record), provider, evidence.id, evidence.ipfsPath],
  );
  if (confirmed.rowCount !== 1)
    throw new TenantError("mismatch", "The archive copy identity changed.");
}

export async function clearVerifiedStage(
  db: DbExecutor,
  record: RetainedPdfRecord,
) {
  await db.query(
    `update ${archives} a set staging_asset=null
      where ${owns("a")} and staging_asset is not null
        and (select count(*) from ${copies} c where ${owns("c")} and c.state='verified')=2`,
    [...archiveKey(record)],
  );
}

export const readSealedKey = (db: DbExecutor, record: RetainedPdfRecord) =>
  queryOne<{ key_sealed: Buffer }>(
    db,
    `select key_sealed from ${archives} a where ${owns("a")}`,
    archiveKey(record),
  );
