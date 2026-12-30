import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Note } from "@/entities/note";
import { transferGuestMedia } from "@/shared/utils/local-media-db";
import { publish } from "@/services/event-bus";

export type Job = {
  entity: "note";
  id: string;
  operation: "create" | "patch" | "delete";
  token: string;
  batch: string;
  writer?: string;
  base: string | null;
  fields: (keyof Note)[];
  createdAt: string;
};

interface NotesDB extends DBSchema {
  notes: { key: string; value: Note; indexes: { recent: [string, string] } };
  pending: { key: string; value: Job };
  uploads: { key: string; value: Note["media"][number] };
}

const connections = new Map<string, Promise<IDBPDatabase<NotesDB>>>();
export const remoteScope = (scope: string) => scope !== "local-user" && !scope.startsWith("guest_");
export const recoveryPrefix = (scope: string) => "smartnotes:recovery:" + scope + ":";

export function noteDB(scope: string) {
  let db = connections.get(scope);
  if (!db) {
    db = initialize(scope).catch(error => {
      connections.delete(scope);
      throw error;
    });
    connections.set(scope, db);
  }
  return db;
}

export type Edit = { note: Note; patch: Partial<Note>; draft: boolean; writer: string };

async function initialize(scope: string) {
  const db = await openDB<NotesDB>("smartnotes:notes:" + scope, 1, {
    upgrade(db) {
      db.createObjectStore("notes", { keyPath: "id" }).createIndex("recent", ["updatedAt", "id"]);
      db.createObjectStore("pending", { keyPath: "id" });
      db.createObjectStore("uploads");
    },
    blocking() { void connections.get(scope)?.then(conn => conn.close()); connections.delete(scope); },
  });
  const legacy = ["smartnotes:local:notes:" + scope];
  if (scope === "local-user") legacy.push("smartnotes:local:notes");
  for (const key of legacy) {
    const raw = localStorage.getItem(key);
    if (!raw) continue;
    const notes: Note[] = JSON.parse(raw);
    const tx = db.transaction("notes", "readwrite");
    for (const note of notes) {
      if (!await tx.store.getKey(note.id)) await tx.store.add(note);
    }
    await tx.done;
    if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
  }
  for (const key of Object.keys(localStorage).filter(key => key.startsWith(recoveryPrefix(scope)))) {
    const raw = localStorage.getItem(key);
    if (!raw) continue;
    const edit: Edit = JSON.parse(raw);
    const saved = await db.get("notes", edit.note.id);
    if (!saved || saved.updatedAt < (edit.patch.updatedAt ?? "")) {
      await commit(scope, edit.note.id, edit.patch, edit.draft ? edit.note : undefined, db, edit.note, edit.writer);
    }
    if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
  }
  return db;
}

export async function dropGuestNotes(scope: string) {
  if (!scope.startsWith("guest_")) return;
  const db = await connections.get(scope);
  db?.close();
  connections.delete(scope);
  await transferGuestMedia(scope);
  indexedDB.deleteDatabase("smartnotes:notes:" + scope);
  for (const key of Object.keys(localStorage)) if (key.startsWith(recoveryPrefix(scope))) localStorage.removeItem(key);
}

export async function commit(scope: string, id: string, patch: Partial<Note> | null, draft?: Note,
  connection?: IDBPDatabase<NotesDB>, initial?: Note, writer?: string) {
  const db = connection ?? await noteDB(scope);
  const tx = db.transaction(["notes", "pending"], "readwrite");
  const notes = tx.objectStore("notes");
  const pending = tx.objectStore("pending");
  const current = await notes.get(id);
  const previous = await pending.get(id);
  const before = current ?? draft ?? initial;
  if (!before || previous?.operation === "delete") throw new Error("Note is no longer available.");
  if (draft && !current && remoteScope(scope) && draft.ownerId !== scope) throw new Error("Account changed");
  const now = new Date().toISOString();
  const next = { ...before, ...patch, id, updatedAt: patch?.updatedAt ?? now };
  if (patch) await notes.put(next);
  else await notes.delete(id);
  if (remoteScope(scope)) {
    const fields = new Set(previous?.fields);
    for (const key of Object.keys(patch ?? {}) as (keyof Note)[]) fields.add(key);
    await pending.put({
      id, entity: "note", token: crypto.randomUUID(), createdAt: now,
      operation: !patch ? "delete" : previous?.operation === "create" || (!current && draft) ? "create" : "patch",
      fields: [...fields], batch: previous?.batch ?? crypto.randomUUID(), writer: writer ?? previous?.writer,
      base: previous ? previous.base :
        initial && current && current.metadata?.smartnotesWriter !== writer
          ? initial.updatedAt : current?.updatedAt ?? initial?.updatedAt ?? null,
    });
  }
  await tx.done;
  if (remoteScope(scope)) publish("syncQueued", { id, entity: "note" });
  return next;
}

export async function importGuestNotes(guest: string, scope: string) {
  await transferGuestMedia(guest, scope);
  const notes = await (await noteDB(guest)).getAll("notes");
  for (const note of notes) {
    await commit(scope, note.id, {}, { ...note, ownerId: scope, folderId: null });
  }
}

export async function localPage(scope: string, limit: number, cursor?: string) {
  const db = await noteDB(scope);
  const index = db.transaction("notes").store.index("recent");
  const range = cursor ? IDBKeyRange.upperBound(JSON.parse(cursor), true) : null;
  if ("getAllRecords" in index) {
    type Batch = { getAllRecords(options: { query?: IDBKeyRange; direction: "prev"; count: number }): Promise<{value: Note}[]> };
    const records = await (index as unknown as Batch).getAllRecords({
      query: range ?? undefined, direction: "prev", count: limit + 1,
    });
    const data = records.slice(0, limit).map(entry => entry.value);
    const last = data.at(-1);
    return { data, nextCursor: last ? JSON.stringify([last.updatedAt, last.id]) : null, hasMore: records.length > limit };
  }
  let row = await index.openCursor(range, "prev");
  const data: Note[] = [];
  while (row && data.length < limit) {
    data.push(row.value);
    row = await row.continue();
  }
  const last = data.at(-1);
  return { data, nextCursor: last ? JSON.stringify([last.updatedAt, last.id]) : null, hasMore: !!row };
}
