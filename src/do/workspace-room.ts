import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../types/env.js";
import type { WorkspacePushEvent } from "../types/api.js";

export interface WorkspaceSocketAttachment {
  userId: string;
  handle: string;
}

function normalizeCloseCode(code: number): number {
  // WebSocket close() only accepts 1000 or 3000-4999 from application code
  if (code === 1000 || (code >= 3000 && code <= 4999)) {
    return code;
  }
  return 1000;
}

function safeDecodeHandle(raw: string | null): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function isPingMessage(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === "ping") return true;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { type?: unknown };
      return parsed?.type === "ping";
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Per-shared-workspace WebSocket Hibernation room (`getByName(workspaceId)`).
 * D1 remains the single Source of Truth; this DO manages connected WebSockets
 * and broadcasts push notifications on new messages, approval changes, and
 * membership updates.
 */
export class WorkspaceRoomDO extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
  }

  override fetch(request: Request): Response {
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader?.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", {
        status: 426,
        headers: {
          Upgrade: "websocket",
        },
      });
    }

    const userId = request.headers.get("X-Bukatsu-User-Id")?.trim() ?? "";
    if (!userId) {
      return new Response("Missing authenticated user context", {
        status: 401,
      });
    }

    const handle = safeDecodeHandle(
      request.headers.get("X-Bukatsu-User-Handle"),
    );

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server, [userId]);
    const attachment: WorkspaceSocketAttachment = { userId, handle };
    server.serializeAttachment(attachment);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  override webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): void {
    const text =
      typeof message === "string"
        ? message
        : new TextDecoder().decode(message);

    if (isPingMessage(text)) {
      try {
        ws.send(
          JSON.stringify({
            type: "pong",
            timestamp: new Date().toISOString(),
          }),
        );
      } catch {
        // Ignore send errors on closing sockets
      }
    }
    // Arbitrary client writes are ignored; D1 + REST POST remains the write path.
  }

  override webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): void {
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(normalizeCloseCode(code), reason.slice(0, 120) || "Closed");
      }
    } catch {
      // Socket already closed
    }
  }

  override webSocketError(ws: WebSocket, _error: unknown): void {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Socket already closed
    }
  }

  async broadcastEvent(
    event: WorkspacePushEvent,
  ): Promise<{ delivered: number }> {
    const payload = JSON.stringify({
      ...event,
      timestamp: event.timestamp ?? new Date().toISOString(),
    });

    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
        delivered++;
      } catch {
        try {
          ws.close(1011, "Delivery failed");
        } catch {
          // Ignore cleanup errors
        }
      }
    }
    return { delivered };
  }

  async disconnectUser(userId: string): Promise<{ closed: number }> {
    let closed = 0;
    for (const ws of this.ctx.getWebSockets(userId)) {
      try {
        ws.close(4003, "Membership revoked");
        closed++;
      } catch {
        // Ignore already-closed sockets
      }
    }
    return { closed };
  }

  async closeAll(): Promise<{ closed: number }> {
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4004, "Workspace deleted");
        closed++;
      } catch {
        // Ignore already-closed sockets
      }
    }
    return { closed };
  }
}
