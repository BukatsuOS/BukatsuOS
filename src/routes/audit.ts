import { Hono } from "hono";
import { and, desc, eq, sql } from "drizzle-orm";
import { auditLogs, users } from "../db/schema.js";
import {
  requireAuth,
  requireRoles,
  type AppContextEnv,
} from "../middleware/auth.js";
import type { AuditLogEntry } from "../types/api.js";

const auditRoutes = new Hono<AppContextEnv>();

auditRoutes.use("*", requireAuth, requireRoles("advisor"));

auditRoutes.get("/", async (c) => {
  const db = c.get("db");
  const action = (c.req.query("action") ?? "").trim();
  const actorId = (c.req.query("actorId") ?? "").trim();
  const categoryId = (c.req.query("categoryId") ?? "").trim();
  const rawLimit = Number.parseInt(c.req.query("limit") ?? "50", 10);
  const rawOffset = Number.parseInt(c.req.query("offset") ?? "0", 10);

  const limit = Number.isInteger(rawLimit)
    ? Math.min(200, Math.max(1, rawLimit))
    : 50;
  const offset = Number.isInteger(rawOffset) ? Math.max(0, rawOffset) : 0;

  const conditions = [];
  if (action) conditions.push(eq(auditLogs.action, action));
  if (actorId) conditions.push(eq(auditLogs.actorId, actorId));
  if (categoryId) conditions.push(eq(auditLogs.categoryId, categoryId));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [countRows, rows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)` })
      .from(auditLogs)
      .where(whereClause),
    db
      .select({
        id: auditLogs.id,
        actorId: auditLogs.actorId,
        actorHandle: users.handle,
        action: auditLogs.action,
        targetType: auditLogs.targetType,
        targetId: auditLogs.targetId,
        categoryId: auditLogs.categoryId,
        metadataJson: auditLogs.metadataJson,
        createdAt: auditLogs.createdAt,
      })
      .from(auditLogs)
      .leftJoin(users, eq(auditLogs.actorId, users.id))
      .where(whereClause)
      .orderBy(desc(auditLogs.createdAt))
      .limit(limit)
      .offset(offset),
  ]);

  const logs: AuditLogEntry[] = rows.map((row) => {
    let metadata: Record<string, unknown> | null = null;
    if (row.metadataJson) {
      try {
        metadata = JSON.parse(row.metadataJson) as Record<string, unknown>;
      } catch {
        metadata = null;
      }
    }
    return {
      id: row.id,
      actorId: row.actorId,
      actorHandle: row.actorHandle,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      categoryId: row.categoryId,
      metadata,
      createdAt: row.createdAt,
    };
  });

  return c.json(
    {
      logs,
      total: Number(countRows[0]?.count ?? 0),
      limit,
      offset,
    },
    200,
  );
});

export { auditRoutes };
