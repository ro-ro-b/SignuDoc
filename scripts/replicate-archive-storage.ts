import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { assertArchiveEnvelope } from "../src/lib/dual-archive/crypto.ts";
import {
  archiveRpcEndpoint,
  readArchiveResponse,
} from "../src/lib/dual-archive/ipfs.ts";
import {
  ARCHIVE_MAX_ASSET_BYTES,
  decodeArchiveAsset,
} from "../src/lib/dual-archive/proof.ts";
import {
  archiveStorageTargetSchema,
  type ArchiveStorageTarget,
} from "../src/lib/dual-archive/storage-terms.ts";
import { readLocalFile, readPinnedArchive } from "./confirm-archive-storage.ts";

const run = promisify(execFile);
// Allow up to 2 MiB of CAR, UnixFS and directory overhead above the asset limit.
const MAX_CAR_BYTES = ARCHIVE_MAX_ASSET_BYTES + 2 * 1024 * 1024;
const usage =
  "node scripts/replicate-archive-storage.ts --target <target.json> (--car <original.car> | --source-rpc <Kubo URL>) --rpc <destination Kubo URL> [--kubo <ipfs binary>]";

type Input = {
  target: ArchiveStorageTarget;
  rpc: string;
  car?: string;
  sourceRpc?: string;
  kubo?: string;
};

async function rpc(
  endpoint: URL,
  name: string,
  params: Record<string, string>,
  limit: number,
  body?: FormData,
) {
  const url = new URL(`/api/v0/${name}`, endpoint);
  url.search = new URLSearchParams(params).toString();
  return readArchiveResponse(
    await fetch(url, {
      method: "POST",
      body,
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(30_000),
    }),
    limit,
  );
}

async function peerId(endpoint: URL) {
  const { ID } = JSON.parse((await rpc(endpoint, "id", {}, 32768)).toString());
  if (typeof ID !== "string" || !/^[a-zA-Z0-9]{32,128}$/.test(ID))
    throw new Error("Kubo peer identity unavailable.");
  return ID;
}

function checkImport(response: Buffer, root: string) {
  // One exact root, no pin error. JSON.parse also rejects multiple root records.
  const record = JSON.parse(response.toString()).Root;
  if (record?.Cid?.["/"] !== root || record.PinErrorMsg !== "")
    throw new Error("Original recursive root was not imported.");
}

async function verifiedCar(
  car: Buffer,
  target: ArchiveStorageTarget,
  kubo: string,
) {
  const [, , root, ...names] = target.ipfsPath.split("/");
  const dir = await mkdtemp(join(tmpdir(), "signudoc-replica-"));
  const signal = AbortSignal.timeout(120_000);
  const local = async (...args: string[]) =>
    (
      await run(kubo, ["--offline", "--enc=json", ...args], {
        env: {
          NODE_ENV: process.env.NODE_ENV,
          PATH: process.env.PATH,
          IPFS_PATH: join(dir, "repo"),
          IPFS_CHECK_UPDATE: "false",
          IPFS_TELEMETRY: "off",
        },
        signal,
        encoding: "buffer",
        maxBuffer: MAX_CAR_BYTES,
      })
    ).stdout;
  try {
    await local("init", "--empty-repo");
    await local("config", "--json", "AutoConf.Enabled", "false");
    const file = join(dir, "input.car");
    await writeFile(file, car, { mode: 0o600, flag: "wx" });
    // Pinning in an initially empty, offline repo checks the complete DAG.
    checkImport(await local("dag", "import", "--pin-roots=true", file), root);
    await local("repo", "verify");
    let path = `/ipfs/${root}`;
    for (const name of names) {
      const parent = JSON.parse((await local("dag", "get", path)).toString());
      if (parent.Links?.length !== 1 || parent.Links[0].Name !== name)
        throw new Error("Archive directory contains other content.");
      path += `/${name}`;
    }
    const stat = JSON.parse((await local("files", "stat", path)).toString());
    if (stat.Type !== "file" || stat.Size > ARCHIVE_MAX_ASSET_BYTES)
      throw new Error("Expected a bounded archive file.");
    assertArchiveEnvelope(
      decodeArchiveAsset(await local("cat", path), target.assetSha256),
    );
    // An input CAR can include unrelated blocks. Only send blocks reachable
    // from the verified root to the operator's repository.
    return await local("dag", "export", root);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function replicateArchiveStorage(input: Input) {
  const target = archiveStorageTargetSchema.parse(input.target);
  if (Boolean(input.car) === Boolean(input.sourceRpc))
    throw new Error("Select exactly one archive source.");
  const destination = archiveRpcEndpoint(input.rpc);
  const source = input.sourceRpc
    ? archiveRpcEndpoint(input.sourceRpc)
    : undefined;
  const root = target.ipfsPath.split("/")[2];
  const destinationPeerId = await peerId(destination);
  if (source && (await peerId(source)) === destinationPeerId)
    throw new Error("Source and destination are the same Kubo peer.");
  const car = source
    ? await rpc(source, "dag/export", { arg: root }, MAX_CAR_BYTES)
    : await readLocalFile(input.car!, false, MAX_CAR_BYTES);
  const verified = await verifiedCar(car, target, input.kubo ?? "ipfs");
  const form = new FormData();
  form.append("file", new Blob([Uint8Array.from(verified)]), "archive.car");
  try {
    checkImport(
      await rpc(
        destination,
        "dag/import",
        {
          "pin-roots": "true",
          "fast-provide-root": "false",
          "fast-provide-dag": "false",
        },
        16384,
        form,
      ),
      root,
    );
    const assetBytes = await readPinnedArchive(target, destination.href);
    if ((await peerId(destination)) !== destinationPeerId) throw new Error();
    return {
      schema: "signudoc-archive-replica-v1",
      checkedAt: new Date().toISOString(),
      destinationPeerId,
      ipfsPath: target.ipfsPath,
      assetSha256: target.assetSha256,
      assetBytes,
      recursivePin: true,
    };
  } catch {
    throw new ReplicaOutcomeError(
      "A destination import was attempted. Reconcile the recursive pin and asset on the selected node.",
    );
  }
}

class ReplicaOutcomeError extends Error {}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { values } = parseArgs({
      options: {
        target: { type: "string" },
        rpc: { type: "string" },
        car: { type: "string" },
        "source-rpc": { type: "string" },
        kubo: { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(usage);
      console.log(
        "Requires Kubo on this machine and an authorized destination Kubo API. A successful readback reports the observed pin. Storage term commitments are signed separately.",
      );
    } else {
      if (!values.target || !values.rpc) throw new Error();
      const target = JSON.parse(
        (await readLocalFile(values.target)).toString(),
      );
      console.log(
        JSON.stringify(
          await replicateArchiveStorage({
            target,
            rpc: values.rpc,
            car: values.car,
            sourceRpc: values["source-rpc"],
            kubo: values.kubo,
          }),
        ),
      );
    }
  } catch (error) {
    console.error(
      error instanceof ReplicaOutcomeError
        ? error.message
        : "Replica preparation failed. Check Kubo, the exact target, the original single-archive CAR and the selected peer endpoints.",
    );
    process.exitCode = 1;
  }
}
