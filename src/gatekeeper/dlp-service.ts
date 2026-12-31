import type { BukatsuDb } from "../db/client.js";
import type { AppEnv } from "../types/env.js";
import {
  scanTextForPii,
  toClientSafeDlpResult,
  type ClientSafeDlpScanResult,
  type DlpScanResult,
} from "./dlp.js";
import {
  DlpKeyUnavailableError,
  loadRegisteredRealNamesForDlp,
} from "./name-guard.js";

export { DlpKeyUnavailableError };

export interface FailClosedDlpCheck {
  raw: DlpScanResult;
  clientSafe: ClientSafeDlpScanResult;
  detectionKinds: Array<"registered_name" | "pattern">;
}

/**
 * Runs Layer 2 DLP across one or more text segments with server-side encrypted
 * member real-name matching.
 *
 * Security invariants:
 * - Throws `DlpKeyUnavailableError` (fail-closed) when encrypted name records
 *   exist in D1 and `PII_MASTER_KEY` is missing.
 * - `clientSafe` strips `member_real_name` rule codes and never leaks matched names.
 */
export async function runFailClosedDlpCheck(
  db: BukatsuDb,
  env: AppEnv,
  texts: readonly string[],
): Promise<FailClosedDlpCheck> {
  const registeredRealNames = await loadRegisteredRealNamesForDlp(db, env);
  const combined = texts.filter(Boolean).join("\n");
  const raw = scanTextForPii(combined, { registeredRealNames });
  const clientSafe = toClientSafeDlpResult(raw);
  const detectionKinds = Array.from(
    new Set(
      raw.findings.map((f) =>
        f.code === "member_real_name" ? "registered_name" : "pattern",
      ),
    ),
  );
  return { raw, clientSafe, detectionKinds };
}
