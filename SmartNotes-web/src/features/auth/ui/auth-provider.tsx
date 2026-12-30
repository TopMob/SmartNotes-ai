"use client";
import { importGuestNotes } from "@/features/notes/api/local-notes-repository";

import { useQueryClient } from "@tanstack/react-query";
import { notesQueryOptions } from "@/features/notes/hooks/use-notes-query";
import { usePathname } from "next/navigation";
import type { Session } from "@supabase/supabase-js";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";

import { bootstrapProfile } from "@/features/auth/api/profile-bootstrap";
import { fetchAuthRuntimeConfig } from "@/features/auth/api/runtime-config";
import { clearGuestSession, readGuestSession, readGuestSessionWithoutCleanup } from "@/features/auth/lib/guest-session";
import { initGoogleOneTap } from "@/features/auth/lib/google-one-tap";
import { signInWithGoogleIdToken } from "@/features/auth/api/auth-client";
import { mapAuthUser } from "@/features/auth/lib/map-auth-user";
import { useAuthStore } from "@/features/auth/model/auth-store";
import { createSupabaseBrowserClient } from "@/shared/api/supabase/client";
import { BootSplash, ConnectionBanner } from "@/features/auth/ui/boot-screen";

// How long we wait for the backend before falling back to a usable offline UI.
// Kept short so throttled RU connections show the app (in offline mode) quickly
// instead of staring at a splash for several seconds.
const AUTH_BOOT_TIMEOUT_MS = 4_000;

function createLocalModeUser() {
  return {
    id: "local-user",
    uid: "local-user",
    email: "local@smartnotes.app",
    displayName: "Local User",
    photoURL: null,
  };
}

function activateGuestSession() {
  const session = readGuestSession();

  if (!session) {
    return false;
  }

  useAuthStore.getState().setAuthState({
    status: "authenticated",
    user: session.user,
    degraded: true,
    error: "Гостевой режим: данные будут удалены через 10 минут.",
  });
  return session.user.id;
}

async function syncSession(session: Session | null) {
  const store = useAuthStore.getState();

  if (!session?.user) {
    store.setAuthState({ status: "anonymous", user: null });
    return;
  }

  const supabase = createSupabaseBrowserClient();

   if (!supabase) {
    store.setAuthState({ status: "degraded", user: null, degraded: true, error: "Supabase client is unavailable in this environment" });
    return;
  }

  await bootstrapProfile(supabase, session.user);
  
  let username: string | null = null;
  let usernameChanged = false;
  try {
    const { data: profile } = await supabase
      .from("profiles")
      .select("username, username_changed")
      .eq("id", session.user.id)
      .single();
    if (profile) {
      username = profile.username;
      usernameChanged = profile.username_changed;
    }
  } catch (err) {
    console.error("Failed to fetch profile details:", err);
  }

  const mappedUser = {
    ...mapAuthUser(session.user),
    username,
    usernameChanged,
  };

  try {
    const guestSession = readGuestSessionWithoutCleanup();
    if (guestSession && guestSession.user.id !== mappedUser.id) {
      const guestId = guestSession.user.id;
      const storage = typeof window !== "undefined" ? window.localStorage : null;
      if (storage) {
        await importGuestNotes(guestId, mappedUser.id);
        const guestFolders = storage.getItem(`smartnotes:local:folders:${guestId}`);
        const guestSettings = storage.getItem(`smartnotes:local:settings:${guestId}`);
        if (guestFolders) storage.setItem(`smartnotes:local:folders:${mappedUser.id}`, guestFolders);
        if (guestSettings) storage.setItem(`smartnotes:local:settings:${mappedUser.id}`, guestSettings);
      }
      clearGuestSession(guestId);
    }
  } catch (err) {
    console.error("Failed to migrate guest session:", err);
  }

  store.setAuthState({ status: "authenticated", user: mappedUser });
}

