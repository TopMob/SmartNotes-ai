"use client";

import { AUTO_ANALYSIS_ENABLED } from "@/shared/lib/auto-analysis";
import { infiniteQueryOptions, useInfiniteQuery, useQuery, type InfiniteData } from "@tanstack/react-query";

import type { Note } from "@/entities/note";
import { useAuthStore } from "@/features/auth/model/auth-store";
import { notesRepository, type PaginationCursor, type PaginatedResult } from "@/features/notes/api/notes-repository";
import { queryKeys } from "@/shared/lib/react-query/query-keys";

const DEFAULT_PAGE_SIZE = 50;

export const EMPTY_NOTES: Note[] = [];

function flattenNotes(result: InfiniteData<PaginatedResult<Note>>) {
  return result.pages.length === 1 ? result.pages[0].data : result.pages.flatMap(page => page.data);
}

export function notesQueryOptions(userId: string) {
  return infiniteQueryOptions({
    networkMode: "always",
    queryKey: queryKeys.notes(userId),
    queryFn: ({ pageParam }) => notesRepository.list(pageParam),
    initialPageParam: { limit: DEFAULT_PAGE_SIZE } as PaginationCursor,
    getNextPageParam: (lastPage): PaginationCursor | undefined => {
      if (!lastPage.hasMore || !lastPage.nextCursor) return undefined;
      return { limit: DEFAULT_PAGE_SIZE, cursor: lastPage.nextCursor };
    },
  });
}

export function useNotesFlat() {
  const authStatus = useAuthStore(state => state.status);
  const userId = useAuthStore(state => state.user?.id ?? "local-user");
  return useInfiniteQuery({
    ...notesQueryOptions(userId),
    select: flattenNotes,
    enabled: authStatus !== "loading",
  });
}

export function useNoteDetails(noteId: string | null) {
  const authStatus = useAuthStore((state) => state.status);
  const userId = useAuthStore((state) => state.user?.id ?? "local-user");

  return useQuery({
    networkMode: "always",
    queryKey: noteId ? queryKeys.noteDetail(userId, noteId) : ["note-detail", userId, "idle"],
    queryFn: () => (noteId ? notesRepository.getById(noteId) : Promise.resolve(null)),
    enabled: authStatus !== "loading" && Boolean(noteId),
    staleTime: 0,
    refetchInterval: (query) => {
      const note = query.state.data;
      if (AUTO_ANALYSIS_ENABLED && note && (note.aiStatus === "analyzing" || note.aiStatus === "pending")) {
        return 2000;
      }
      return false;
    },
  });
}

import { collabRepository } from "@/features/editor-collab/api/collab-repository";

export function useInvitesQuery() {
  const authStatus = useAuthStore((state) => state.status);
  const email = useAuthStore((state) => state.user?.email);

  return useQuery({
    queryKey: ["invites", email ?? ""],
    queryFn: () => (email ? collabRepository.fetchMyPendingInvites(email) : Promise.resolve([])),
    enabled: authStatus === "authenticated" && Boolean(email),
  });
}

