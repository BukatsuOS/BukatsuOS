import type { ContextSensitivity } from "../config/types.js";
import type { KnowledgeStatus } from "../types/api.js";

/**
 * Sanitizes an arbitrary user search string into a safe SQLite FTS5 `MATCH`
 * expression. Strips FTS5 syntax/operator tokens (`"`, `*`, `^`, `()`, `:`,
 * `NEAR`, `AND`, `OR`, `NOT`, etc.) so malformed input can NEVER cause FTS5
 * syntax errors or query injection.
 */
export function sanitizeFts5Query(rawQuery: string): string | null {
  const cleaned = rawQuery
    .normalize("NFKC")
    // Strip characters with special meaning in SQLite FTS5 syntax
    .replace(/["'*^():{}[\]\\+\-;,.?!@#$%&|~`/<>=]/g, " ")
    .trim();

  if (!cleaned) return null;

  const FTS_KEYWORDS = new Set(["and", "or", "not", "near"]);
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !FTS_KEYWORDS.has(t.toLowerCase()))
    .slice(0, 12);

  if (tokens.length === 0) return null;

  // Quote each token so FTS5 treats it strictly as a literal term
  return tokens.map((token) => `"${token.replace(/"/g, "")}"`).join(" ");
}

export interface FtsKnowledgeRow {
  id: string;
  slug: string;
  title: string;
  body_md: string;
  tags_json: string;
  sensitivity: ContextSensitivity;
  status: KnowledgeStatus;
  author_id: string;
  author_handle: string | null;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

/**
 * Executes a parameterized full-text search against `knowledge_docs_fts`
 * joined to `knowledge_docs`. ZERO access to any PII table.
 */
export async function searchKnowledgeWithFts(
  d1: D1Database,
  params: {
    rawQuery: string;
    allowInternalClub: boolean;
    sensitivityFilter?: ContextSensitivity | null;
    statusFilter?: KnowledgeStatus | null;
    limit: number;
    offset: number;
  },
): Promise<{ rows: FtsKnowledgeRow[]; usedFts: boolean }> {
  const safeMatch = sanitizeFts5Query(params.rawQuery);
  if (!safeMatch) {
    return { rows: [], usedFts: false };
  }

  const whereParts: string[] = ["knowledge_docs_fts MATCH ?"];
  const bindings: unknown[] = [safeMatch];

  if (!params.allowInternalClub) {
    whereParts.push("d.sensitivity = 'public'");
  } else if (params.sensitivityFilter) {
    whereParts.push("d.sensitivity = ?");
    bindings.push(params.sensitivityFilter);
  }

  if (params.statusFilter) {
    whereParts.push("d.status = ?");
    bindings.push(params.statusFilter);
  } else {
    whereParts.push("d.status != 'archived'");
  }

  const sqlQuery = `
    SELECT
      d.id,
      d.slug,
      d.title,
      d.body_md,
      d.tags_json,
      d.sensitivity,
      d.status,
      d.author_id,
      u.handle AS author_handle,
      d.updated_by,
      d.created_at,
      d.updated_at
    FROM knowledge_docs_fts
    INNER JOIN knowledge_docs d ON d.rowid = knowledge_docs_fts.rowid
    LEFT JOIN users u ON u.id = d.author_id
    WHERE ${whereParts.join(" AND ")}
    ORDER BY bm25(knowledge_docs_fts), d.updated_at DESC
    LIMIT ? OFFSET ?
  `;

  bindings.push(params.limit, params.offset);

  const res = await d1
    .prepare(sqlQuery)
    .bind(...bindings)
    .all<FtsKnowledgeRow>();

  return { rows: res.results ?? [], usedFts: true };
}
