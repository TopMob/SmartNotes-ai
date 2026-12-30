import { openDB } from "idb";
import { getLocalUserScope } from "@/features/auth/lib/local-user-scope";

function mediaDB() {
  return openDB("smartnotes-local-media", 1, {
    upgrade(db) { db.createObjectStore("media"); },
  });
}

export async function storeLocalMedia(id: string, blob: Blob, scope = getLocalUserScope()) {
  const db = await mediaDB();
  try { await db.put("media", blob, [scope, id]); }
  finally { db.close(); }
}

export async function getLocalMedia(id: string, scope = getLocalUserScope()): Promise<Blob | null> {
  const db = await mediaDB();
  try {
    const blob = await db.get("media", [scope, id]);
    // Older versions used the unscoped UUID as the key.
    return blob ?? await db.get("media", id) ?? null;
  } finally { db.close(); }
}

export async function deleteLocalMedia(id: string) {
  const scope = getLocalUserScope();
  const db = await mediaDB();
  try { await db.delete("media", [scope, id]); }
  finally { db.close(); }
}

export async function transferGuestMedia(guest: string, target?: string) {
  if (!guest.startsWith("guest_")) return;
  const db = await mediaDB();
  try {
    const tx = db.transaction("media", "readwrite");
    const range = IDBKeyRange.bound([guest, ""], [guest, []]);
    let cursor = await tx.store.openCursor(range);
    while (cursor) {
      if (target) await tx.store.put(cursor.value, [target, (cursor.key as string[])[1]]);
      else await cursor.delete();
      cursor = await cursor.continue();
    }
    await tx.done;
  } finally { db.close(); }
}
