import { useEffect, useState } from "react";
import { useAuthStore } from "@/features/auth/model/auth-store";
import { noteDB, remoteScope, type Job } from "@/features/notes/api/local-notes-repository";
import { publish, subscribe } from "../event-bus";

export function useSyncQueue() {
  const scope = useAuthStore(state => state.user?.id);
  const [queue, setQueue] = useState<{ scope: string; jobs: Job[] }>();
  useEffect(() => {
    if (!scope || !remoteScope(scope)) return;
    let disposed = false;
    async function refresh() {
      if (!scope) return;
      try {
        const jobs = await (await noteDB(scope)).getAll("pending");
        if (!disposed) setQueue({ scope, jobs });
      } catch {
        publish("syncFailed", { message: "Cannot read pending changes" });
      }
    }
    void refresh();
    const queued = subscribe("syncQueued", refresh);
    const completed = subscribe("syncCompleted", refresh);
    return () => { disposed = true; queued(); completed(); };
  }, [scope]);
  return queue && queue.scope === scope ? queue.jobs : [];
}
