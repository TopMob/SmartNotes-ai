// From SmartNotes-web: node --import tsx --test tests/admin-and-analysis.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { hasAdminAccess } from "../src/shared/api/supabase/admin-access.ts";

const user = { email: "Owner@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" };

test("admin access requires an exact confirmed address in the server allowlist", () => {
  const list = "first@example.org, OWNER@example.com ,";
  assert.equal(hasAdminAccess(user, list), true);
  assert.equal(hasAdminAccess({ ...user, email_confirmed_at: null }, list), false);
  assert.equal(hasAdminAccess({ ...user, email: "" }, list), false);
  assert.equal(hasAdminAccess(user, "other-owner@example.com"), false);
  assert.equal(hasAdminAccess(user, undefined), false);
});

test("paused analysis keeps existing work without sending or scheduling requests", async (t) => {
  delete process.env.NEXT_PUBLIC_AUTO_ANALYZE;
  const storage = {
    getItem: () => JSON.stringify(["existing"]),
    setItem: t.mock.fn(),
  };
  globalThis.window = { localStorage: storage, addEventListener: t.mock.fn() };
  t.after(() => { delete globalThis.window; });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response());
  const queue = await import("../src/services/ai/ai-queue.ts");
  queue.startBackgroundAiScheduler();
  queue.scheduleAiAnalysis("new");
  await queue.processAiQueue();
  assert.deepEqual(queue.listPendingAiAnalysis(), ["existing"]);
  assert.equal(storage.setItem.mock.callCount(), 0);
  assert.equal(window.addEventListener.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("the sidebar only shows admin tools for the current authorized account", async (t) => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { useAuthStore } = await import("../src/features/auth/model/auth-store.ts");
  const { Sidebar } = await import("../src/features/app-shell/ui/components/Sidebar.tsx");
  const { getUiCopy } = await import("../src/shared/lib/i18n.ts");
  const copy = getUiCopy("ru");
  // Zustand reads the initial snapshot during server rendering.
  const initial = useAuthStore.getInitialState();
  const original = { ...initial };
  t.after(() => Object.assign(initial, original));

  for (const [id, granted, visible] of [
    ["admin", true, true],
    ["admin", false, false],
    ["other-account", true, false],
    ["guest_test", true, false],
    ["local-user", true, false],
  ]) {
    const client = new QueryClient();
    Object.assign(initial, { user: { id, email: user.email }, status: "authenticated" });
    const cachedId = id === "other-account" ? "admin" : id;
    client.setQueryData(["admin-access", cachedId, user.email], granted);
    const sidebar = createElement(Sidebar, { copy, currentView: "notes", folders: [], invitesCount: 0 });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, sidebar));
    assert.equal(html.includes(copy.shell.adminTools), visible, id);
    client.clear();
  }
});
