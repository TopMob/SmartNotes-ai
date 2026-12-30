"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { buildDurableNotePatchFromYDoc } from "../model/yjs-note-doc";
import { useNoteCollabSession } from "./use-note-collab-session";
import { getLocalUserScope } from "@/features/auth/lib/local-user-scope";
import { commit, recoveryPrefix, type Edit } from "@/features/notes/api/local-notes-repository";
import { useNoteUiStore } from "@/features/notes/model/note-ui-store";
import { queryKeys } from "@/shared/lib/react-query/query-keys";
import { publish } from "@/services/event-bus";

export function useDurableNoteSave() {
  const { doc, noteId, initial, status, setDurableState } = useNoteCollabSession();
  const client = useQueryClient();
  const [writer] = useState(() => crypto.randomUUID());
  const [scope] = useState(getLocalUserScope);
  const draft = useRef(useNoteUiStore.getState().draftNote?.id === noteId);
  const dirty = useRef(false);
  const active = useRef<Promise<boolean> | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const key = recoveryPrefix(scope) + noteId + ":" + writer;
  const last = useRef<typeof initial | null>(null);
  const typing = useRef(false);

  const snapshot = useCallback((): Edit | null => {
    const patch = buildDurableNotePatchFromYDoc(doc);
    if (draft.current && patch.title === "Untitled note" &&
        !patch.content.replace(/<p>(<br>)?<\/p>/g, "").trim() &&
        !patch.pages.some(page => page.drawingDataUrl) && patch.pages.length <= 1 && !patch.userTags.length) return null;
    return { writer, note: initial, draft: draft.current, patch: { ...patch, updatedAt: new Date().toISOString() } };
  }, [doc, initial, writer]);

  const flush = useCallback((): Promise<boolean> => {
    if (active.current) return active.current;
    if (!dirty.current) return Promise.resolve(true);

    async function save() {
      try {
        while (dirty.current) {
          const edit = snapshot();
          dirty.current = false;
          if (!edit) break;
          const saved = await commit(scope, noteId, edit.patch, edit.draft ? initial : undefined, undefined, initial, edit.writer);
          last.current = saved;
          if (edit.draft || !typing.current) client.setQueryData(queryKeys.noteDetail(scope, noteId), saved);
          if (edit.draft) {
            draft.current = false;
            const ui = useNoteUiStore.getState();
            if (ui.draftNote?.id === noteId) ui.setDraftNote(null);
          }
        }
        localStorage.removeItem(key);
        if (!typing.current) setDurableState({ isSaving: false, lastSavedAt: Date.now(), error: null, hasUnsavedChanges: false });
        return true;
      } catch (cause) {
        dirty.current = true;
        const error = cause instanceof Error ? cause : new Error("Cannot save note");
        setDurableState(s => ({ ...s, isSaving: false, hasUnsavedChanges: true, error }));
        publish("toast", { tone: "error", message: "Не удалось сохранить заметку. Проверьте свободное место." });
        return false;
      }
    }

    active.current = save().finally(() => { active.current = null; });
    return active.current;
  }, [client, initial, key, noteId, scope, setDurableState, snapshot]);

  useEffect(() => {
    if (status !== "ready") return;
    let refresh: number | undefined;
    function invalidate() {
      typing.current = false;
      const saved = last.current;
      if (saved && scope === getLocalUserScope()) {
        const key = queryKeys.noteDetail(scope, noteId);
        client.setQueryData<typeof initial>(key, cached =>
          cached && Date.parse(cached.updatedAt) > Date.parse(saved.updatedAt) ? cached : saved);
        last.current = null;
        void client.invalidateQueries({ queryKey: queryKeys.notes(scope) });
      }
      if (!dirty.current && !active.current) {
        setDurableState({ isSaving: false, lastSavedAt: Date.now(), error: null, hasUnsavedChanges: false });
      }
    }
    function changed(_update: Uint8Array, origin: unknown) {
      if (typeof origin !== "string" || !origin.startsWith("note-doc:") || origin === "note-doc:hydrate") return;
      dirty.current = true;
      if (!typing.current) {
        typing.current = true;
        setDurableState(s => ({ ...s, hasUnsavedChanges: true, error: null }));
      }
      if (!timer.current) {
        timer.current = window.setTimeout(() => {
          timer.current = undefined;
          void flush();
        }, 50);
      }
      window.clearTimeout(refresh);
      refresh = window.setTimeout(invalidate, 600);
    }
    function backup() {
      if (!dirty.current && !active.current) return;
      const edit = snapshot();
      if (edit) {
        try { localStorage.setItem(key, JSON.stringify(edit)); }
        catch { publish("syncFailed", { message: "Cannot write recovery snapshot" }); }
      }
      void flush();
    }
    function visibility() {
      if (document.hidden) backup();
    }
    doc.on("update", changed);
    window.addEventListener("pagehide", backup);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      doc.off("update", changed);
      window.removeEventListener("pagehide", backup);
      document.removeEventListener("visibilitychange", visibility);
      window.clearTimeout(timer.current);
      window.clearTimeout(refresh);
      backup();
      if (active.current || last.current) void flush().then(invalidate);
    };
  }, [client, doc, flush, key, noteId, scope, setDurableState, snapshot, status]);

  return { flush };
}
