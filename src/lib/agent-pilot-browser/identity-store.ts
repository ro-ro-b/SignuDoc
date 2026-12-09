import { generateSeller, type SellerKey } from "./protocol.ts";

// CryptoKey objects are structured-cloned to IndexedDB without exporting the signing key.
async function openStore() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("signudoc-seller-identities", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("runs");
    request.onerror = () =>
      reject(Error("Allow browser storage to connect your seller."));
    request.onsuccess = () => resolve(request.result);
  });
}
async function chooseKey(
  runId: string,
  candidate?: SellerKey,
): Promise<SellerKey | null> {
  const db = await openStore();
  try {
    return await new Promise<SellerKey | null>((resolve, reject) => {
      const tx = db.transaction("runs", candidate ? "readwrite" : "readonly"),
        store = tx.objectStore("runs");
      const read = store.get(runId);
      let chosen: SellerKey | null = null;
      read.onsuccess = () => {
        chosen = read.result ?? candidate ?? null;
        if (!read.result && candidate) store.add(candidate, runId);
      };
      tx.oncomplete = () => resolve(chosen);
      tx.onabort = () =>
        reject(Error("The seller key could not be saved in this browser."));
      tx.onerror = () =>
        reject(Error("The seller key could not be read in this browser."));
    });
  } finally {
    db.close();
  }
}
export const existingSeller = (runId: string) => chooseKey(runId);
export async function getOrCreateSeller(runId: string): Promise<SellerKey> {
  const current = await existingSeller(runId);
  if (current) return current;
  const saved = await chooseKey(runId, await generateSeller());
  if (!saved) throw Error("The seller key was not saved.");
  return saved;
}
