"use client";

import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "../model/auth-store";
import { isGuestUser } from "../lib/guest-session";

export function useAdminAccess() {
  const user = useAuthStore((state) => state.user);
  const authenticated = useAuthStore((state) => state.status === "authenticated" && !state.degraded);
  const enabled = authenticated && !!user?.email && user.id !== "local-user" && !isGuestUser(user);

  const access = useQuery({
    queryKey: ["admin-access", user?.id, user?.email],
    enabled,
    retry: false,
    refetchOnWindowFocus: true,
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/admin/access", { cache: "no-store", signal });
      if (response.status === 401 || response.status === 403) return false;
      if (!response.ok) throw new Error("Admin access check failed");
      const data = await response.json();
      return data.isAdmin === true && data.userId === user?.id;
    },
  });

  return enabled && access.isSuccess && access.data === true;
}
