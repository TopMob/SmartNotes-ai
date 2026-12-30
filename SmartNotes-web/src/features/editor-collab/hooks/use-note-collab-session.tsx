"use client";

import * as Y from "yjs";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";


import type { Note } from "@/entities/note";
import { createNoteCollabChannel } from "@/features/editor-collab/api/create-note-collab-channel";
import { bindYjsSupabaseChannel } from "@/features/editor-collab/lib/bind-yjs-supabase-channel";
import { createYDocFromNote, readNoteSnapshotFromYDoc, type YNoteDocSnapshot } from "@/features/editor-collab/model/yjs-note-doc";
import { clearCollabDiagnostic, setCollabDiagnostic } from "@/services/diagnostics/runtime-diagnostics";

type NoteCollabStatus = "hydrating" | "ready" | "error";

type DurableState = {
  isSaving: boolean;
  lastSavedAt: number | null;
  error: Error | null;
  hasUnsavedChanges: boolean;
};

type NoteCollabSessionValue = {
  doc: Y.Doc;
  noteId: string;
  status: NoteCollabStatus;
  error: Error | null;
  hydratedFromQuery: boolean;
  initial: Note;
  durableState: DurableState;
  setDurableState: React.Dispatch<React.SetStateAction<DurableState>>;
};


const NoteCollabSessionContext = createContext<NoteCollabSessionValue | null>(null);

type NoteCollabProviderProps = {
  note: Note;
  children: ReactNode;
};

export function NoteCollabSessionProvider({ note, children }: NoteCollabProviderProps) {
  const [session] = useState(() => ({ noteId: note.id, doc: createYDocFromNote(note) }));
  const initial = useRef(note).current;
  const [status, setStatus] = useState<NoteCollabStatus>("hydrating");
  const [error, setError] = useState<Error | null>(null);
  const [hydratedFromQuery, setHydratedFromQuery] = useState(false);
  const [durableState, setDurableState] = useState<DurableState>({
    isSaving: false,
    lastSavedAt: null,
    error: null,
    hasUnsavedChanges: false,
  });
  useEffect(() => {
    const { id } = initial;
    try {
      const channel = createNoteCollabChannel(id);
      const transport = channel ? bindYjsSupabaseChannel({ noteId: id, revision: initial.updatedAt, channel, doc: session.doc }) : null;
      setHydratedFromQuery(true);
      setStatus("ready");
      setCollabDiagnostic(id, {
        status: "ready", hydratedFromQuery: true, transport: channel ? "connected" : "idle",
        persistence: "synced", durable: "saved", message: "Opened stored snapshot.",
      });
      return () => {
        transport?.destroy();
        clearCollabDiagnostic(id);
      };
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error("Cannot open note"));
      setStatus("error");
    }
  }, [initial, session]);

  const value = useMemo<NoteCollabSessionValue>(() => {
    return {
      doc: session.doc,
      noteId: session.noteId,
      status,
      error,
      hydratedFromQuery,
      initial,
      durableState,
      setDurableState,
    };
  }, [session, durableState, error, hydratedFromQuery, initial, status]);

  return <NoteCollabSessionContext.Provider value={value}>{children}</NoteCollabSessionContext.Provider>;
}

export function useNoteCollabSession() {
  const value = useContext(NoteCollabSessionContext);

  if (!value) {
    throw new Error("useNoteCollabSession must be used within NoteCollabSessionProvider.");
  }

  return value;
}

export function useNoteCollabSnapshot(): YNoteDocSnapshot {
  const { doc } = useNoteCollabSession();
  const [snapshot, setSnapshot] = useState(() => readNoteSnapshotFromYDoc(doc));

  useEffect(() => {
    setSnapshot(readNoteSnapshotFromYDoc(doc));

    let timeoutId: number | null = null;

    const handleUpdate = (_update: Uint8Array, origin: unknown) => {
      if (origin === "note-doc:set-page-content") {
        if (timeoutId) {
          window.clearTimeout(timeoutId);
        }
        timeoutId = window.setTimeout(() => {
          setSnapshot(readNoteSnapshotFromYDoc(doc));
          timeoutId = null;
        }, 1000);
      } else {
        if (timeoutId) {
          window.clearTimeout(timeoutId);
          timeoutId = null;
        }
        setSnapshot(readNoteSnapshotFromYDoc(doc));
      }
    };

    doc.on("update", handleUpdate);
    return () => {
      doc.off("update", handleUpdate);
      if (timeoutId) {
        window.clearTimeout(timeoutId);
      }
    };
  }, [doc]);

  return snapshot;
}

export function useOptionalNoteCollabSnapshot(): YNoteDocSnapshot | null {
  const value = useContext(NoteCollabSessionContext);
  const doc = value?.doc;
  const [snapshot, setSnapshot] = useState(() => doc ? readNoteSnapshotFromYDoc(doc) : null);

  useEffect(() => {
    if (!doc) return;
    setSnapshot(readNoteSnapshotFromYDoc(doc));

    let timeoutId: number | null = null;

    const handleUpdate = (_update: Uint8Array, origin: unknown) => {
      if (origin === "note-doc:set-page-content") {
        if (timeoutId) {
          window.clearTimeout(timeoutId);
        }
        timeoutId = window.setTimeout(() => {
          setSnapshot(readNoteSnapshotFromYDoc(doc));
          timeoutId = null;
        }, 1000);
      } else {
        if (timeoutId) {
          window.clearTimeout(timeoutId);
          timeoutId = null;
        }
        setSnapshot(readNoteSnapshotFromYDoc(doc));
      }
    };

    doc.on("update", handleUpdate);
    return () => {
      doc.off("update", handleUpdate);
      if (timeoutId) {
        window.clearTimeout(timeoutId);
      }
    };
  }, [doc]);

  return snapshot;
}

