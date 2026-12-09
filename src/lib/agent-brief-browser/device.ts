import type { BriefEvent } from "../../../scripts/agent-briefs/protocol.mjs";
import type { SellerGrant } from "./protocol.ts";

export type QuoteAttempt = {
  reviewedHash: string;
  enrollment: BriefEvent | null;
  offer: BriefEvent;
};
export type DeviceGrant = {
  briefHash: string;
  privateKey: CryptoKey;
  grant: SellerGrant;
  attempt?: QuoteAttempt;
};
export type DeviceStore = (
  jobId: string,
  update?: (current: DeviceGrant | undefined) => DeviceGrant,
) => Promise<DeviceGrant | undefined>;

/** IndexedDB clones the nonextractable seller key. Each transaction adopts the first winner across tabs. */
export const deviceStore: DeviceStore = async (jobId, update) => {
  const storageError = () =>
    Error("Allow browser storage to connect this seller invitation.");
  if (!globalThis.indexedDB) throw storageError();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("signudoc-browser-quote-sellers", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("briefs");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(storageError());
  });
  try {
    return await new Promise<DeviceGrant | undefined>((resolve, reject) => {
      const tx = db.transaction("briefs", update ? "readwrite" : "readonly");
      const store = tx.objectStore("briefs");
      const read = store.get(jobId);
      let value: DeviceGrant | undefined;
      read.onsuccess = () => {
        value = read.result;
        if (update) {
          try {
            const next = update(value);
            if (value !== next) store.put(next, jobId);
            value = next;
          } catch (error) {
            tx.abort();
            reject(error);
          }
        }
      };
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(storageError());
      tx.onerror = () => reject(storageError());
    });
  } finally {
    db.close();
  }
};
