import { requireAdminAuthorization } from "@/shared/api/supabase/auth-guard";

const headers = { "Cache-Control": "private, no-store" };

export async function GET() {
  try {
    const { user } = await requireAdminAuthorization();
    return Response.json({ userId: user.id, isAdmin: true }, { headers });
  } catch (error) {
    const status = error instanceof Error && error.message === "Forbidden" ? 403 : 401;
    return Response.json({ isAdmin: false }, { status, headers });
  }
}
