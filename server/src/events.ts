import type { ServerResponse } from "node:http";
import type { DeviceRole } from "./types.js";

export type CadernoEventType =
  | "connected"
  | "note.upserted"
  | "note.deleted"
  | "note.conflict"
  | "notebook.updated"
  | "task.toggled"
  | "capture.created"
  | "share.updated";

export interface CadernoEventPayload {
  type: CadernoEventType;
  seq?: number;
  noteId?: string;
  notebookId?: string;
  conflictCopyId?: string;
  timestamp: string;
  data?: unknown;
  audienceDeviceId?: string;
}

interface SseClient {
  id: string;
  deviceId: string;
  role: DeviceRole;
  res: ServerResponse;
  canReceive: (ev: CadernoEventPayload) => boolean;
  singleEvent?: boolean;
}

export class EventBus {
  readonly #clients = new Map<string, SseClient>();
  #heartbeatTimer?: NodeJS.Timeout;

  constructor(heartbeatIntervalMs = 25_000) {
    this.#heartbeatTimer = setInterval(() => {
      this.broadcastComment("ping");
    }, heartbeatIntervalMs);
    this.#heartbeatTimer.unref();
  }

  subscribe(client: SseClient): () => void {
    this.#clients.set(client.id, client);
    if (!client.singleEvent) this.sendTo(client, {
      type: "connected",
      timestamp: new Date().toISOString(),
      data: { deviceId: client.deviceId, role: client.role },
    });

    return () => {
      this.#clients.delete(client.id);
    };
  }

  publish(event: CadernoEventPayload): void {
    for (const client of this.#clients.values()) {
      if (!client.canReceive(event)) continue;
      const { audienceDeviceId: _audience, ...payload } = event;
      this.sendTo(client, client.role === "owner" ? payload : { type: event.type, timestamp: event.timestamp });
      if (client.singleEvent) client.res.end();
    }
  }

  disconnectDevice(deviceId: string): void {
    for (const client of this.#clients.values()) {
      if (client.deviceId === deviceId) client.res.end();
    }
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  close(): void {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    for (const client of this.#clients.values()) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.#clients.clear();
  }

  private sendTo(client: SseClient, event: CadernoEventPayload): void {
    try {
      const idLine = event.seq ? `id: ${event.seq}\n` : "";
      client.res.write(`${idLine}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      this.#clients.delete(client.id);
    }
  }

  private broadcastComment(comment: string): void {
    for (const client of this.#clients.values()) {
      try {
        client.res.write(`: ${comment}\n\n`);
      } catch {
        this.#clients.delete(client.id);
      }
    }
  }
}
