import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import { HubHttpError, type PairSession } from "../../../server/src/pairing-client";
import { createDemoNotes, DEMO_NOTEBOOKS } from "../../../web/src/lib/demoData";
import { applyDelta, applyPush, emptyCache, type DeltaPage, type LocalCache, type PushResult } from "../../../web/src/lib/offline";
import { mobileHub } from "./hub";

export type LocalSession = PairSession | "demo";

export function useNotes(session: LocalSession) {
  const key = session === "demo" ? "caderno.notes.demo" :
    `caderno.notes:${session.serverUrl}:${session.deviceId}`;
  const hub = useMemo(() => session === "demo" ? null :
    mobileHub(session.serverUrl, session.fingerprint, session.token), [session]);
  const [cache, setCache] = useState<LocalCache | null>(null);
  const [status, setStatus] = useState("");
  const current = useRef<LocalCache | null>(null);
  const writes = useRef(Promise.resolve());
  const flightRef = useRef<{ again: boolean } | null>(null);
  const alive = useRef(false);

  const persist = useCallback((next: LocalCache) => {
    current.current = next;
    setCache(next);
    const write = writes.current.catch(() => {}).then(() => AsyncStorage.setItem(key, JSON.stringify(next)));
    writes.current = write;
    return write;
  }, [key]);

  const sync = useCallback(async () => {
    if (!hub || !current.current || !alive.current) return;
    if (flightRef.current) {
      flightRef.current.again = true;
      return;
    }
    const flight = { again: false };
    flightRef.current = flight;
    const active = () => alive.current && flightRef.current === flight;
    setStatus("Sincronizando…");
    let message = "Sincronizado";
    try {
      do {
        flight.again = false;
        await writes.current;
        const pending = current.current.outbox.slice(0, 200);
        if (pending.length) {
          const { results } = await hub.request<{ results: PushResult[] }>("/v1/sync/push", {
            method: "POST", body: { mutations: pending },
          });
          if (!active()) return;
          await persist(applyPush(current.current, pending, results));
          if (results.some(({ status }) => status === "conflict")) message = "Conflito preservado. Confira suas notas.";
          if (results.some(({ status }) => status === "forbidden" || status === "not_found")) {
            message = "Alterações locais pendentes. Confira as permissões.";
          } else if (pending.length === 200) {
            flight.again = true;
          }
        }
        let hasMore: boolean;
        do {
          const page = await hub.request<DeltaPage>(`/v1/sync/changes?since=${current.current.cursor}`);
          if (!active()) return;
          await persist(applyDelta(current.current, page));
          hasMore = page.hasMore;
        } while (hasMore && active());
      } while (flight.again && active());
    } catch (error) {
      message = error instanceof HubHttpError && error.status === 401 ?
        "Sessão revogada ou expirada. Pareie novamente." : "Offline · alterações mantidas no aparelho";
    } finally {
      if (active()) {
        flightRef.current = null;
        setStatus(message);
      }
    }
  }, [hub, persist]);

  useEffect(() => {
    let disposed = false;
    alive.current = true;
    void AsyncStorage.getItem(key).then((raw) => {
      if (disposed) return;
      const restored = raw ? JSON.parse(raw) as LocalCache :
        session === "demo" ? { ...emptyCache(DEMO_NOTEBOOKS), notes: createDemoNotes() } : emptyCache();
      current.current = restored;
      setCache(restored);
      void sync();
    }).catch(() => {
      if (!disposed) setStatus("Falha ao ler as notas salvas neste aparelho.");
    });

    const foreground = AppState.addEventListener("change", (state) => {
      if (state === "active") void sync();
    });
    if (hub) void (async () => {
      while (!disposed) {
        try {
          if (AppState.currentState === "active") {
            await hub.waitForEvent();
            if (!disposed) void sync();
          } else {
            await new Promise((resolve) => setTimeout(resolve, 2500));
          }
        } catch (error) {
          if (error instanceof HubHttpError && error.status === 401) return;
          await new Promise((resolve) => setTimeout(resolve, 2500));
          if (!disposed && AppState.currentState === "active") void sync();
        }
      }
    })();
    return () => {
      disposed = true;
      alive.current = false;
      flightRef.current = null;
      foreground.remove();
    };
  }, [hub, key, session, sync]);

  async function edit(update: (snapshot: LocalCache) => LocalCache) {
    if (!current.current) throw new Error("Aguarde o carregamento das notas.");
    await persist(update(current.current));
    void sync();
  }

  return { cache, status, edit, sync, hub };
}
