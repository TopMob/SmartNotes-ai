import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { createLocalNote } from "../src/features/notes/lib/note-utils.ts";
import { localPage, commit, noteDB, importGuestNotes } from "../src/features/notes/api/local-notes-repository.ts";
import { drain } from "../src/services/sync/sync-consumer.ts";
import { Conflict, pageChanges, replaceMedia, sendNote } from "../src/services/sync/remote-note.ts";

Object.defineProperty(globalThis, "localStorage", { value: {
  getItem(key) { return this[key] ?? null; },
  removeItem(key) { delete this[key]; },
}});
const make = scope => createLocalNote({ title: "Test", content: "body", userTags: [], folderId: null }, scope);

test("migrate once, paginate ties, keep guests local, transfer only to selected account", async () => {
  const guest = "guest_test";
  const key = "smartnotes:local:notes:" + guest;
  const n = make(guest);
  localStorage[key] = JSON.stringify([n, { ...n, id: "another" }]);
  const first = await localPage(guest, 1);
  assert.equal(first.hasMore, true);
  assert.notEqual((await localPage(guest, 1, first.nextCursor)).data[0].id, first.data[0].id);
  assert.equal(localStorage[key], undefined);
  await commit(guest, n.id, { title: "new" });
  assert.equal(await (await noteDB(guest)).count("pending"), 0);
  await importGuestNotes(guest, "alice");
  const db = await noteDB("alice");
  assert.equal((await db.get("notes", n.id)).ownerId, "alice");
  assert.equal((await db.get("notes", n.id)).title, "new");
  assert.equal(await db.count("pending"), 2);
  assert.equal(await (await noteDB("bob")).count("pending"), 0);
});

test("offline edits coalesce, failures stay pending, in-flight edit survives acknowledgement", async () => {
  const scope = "offline";
  const n = make(scope);
  const db = await noteDB(scope);
  await commit(scope, n.id, {}, n);
  await commit(scope, n.id, { title: "edited" });
  await commit(scope, n.id, { favorite: true });
  assert.equal((await drain(scope, async () => { throw Error("offline"); })).failedCount, 1);
  assert.equal(await db.count("pending"), 1);
  let snapshot;
  await drain(scope, async (job, note) => {
    snapshot = { job, note };
    await commit(scope, n.id, { title: "during upload" });
    return { ...note, updatedAt: "server1" };
  });
  assert.equal(snapshot.job.operation, "create");
  assert.equal(snapshot.note.title, "edited");
  assert.equal(snapshot.note.favorite, true);
  assert.equal((await db.get("pending", n.id)).base, "server1");
  assert.equal((await db.get("notes", n.id)).title, "during upload");
  await drain(scope, async (_, note) => note);
  assert.equal(await db.count("pending"), 0);
  await commit(scope, n.id, null);
  assert.equal((await db.get("pending", n.id)).operation, "delete");
  await drain(scope, async () => null);
  assert.equal(await db.count("notes"), 0);
});

test("remote conflict retains both versions, drawings and fresh page IDs", async () => {
  const scope = "conflict";
  const db = await noteDB(scope);
  const note = make(scope);
  await db.put("notes", note);
  const pages = [{ ...note.pages[0], drawingRevision: 7, drawingDataUrl: "data:image/png;base64,test" }];
  await commit(scope, note.id, { pages, title: "local" });
  await drain(scope, async () => { throw new Conflict({ ...note, title: "remote" }); });
  const copy = (await db.getAll("notes")).find(n => n.id !== note.id);
  assert.equal((await db.get("notes", note.id)).title, "remote");
  assert.match(copy.title, /local/);
  assert.notEqual(copy.pages[0].id, pages[0].id);
  assert.equal(copy.pages[0].drawingRevision, 7);
  assert.equal((await db.get("pending", copy.id)).operation, "create");
});

test("resolve inline images in every page, retain mapped database IDs", () => {
  const note = make("media");
  note.content = note.pages[0].content = '<img src="local-media:file">';
  const result = replaceMedia(note, new Map([["file", { url: "https://example.org/i", fileId: "cloud" }]]));
  assert.equal(result.content, result.pages[0].content);
  assert.equal(result.content, '<img src="https://example.org/i">');
  assert.match(note.content, /local-media/);
  const { rows, removed } = pageChanges(result, [{ id: "db", client_page_id: result.pages[0].id }, { id: "removed" }]);
  assert.equal(rows[0].id, "db");
  assert.deepEqual(removed, ["removed"]);
});

