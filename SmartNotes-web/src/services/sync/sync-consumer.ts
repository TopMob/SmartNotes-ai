import type { Note } from "@/entities/note";
import { useAuthStore } from "@/features/auth/model/auth-store";
import { noteDB, remoteScope, type Job } from "@/features/notes/api/local-notes-repository";
import { createSupabaseBrowserClient } from "@/shared/api/supabase/client";
import { publish, subscribe } from "../event-bus";
import { Conflict, sendNote } from "./remote-note";

function activeScope() {
  const { status, user, degraded } = useAuthStore.getState();
  if (status === "authenticated" && user && !degraded && remoteScope(user.id)) return user.id;
}

export async function drain(scope: string, send: (job: Job, note?: Note) => Promise<Note | null>) {
  const db = await noteDB(scope);
  const ids = await db.getAllKeys("pending");
  let failedCount = 0;
  let processedCount = 0;
  for (const id of ids) {
    const read = db.transaction(["pending", "notes"]);
    const job = await read.objectStore("pending").get(id);
    if (!job) continue;
    const note = await read.objectStore("notes").get(id);
    let result: Note | null;
    let conflict = false;
    try {
      result = await send(job, note);
    } catch (error) {
      if (!(error instanceof Conflict)) {
        failedCount++;
        continue;
      }
      conflict = true;
      result = error.remote;
    }
    const tx = db.transaction(["pending", "notes"], "readwrite");
    const queue = tx.objectStore("pending");
    const notes = tx.objectStore("notes");
    const latest = await queue.get(id);
    if (!latest || latest.batch !== job.batch) continue;
    if (conflict) {
      const current = await notes.get(id);
      if (current) {
        const createdAt = new Date().toISOString();
        const copy = {
          ...current, id: crypto.randomUUID(), title: current.title + " (конфликт)",
          pages: current.pages.map(page => ({ ...page, id: crypto.randomUUID() })),
          ownerId: scope, access: [], folderId: null, trashedAt: null, createdAt, updatedAt: createdAt,
        };
        await notes.add(copy);
        await queue.add({ id: copy.id, entity: "note", operation: "create", token: crypto.randomUUID(),
          batch: crypto.randomUUID(), base: null, fields: [], createdAt });
      }
    } else if (latest.token !== job.token) {
      if (result) await queue.put({ ...latest, base: result.updatedAt,
        operation: latest.operation === "delete" ? "delete" : "patch", batch: crypto.randomUUID() });
      await tx.done;
      continue;
    }
    if (result) await notes.put(result);
    else await notes.delete(id);
    await queue.delete(id);
    await tx.done;
    if (conflict) {
      publish("toast", { tone: "warning", message: note
        ? "Версии разошлись. Локальные изменения сохранены в отдельной копии."
        : "Удаление отменено. Заметка изменилась на другом устройстве." });
    }
    processedCount++;
  }
  if (processedCount || failedCount) publish("syncCompleted", { processedCount, failedCount });
  if (failedCount) publish("syncFailed", { message: "Changes remain on device, retry pending." });
  return { processedCount, failedCount };
}

const running = new Map<string, Promise<void>>();

export async function processSyncQueue() {
  const scope = activeScope();
  if (!scope || !navigator.onLine) return;
  if (running.has(scope)) return running.get(scope);
  const run = async () => {
    const client = createSupabaseBrowserClient();
    if (!client) return;
    function guard() {
      if (scope !== activeScope()) throw new Error("Session changed");
    }
    await drain(scope, (job, note) => sendNote(client, scope, job, note, guard));
  };
  const task = navigator.locks ? navigator.locks.request("notes:" + scope, run) : run();
  running.set(scope, task);
  try { await task; }
  finally { running.delete(scope); }
}

export function startSyncConsumer() {
  const scope = activeScope();
  if (!scope) return;
  let timer: number | undefined;
  let disposed = false;
  let delay = 1000;
  let firstQueued = 0;
  function schedule(ms = 800) {
    window.clearTimeout(timer);
    timer = window.setTimeout(sync, ms);
  }
  async function sync() {
    if (disposed || activeScope() !== scope || !navigator.onLine) return;
    firstQueued = 0;
    try {
      await processSyncQueue();
      if (disposed) return;
      if (!await (await noteDB(scope!)).count("pending")) {
        delay = 1000;
        return;
      }
    } catch {
      publish("syncFailed", { message: "Local sync unavailable." });
    }
    if (!disposed) schedule(delay);
    delay = Math.min(60000, delay * 2);
  }
  const queued = subscribe("syncQueued", () => {
    firstQueued ||= Date.now();
    schedule(Math.min(800, Math.max(0, firstQueued + 5000 - Date.now())));
  });
  const visible = () => { if (!document.hidden) void sync(); };
  window.addEventListener("online", sync);
  document.addEventListener("visibilitychange", visible);
  void sync();
  return () => {
    disposed = true;
    queued();
    window.clearTimeout(timer);
    window.removeEventListener("online", sync);
    document.removeEventListener("visibilitychange", visible);
  };
}
