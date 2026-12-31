import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema.js";
import { sha256Hex } from "../gatekeeper/crypto.js";
import type { AppEnv } from "../types/env.js";

export function createDb(d1: D1Database) {
  return drizzle(d1, { schema });
}

export type BukatsuDb = ReturnType<typeof createDb>;

export async function hashClientIp(
  request: Request,
  env: AppEnv | undefined,
): Promise<string> {
  const rawIp =
    request.headers.get("CF-Connecting-IP") ??
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ??
    "unknown";
  const salt = env?.SESSION_SECRET ?? "bukatsu-dev-ip-salt";
  return sha256Hex(`${salt}:${rawIp}`);
}

export interface AuditLogInput {
  actorId: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  categoryId?: string | null;
  /** MUST NEVER contain plaintext PII, passwords, tokens, or raw DLP-blocked prompts */
  metadata?: Record<string, unknown> | null;
  ipHash?: string | null;
}

export async function writeAuditLog(
  db: BukatsuDb,
  input: AuditLogInput,
): Promise<void> {
  await db.insert(schema.auditLogs).values({
    id: crypto.randomUUID(),
    actorId: input.actorId,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId ?? null,
    categoryId: input.categoryId ?? null,
    metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
    ipHash: input.ipHash ?? null,
  });
}
