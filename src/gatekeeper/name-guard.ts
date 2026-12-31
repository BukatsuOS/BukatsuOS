import { eq } from "drizzle-orm";
import { memberPiiFields, piiCategories } from "../db/schema.js";
import type { BukatsuDb } from "../db/client.js";
import { decryptField, importAesGcmKey } from "./crypto.js";
import type { AppEnv } from "../types/env.js";

export class DlpKeyUnavailableError extends Error {
  constructor() {
    super(
      "PII_MASTER_KEY secret is required to run server-side real-name DLP scanning against encrypted member records.",
    );
    this.name = "DlpKeyUnavailableError";
  }
}

/**
 * Loads decrypted member/guardian real names strictly in request-scoped memory
 * from PII categories marked `include_in_dlp_name_guard = 1` (e.g. `identity`,
 * `emergency_contact`).
 *
 * Security invariants:
 * - NEVER cached in module-level globals across Worker requests.
 * - NEVER returned to the client or written to logs/audit_logs.
 * - Fails CLOSED (`DlpKeyUnavailableError`) if encrypted name records exist
 *   while `PII_MASTER_KEY` is missing.
 */
export async function loadRegisteredRealNamesForDlp(
  db: BukatsuDb,
  env: AppEnv,
): Promise<string[]> {
  const rows = await db
    .select({
      userId: memberPiiFields.userId,
      categoryId: memberPiiFields.categoryId,
      fieldKey: memberPiiFields.fieldKey,
      ciphertext: memberPiiFields.ciphertext,
      encryptAtRest: piiCategories.encryptAtRest,
    })
    .from(memberPiiFields)
    .innerJoin(
      piiCategories,
      eq(memberPiiFields.categoryId, piiCategories.id),
    )
    .where(eq(piiCategories.includeInDlpNameGuard, true));

  const nameRows = rows.filter((row) => {
    const keyLower = row.fieldKey.toLowerCase();
    return (
      keyLower.includes("name") ||
      keyLower.includes("shimei") ||
      keyLower.includes("kana")
    );
  });

  if (nameRows.length === 0) return [];

  let aesKey: CryptoKey | null = null;
  if (nameRows.some((r) => r.encryptAtRest)) {
    if (!env?.PII_MASTER_KEY) {
      throw new DlpKeyUnavailableError();
    }
    aesKey = await importAesGcmKey(env.PII_MASTER_KEY);
  }

  const names: string[] = [];
  for (const row of nameRows) {
    try {
      const value =
        row.encryptAtRest && aesKey
          ? await decryptField(
              row.ciphertext,
              aesKey,
              `${row.userId}:${row.categoryId}:${row.fieldKey}`,
            )
          : row.ciphertext;
      const trimmed = value.trim();
      if (trimmed.length >= 2) {
        names.push(trimmed);
      }
    } catch {
      // Skip corrupted/unreadable row without breaking DLP scanning for other members
    }
  }

  return names;
}