test("Supabase REST retry after partial page write, CAS conflict and delete", async () => {
  const scope = "remote";
  const n = make(scope);
  const db = await noteDB(scope);
  let row, pages = [], fail = true, inserts = 0, rejected = 0;
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const body = init.body && JSON.parse(init.body);
    const json = x => Response.json(x);
    if (pathname.endsWith("/note_pages")) {
      if (fail) return Response.json({ message: "page error" }, { status: 400 });
      pages = body;
      return json(pages);
    }
    if (init.method === "GET") return json(row ? [{ ...row, note_pages: pages }] : []);
    if (init.method === "POST") {
      inserts++;
      row = body;
      return json(row);
    }
    if (searchParams.get("updated_at") !== "eq." + row.updated_at) {
      rejected++;
      return Response.json({ message: "CAS" }, { status: 409 });
    }
    if (init.method === "DELETE") {
      row = null;
      return json({ id: n.id });
    }
    row = { ...row, ...body };
    return json(row);
  };
  const client = createClient("https://example.invalid", "test", { global: { fetch } });
  const send = (job, local) => sendNote(client, scope, job, local, () => {});
  await commit(scope, n.id, {}, n);
  assert.equal((await drain(scope, send)).failedCount, 1);
  assert.ok(row.metadata.stagedPages);
  fail = false;
  assert.equal((await drain(scope, send)).processedCount, 1);
  assert.equal(inserts, 1);
  assert.equal(pages[0].content, n.content);
  assert.equal(row.metadata.stagedPages, undefined);
  await commit(scope, n.id, { title: "edit" });
  assert.equal((await drain(scope, send)).processedCount, 1);
  assert.equal(row.title, "edit");
  await commit(scope, n.id, { title: "offline" });
  row.updated_at = "2030-01-02T00:00:00Z";
  const job = await db.get("pending", n.id);
  await assert.rejects(send(job, n), Conflict);
  row.updated_at = job.base;
  await commit(scope, n.id, null);
  await drain(scope, send);
  assert.equal(row, null);
  assert.equal(rejected, 0);
});

test("guest attachments transfer with notes and remain scoped after expiry", async () => {
  const { getLocalMedia, storeLocalMedia, transferGuestMedia } = await import("../src/shared/utils/local-media-db.ts");
  await storeLocalMedia("image", new Blob(["png"]), "guest_media");
  assert.equal(await getLocalMedia("image", "other"), null);
  await transferGuestMedia("guest_media", "owner");
  await transferGuestMedia("guest_media");
  assert.equal(await getLocalMedia("image", "guest_media"), null);
  assert.equal(await (await getLocalMedia("image", "owner")).text(), "png");
});

test("pagehide journal restores a draft exactly once and queues it for its owner", async () => {
  const scope = "recovered";
  const n = make(scope);
  const key = "smartnotes:recovery:" + scope + ":" + n.id;
  localStorage[key] = JSON.stringify({ note: n, draft: true, writer: "editor", patch: { title: "unsaved" } });
  const db = await noteDB(scope);
  assert.equal((await db.get("notes", n.id)).title, "unsaved");
  assert.equal((await db.get("pending", n.id)).operation, "create");
  assert.equal(localStorage[key], undefined);
});

test("same-revision Yjs peers can apply incremental edits without a full broadcast", async () => {
  const Y = await import("yjs");
  const { createYDocFromNote, readNoteSnapshotFromYDoc } = await import("../src/features/editor-collab/model/yjs-note-doc.ts");
  const note = make("peer");
  const a = createYDocFromNote(note);
  const b = createYDocFromNote(note);
  a.on("update", update => Y.applyUpdate(b, update));
  a.getMap("note").get("pages").get(0).get("content").insert(4, " more");
  assert.equal(readNoteSnapshotFromYDoc(b).content, "body more");
  a.destroy();
  b.destroy();
});
