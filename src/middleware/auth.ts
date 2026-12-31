import type { MiddlewareHandler } from "hono";
import { eq } from "drizzle-orm";
import { createDb, hashClientIp, type BukatsuDb } from "../db/client.js";
import { users } from "../db/schema.js";
import {
  getSession,
  parseCookie,
  SESSION_COOKIE_NAME,
} from "../auth/session.js";
import type { AppEnv } from "../types/env.js";
import type { AuthUser } from "../types/api.js";
import type { ClubRole } from "../config/types.js";

export interface AppVariables {
  db: BukatsuDb;
  authUser: AuthUser;
  sessionToken: string;
  ipHash: string;
}

export type AppContextEnv = {
  Bindings: AppEnv;
  Variables: AppVariables;
};

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * CSRF guard for all state-changing API routes.
 * Enforces:
 * 1. If `Origin` header is present, it MUST match the request origin.
 * 2. Requires custom header `X-Requested-With: BukatsuOS` (blocks cross-site form/beacon CSRF).
 */
export const csrfGuard: MiddlewareHandler<AppContextEnv> = async (c, next) => {
  if (!STATE_CHANGING_METHODS.has(c.req.method.toUpperCase())) {
    return next();
  }

  const origin = c.req.header("Origin");
  const requestOrigin = new URL(c.req.url).origin;
  if (origin && origin !== requestOrigin) {
    return c.json(
      {
        error: "不正なオリジンからのリクエストです。",
        code: "CSRF_ORIGIN_MISMATCH",
      },
      403,
    );
  }

  const requestedWith = c.req.header("X-Requested-With");
  if (requestedWith !== "BukatsuOS") {
    return c.json(
      {
        error: "CSRF検証ヘッダー (X-Requested-With: BukatsuOS) が必要です。",
        code: "CSRF_HEADER_MISSING",
      },
      403,
    );
  }

  return next();
};

/**
 * Attaches Drizzle DB client and hashed client IP for API handlers.
 */
export const attachRequestContext: MiddlewareHandler<AppContextEnv> = async (
  c,
  next,
) => {
  if (c.env?.DB) {
    c.set("db", createDb(c.env.DB));
  }
  const ipHash = await hashClientIp(c.req.raw, c.env);
  c.set("ipHash", ipHash);
  return next();
};

/**
 * Verifies KV session cookie and confirms the user is active in D1.
 */
export const requireAuth: MiddlewareHandler<AppContextEnv> = async (
  c,
  next,
) => {
  if (!c.env?.KV || !c.env?.DB) {
    return c.json(
      {
        error: "データベースまたはKVバインディングが構成されていません。",
        code: "BINDINGS_UNAVAILABLE",
      },
      503,
    );
  }

  const rawToken = parseCookie(c.req.header("Cookie"), SESSION_COOKIE_NAME);
  if (!rawToken) {
    return c.json(
      { error: "ログインが必要です。", code: "UNAUTHENTICATED" },
      401,
    );
  }

  const session = await getSession(c.env.KV, rawToken);
  if (!session) {
    return c.json(
      {
        error: "セッションが無効または期限切れです。再ログインしてください。",
        code: "SESSION_EXPIRED",
      },
      401,
    );
  }

  const db = c.get("db") ?? createDb(c.env.DB);
  const [userRow] = await db
    .select({
      id: users.id,
      loginId: users.loginId,
      handle: users.handle,
      role: users.role,
      grade: users.grade,
      graduationYear: users.graduationYear,
      team: users.team,
      githubUsername: users.githubUsername,
      avatarUrl: users.avatarUrl,
      status: users.status,
    })
    .from(users)
    .where(eq(users.id, session.userId))
    .limit(1);

  if (!userRow || userRow.status !== "active") {
    return c.json(
      {
        error: "アカウントが無効または停止されています。",
        code: "ACCOUNT_INACTIVE",
      },
      401,
    );
  }

  c.set("db", db);
  c.set("authUser", userRow);
  c.set("sessionToken", rawToken);
  return next();
};

/**
 * Role-based access guard factory. Must run after `requireAuth`.
 */
export function requireRoles(
  ...allowed: ClubRole[]
): MiddlewareHandler<AppContextEnv> {
  const allowedSet = new Set<ClubRole>(allowed);
  return async (c, next) => {
    const authUser = c.get("authUser");
    if (!authUser) {
      return c.json(
        { error: "ログインが必要です。", code: "UNAUTHENTICATED" },
        401,
      );
    }
    if (!allowedSet.has(authUser.role)) {
      return c.json(
        {
          error: "この操作を実行する権限がありません。",
          code: "FORBIDDEN",
        },
        403,
      );
    }
    return next();
  };
}