export function AuthProvider({ children }: Readonly<{ children: ReactNode }>) {
  const queryClient = useQueryClient();
  const isLoginPage = usePathname() === "/login";
  const [ready, setReady] = useState(false);
  const offline = useAuthStore((state) => state.offline);

  useEffect(() => {
    const controller = new AbortController();
    let guestExpiryId: number | undefined;
    const timeoutId = window.setTimeout(() => {
      useAuthStore.getState().setAuthState({
        status: "degraded",
        user: createLocalModeUser(),
        degraded: true,
        offline: true,
        error: "Auth bootstrap watchdog timeout exceeded",
      });
      setReady(true);
    }, AUTH_BOOT_TIMEOUT_MS);

    let unsubscribed = false;

    async function boot() {
      try {
        const runtimeConfig = await fetchAuthRuntimeConfig(controller.signal);
        useAuthStore.getState().setRuntimeConfig(runtimeConfig);


        if (runtimeConfig.googleClientId) {
          let meta = document.querySelector<HTMLMetaElement>("meta[name=google-client-id]");
          if (!meta) {
            meta = document.createElement("meta");
            meta.name = "google-client-id";
            document.head.appendChild(meta);
          }
          meta.content = runtimeConfig.googleClientId;
        }

        const guestId = !isLoginPage && activateGuestSession();
        if (guestId) {
          void queryClient.prefetchInfiniteQuery(notesQueryOptions(guestId));
          setReady(true);
          return;
        }

        if (!runtimeConfig.url || !runtimeConfig.publishableKey) {
          useAuthStore.getState().setAuthState({
            status: "authenticated",
            user: createLocalModeUser(),
            degraded: true,
            error: "Supabase runtime config is incomplete. Running in local mode.",
          });
          setReady(true);
          return;
        }

        const supabase = createSupabaseBrowserClient();

        if (!supabase) {
          useAuthStore.getState().setAuthState({
            status: "authenticated",
            user: createLocalModeUser(),
            degraded: true,
            error: "Supabase browser client is unavailable. Running in local mode.",
          });
          setReady(true);
          return;
        }

        const [{ data: sessionData }, authListener] = await Promise.all([
          supabase.auth.getSession(),
          Promise.resolve(
            supabase.auth.onAuthStateChange((_event, session) => {
              void syncSession(session).catch((error) => {
                useAuthStore.getState().setAuthState({
                  status: "degraded",
                  user: null,
                  degraded: true,
                  error: error instanceof Error ? error.message : "Failed to sync auth state",
                });
              });
            }),
          ),
        ]);

        if (!unsubscribed) {
          await syncSession(sessionData.session);
          setReady(true);

          if (!sessionData.session && runtimeConfig.googleClientId && !isLoginPage) {
            void initGoogleOneTap(runtimeConfig.googleClientId, async (credential, nonce) => {
              await signInWithGoogleIdToken(credential, nonce);
            });
          }
        }

        return () => authListener.data.subscription.unsubscribe();
      } catch (error) {
        // Reaching here almost always means the Supabase backend was unreachable
        // (network/DPI). Surface it as an offline state rather than failing silently.
        useAuthStore.getState().setAuthState({
          status: "authenticated",
          user: createLocalModeUser(),
          degraded: true,
          offline: true,
          error: error instanceof Error ? `${error.message}. Running in local mode.` : "Failed to bootstrap auth. Running in local mode.",
        });
        setReady(true);
      } finally {
        window.clearTimeout(timeoutId);
      }
    }

    let cleanup: (() => void) | undefined;

    void boot().then((value) => {
      cleanup = value;
    });

    return () => {
      unsubscribed = true;
      controller.abort();
      window.clearTimeout(timeoutId);
      if (guestExpiryId !== undefined) {
        window.clearTimeout(guestExpiryId);
      }
      cleanup?.();
    };
  }, [isLoginPage, queryClient]);

  if (!ready) {
    return <BootSplash />;
  }

  return (
    <>
      {offline ? <ConnectionBanner /> : null}
      {children}
    </>
  );
}
