import type { User } from "@supabase/supabase-js";

export function hasAdminAccess(user: Pick<User, "email" | "email_confirmed_at">, allowlist: string | undefined) {
  const email = user.email?.trim().toLowerCase();
  if (!email || !user.email_confirmed_at || !allowlist) return false;

  return allowlist.split(",").some((entry) => entry.trim().toLowerCase() === email);
}
