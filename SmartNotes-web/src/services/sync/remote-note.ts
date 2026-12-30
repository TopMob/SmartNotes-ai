import type { Note, MediaDescriptor } from "@/entities/note";
import { mapNoteDraftToInsert, mapNotePatchToUpdate, mapNoteRow, type NoteRow } from "@/features/notes/api/note-mappers";
import { noteDB, type Job } from "@/features/notes/api/local-notes-repository";
import { uploadMediaFile } from "@/features/notes/lib/media-import";
import { getLocalMedia } from "@/shared/utils/local-media-db";
import type { createSupabaseBrowserClient } from "@/shared/api/supabase/client";

type Client = NonNullable<ReturnType<typeof createSupabaseBrowserClient>>;
export class Conflict extends Error {
  constructor(public remote: Note | null) { super("Remote revision changed"); }
}

export function replaceMedia(note: Note, uploads: Map<string, MediaDescriptor>): Note {
  const rewrite = (html: string) => html.replace(/local-media:([\w-]+)/g, (original, id) => uploads.get(id)?.url ?? original);
  const media = new Map(note.media.filter(m => !uploads.has(m.fileId)).map(m => [m.fileId, m]));
  for (const upload of uploads.values()) media.set(upload.fileId, upload);
  return { ...note, content: rewrite(note.content), media: [...media.values()],
    pages: note.pages.map(page => ({ ...page, content: rewrite(page.content) })) };
}

async function prepareMedia(scope: string, note: Note, guard: () => void) {
  const ids = new Set(note.media.filter(m => m.provider === "local-inline").map(m => m.fileId));
  for (const html of [note.content, ...note.pages.map(page => page.content)]) {
    for (const match of html.matchAll(/src=["']local-media:([\w-]+)["']/g)) ids.add(match[1]);
  }
  if (!ids.size) return note;
  const db = await noteDB(scope);
  const uploads = new Map<string, MediaDescriptor>();
  for (const id of ids) {
    let descriptor = await db.get("uploads", id);
    if (!descriptor) {
      const blob = await getLocalMedia(id, scope);
      if (!blob) throw new Error("Missing local attachment");
      const file = blob instanceof File ? blob : new File([blob], id + ".png", { type: blob.type });
      guard();
      descriptor = await uploadMediaFile(file, note.id, false, guard);
      if (!descriptor.url || descriptor.provider === "local-inline") throw new Error("Upload incomplete");
      await db.put("uploads", descriptor, id);
    }
    uploads.set(id, descriptor);
  }
  return replaceMedia(note, uploads);
}

export function pageChanges(note: Note, existing: NonNullable<NoteRow["note_pages"]>) {
  const rows = note.pages.map((p, index) => {
    const old = existing.find(row => (row.client_page_id || row.id) === p.id);
    return {
      id: old?.id ?? p.id, note_id: note.id, title: p.title, content: p.content,
      page_index: index, drawing_data_url: p.drawingDataUrl, drawing_revision: p.drawingRevision,
    };
  });
  const removed = existing.filter(row => !rows.some(next => next.id === row.id)).map(row => row.id);
  return { rows, removed };
}

const select = "*, note_pages(*), note_access(user_id, role)";
export async function sendNote(client: Client, scope: string, job: Job, local: Note | undefined, guard: () => void) {
  guard();
  const { data: row, error } = await client.from("notes").select(select).eq("id", job.id).maybeSingle();
  if (error) throw error;
  const remote = row && mapNoteRow(row);
  const own = remote?.metadata?.smartnotesOperation === job.token;
  const continuation = remote?.metadata?.smartnotesBatch === job.batch;
  if (job.operation === "delete" && !row) return null;
  if (!own && !continuation && (row ? row.updated_at !== job.base : job.operation !== "create")) {
    throw new Conflict(remote);
  }
  guard();
  if (job.operation === "delete") {
    const result = await client.from("notes").delete().eq("id", job.id).eq("updated_at", row!.updated_at).select("id").single();
    if (result.error) throw result.error;
    return null;
  }
  if (!local) throw new Error("Missing pending note");
  if (own && remote && !remote.metadata?.stagedPages) return remote;
  if (remote?.metadata?.stagedPages && !continuation) throw new Error("Another device is writing pages");

  const withPages = job.operation === "create" || job.fields.includes("pages");
  const note = await prepareMedia(scope, local, guard);
  const metadata = { ...remote?.metadata, ...note.metadata, smartnotesOperation: job.token,
    smartnotesBatch: job.batch, smartnotesWriter: job.writer, smartnotesMedia: note.media };
  delete (metadata as Record<string, unknown>).stagedPages;
  const payload = {
    metadata: withPages ? { ...metadata, stagedPages: note.pages } : metadata,
    updatedAt: new Date().toISOString(),
  };
  guard();
  const fields = Object.fromEntries(job.fields.map(key => [key, note[key]]));
  const result = row
    ? await client.from("notes").update(mapNotePatchToUpdate({ ...fields, ...payload }))
        .eq("id", job.id).eq("updated_at", row.updated_at).select("updated_at").single()
    : await client.from("notes").insert(mapNoteDraftToInsert({ ...note, ...payload })).select("updated_at").single();
  if (result.error) throw result.error;
  let updatedAt = result.data.updated_at;
  if (withPages) {
    const { rows, removed } = pageChanges(note, row?.note_pages ?? []);
    if (rows.length) {
      guard();
      const saved = await client.from("note_pages").upsert(rows).select("id");
      if (saved.error || saved.data.length !== rows.length) throw saved.error ?? new Error("Incomplete page save");
    }
    if (removed.length) {
      guard();
      const deleted = await client.from("note_pages").delete().eq("note_id", note.id).in("id", removed).select("id");
      if (deleted.error || deleted.data.length !== removed.length) throw deleted.error ?? new Error("Incomplete page removal");
    }
    guard();
    const final = await client.from("notes").update(mapNotePatchToUpdate({ metadata }))
      .eq("id", note.id).eq("updated_at", updatedAt).select("updated_at").single();
    if (final.error) throw final.error;
    updatedAt = final.data.updated_at;
  }
  return { ...note, metadata, updatedAt };
}
