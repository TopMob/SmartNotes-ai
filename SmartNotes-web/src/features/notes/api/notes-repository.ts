import type { Note } from "@/entities/note";
import { getLocalUserScope } from "@/features/auth/lib/local-user-scope";
import { createSupabaseBrowserClient } from "@/shared/api/supabase/client";
import { commit, localPage, noteDB, remoteScope } from "./local-notes-repository";
import { mapNoteRow, type NoteRow } from "./note-mappers";

export type PaginationCursor = { limit: number; cursor?: string };
export type PaginatedResult<T> = { data: T[]; nextCursor: string | null; hasMore: boolean };

function clientFor(scope: string) {
  return remoteScope(scope) && navigator.onLine ? createSupabaseBrowserClient() : null;
}

async function cacheRows(scope: string, rows: NoteRow[], includePending: boolean) {
  const db = await noteDB(scope);
  const tx = db.transaction(["notes", "pending"], "readwrite");
  const notes = tx.objectStore("notes");
  const pending = tx.objectStore("pending");
  const result = new Map<string, Note>();
  for (const row of rows) {
    if (await pending.getKey(row.id)) continue;
    const note = mapNoteRow(row);
    const cached = await notes.get(row.id);
    if (cached && Date.parse(cached.updatedAt) > Date.parse(note.updatedAt)) {
      result.set(row.id, cached);
      continue;
    }
    await notes.put(note);
    result.set(note.id, note);
  }
  if (includePending) {
    for (const id of await pending.getAllKeys()) {
      const note = await notes.get(id);
      if (note) result.set(id, note);
    }
  }
  await tx.done;
  return [...result.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

async function list(cursor?: PaginationCursor): Promise<PaginatedResult<Note>> {
  const scope = getLocalUserScope();
  const limit = cursor?.limit ?? 50;
  const client = clientFor(scope);
  if (!client || cursor?.cursor?.startsWith("[")) return localPage(scope, limit, cursor?.cursor);
  await noteDB(scope);
  let query = client.from("notes").select("*, note_pages(*), note_access(user_id, role)").order("updated_at", { ascending: false }).limit(limit + 1);
  if (cursor?.cursor) query = query.lt("updated_at", cursor.cursor);
  const { data, error } = await query;
  if (error) {
    if (error.code || cursor?.cursor) throw error;
    return localPage(scope, limit);
  }
  const rows = data.slice(0, limit);
  return {
    data: await cacheRows(scope, rows, !cursor?.cursor),
    nextCursor: rows.at(-1)?.updated_at ?? null,
    hasMore: data.length > limit,
  };
}

async function listAll() {
  const all: Note[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ limit: 200, cursor });
    all.push(...page.data);
    cursor = page.hasMore ? page.nextCursor ?? undefined : undefined;
  } while (cursor);
  return all;
}

async function getById(id: string) {
  const scope = getLocalUserScope();
  const db = await noteDB(scope);
  const client = clientFor(scope);
  if (client && !await db.getKey("pending", id)) {
    const { data, error } = await client.from("notes").select("*, note_pages(*), note_access(user_id, role)").eq("id", id).maybeSingle();
    if (error?.code) throw error;
    if (data) await cacheRows(scope, [data], false);
    if (!data && !error && !await db.getKey("pending", id)) return null;
  }
  return await db.get("notes", id) ?? null;
}

export const notesRepository = {
  list, listAll, getById,
  create(note: Note) {
    return commit(getLocalUserScope(), note.id, {}, note);
  },
  patch(id: string, patch: Partial<Note>) {
    return commit(getLocalUserScope(), id, patch);
  },
  batchCreate(notes: Note[]) {
    const scope = getLocalUserScope();
    return Promise.all(notes.map(note => commit(scope, note.id, {}, note)));
  },
  async trash(id: string) {
    await this.patch(id, { trashedAt: new Date().toISOString() });
  },
  async restore(id: string) {
    await this.patch(id, { trashedAt: null });
  },
  async clearTrash() {
    const scope = getLocalUserScope();
    const trash = (await listAll()).filter(note => note.trashedAt);
    for (const note of trash) await commit(scope, note.id, null);
  },
  async remove(id: string) {
    await commit(getLocalUserScope(), id, null);
  },
};
export type NotesRepository = typeof notesRepository;
