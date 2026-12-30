"use client";

import { getLocalUserScope } from "@/features/auth/lib/local-user-scope";
import { remoteScope } from "@/features/notes/api/local-notes-repository";
import type { RealtimeChannel } from "@supabase/supabase-js";

import { createSupabaseBrowserClient } from "@/shared/api/supabase/client";

import { NOTE_COLLAB_CHANNEL_PREFIX } from "../lib/note-collab-constants";

export function createNoteCollabChannel(noteId: string): RealtimeChannel | null {
  if (!remoteScope(getLocalUserScope())) return null;
  const supabase = createSupabaseBrowserClient();

  if (!supabase) {
    return null;
  }

  return supabase.channel(`${NOTE_COLLAB_CHANNEL_PREFIX}:${noteId}`, {
    config: {
      broadcast: { self: false, ack: false },
      presence: { key: noteId },
    },
  });
}
