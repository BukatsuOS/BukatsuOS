/**
 * Layer 2 of the 4-Layer AI Gatekeeper: Server-side Pre-send DLP Scanner.
 *
 * Security invariant:
 * - Never returns matched real names, raw PII values, or member identifiers
 *   in findings or user-facing error messages (prevents real-name oracle leaks).
 */

export type DlpRuleCode =
  | "jp_phone"
  | "email"
  | "jp_postal_or_address"
  | "student_id"
  | "member_real_name";

export interface DlpFinding {
  code: DlpRuleCode;
  /** Generic, non-leaking Japanese warning suitable for showing to any user */
  genericWarning: string;
}

export interface DlpScanOptions {
  /**
   * Decrypted real names loaded strictly on the server from PII categories
   * marked `includeInDlpNameGuard: true`. Never passed back to the client.
   */
  registeredRealNames?: readonly string[];
  /** Optional custom student ID regexes configured for the school */
  extraStudentIdPatterns?: readonly RegExp[];
}

export type ClientSafeDlpCode =
  | Exclude<DlpRuleCode, "member_real_name">
  | "pii_policy_violation";

export interface ClientSafeDlpFinding {
  code: ClientSafeDlpCode;
  genericWarning: string;
}

export interface ClientSafeDlpScanResult {
  blocked: boolean;
  findings: ClientSafeDlpFinding[];
  userMessage: string | null;
}

export interface DlpScanResult {
  blocked: boolean;
  findings: DlpFinding[];
  /** Safe combined message for HTTP 422 responses (contains zero PII) */
  userMessage: string | null;
}

const JP_PHONE_PATTERNS: readonly RegExp[] = [
  // Mobile (070/080/090) & IP phone (050) with optional hyphens/spaces
  /(?<![0-9A-Za-z-])0[5789]0[-\s]?\d{4}[-\s]?\d{4}(?![0-9A-Za-z-])/,
  // Japanese domestic landline (e.g. 03-1234-5678, 045-123-4567, 0120-123-456)
  /(?<![0-9A-Za-z-])0\d{1,4}-\d{1,4}-\d{3,4}(?![0-9A-Za-z-])/,
];

const EMAIL_PATTERN =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

const JP_POSTAL_PATTERN =
  /(?:〒\s?\d{3}-\d{4}(?!\d)|(?<![0-9A-Za-z-])\d{3}-\d{4}(?![0-9A-Za-z-]))/;

const JP_ADDRESS_PATTERN =
  /(?:北海道|(?:東京|京都|大阪)[都道府県]|[^\s]{2,3}県)[^\s、。]{1,12}[市区町村郡][^\s、。]{1,24}(?:\d+丁目|\d+[-ー番地]\d+)/;

const DEFAULT_STUDENT_ID_PATTERNS: readonly RegExp[] = [
  // Explicit labeled student ID (e.g. 学籍番号: 26A1042, 出席番号 12)
  /(?:学籍番号|生徒番号)\s*[:：]?\s*[A-Za-z0-9-]{4,16}/,
  // Common school student ID format: 2-digit year + letter/hyphen + 3-5 digits (e.g. 26S0123, S2026-042)
  /\b(?:[A-Z]{1,2}\d{2}[-]?\d{3,5}|\d{2}[A-Z]\d{3,5})\b/,
];

const INVISIBLE_FORMAT_CHARS_RE =
  /[\u200B-\u200D\u2060\uFEFF\u00AD\p{Cf}]/gu;

function normalizeForNameMatch(text: string): string {
  return text
    .normalize("NFKC")
    .replace(INVISIBLE_FORMAT_CHARS_RE, "")
    .replace(/[\s\u3000・･\-_.]/g, "")
    .toLowerCase();
}

function matchesRegisteredRealName(
  input: string,
  registeredRealNames: readonly string[],
): boolean {
  if (registeredRealNames.length === 0) return false;
  const normalizedInput = normalizeForNameMatch(input);
  if (normalizedInput.length < 2) return false;

  for (const rawName of registeredRealNames) {
    const normalizedName = normalizeForNameMatch(rawName);
    // Ignore overly short tokens (<2 chars) to avoid noisy false positives
    if (normalizedName.length < 2) continue;
    if (normalizedInput.includes(normalizedName)) {
      return true;
    }
  }
  return false;
}

/**
 * Scans outbound AI prompt/context text for sensitive PII before calling any LLM.
 */
export function scanTextForPii(
  input: string,
  options: DlpScanOptions = {},
): DlpScanResult {
  const findings: DlpFinding[] = [];
  const normalizedInput = input
    .normalize("NFKC")
    .replace(INVISIBLE_FORMAT_CHARS_RE, "");

  if (JP_PHONE_PATTERNS.some((re) => re.test(normalizedInput))) {
    findings.push({
      code: "jp_phone",
      genericWarning: "電話番号と思われる文字列が検出されました。",
    });
  }

  if (EMAIL_PATTERN.test(normalizedInput)) {
    findings.push({
      code: "email",
      genericWarning: "メールアドレスと思われる文字列が検出されました。",
    });
  }

  if (
    JP_POSTAL_PATTERN.test(normalizedInput) ||
    JP_ADDRESS_PATTERN.test(normalizedInput)
  ) {
    findings.push({
      code: "jp_postal_or_address",
      genericWarning: "郵便番号または住所と思われる文字列が検出されました。",
    });
  }

  const studentIdPatterns = [
    ...DEFAULT_STUDENT_ID_PATTERNS,
    ...(options.extraStudentIdPatterns ?? []),
  ];
  if (studentIdPatterns.some((re) => re.test(normalizedInput))) {
    findings.push({
      code: "student_id",
      genericWarning: "学籍番号・生徒番号と思われる文字列が検出されました。",
    });
  }

  if (
    options.registeredRealNames &&
    matchesRegisteredRealName(input, options.registeredRealNames)
  ) {
    findings.push({
      code: "member_real_name",
      // Intentionally neutral: NEVER reveal that a registered member name matched
      // (prevents real-name oracle attacks by non-privileged users).
      genericWarning:
        "個人情報保護ポリシーに抵触する可能性がある表現が検出されました。",
    });
  }

  if (findings.length === 0) {
    return { blocked: false, findings: [], userMessage: null };
  }

  return {
    blocked: true,
    findings,
    userMessage:
      "AIへの送信前チェック（DLP）により、個人情報を含む可能性があるため送信をブロックしました。該当箇所を削除または伏せ字にして再試行してください。",
  };
}

/**
 * Strips server-only rule identifiers (such as `member_real_name`) before
 * returning DLP scan results to HTTP clients, preventing real-name oracle leaks.
 */
export function toClientSafeDlpResult(
  result: DlpScanResult,
): ClientSafeDlpScanResult {
  if (!result.blocked) {
    return { blocked: false, findings: [], userMessage: null };
  }

  const seen = new Set<string>();
  const safeFindings: ClientSafeDlpFinding[] = [];
  for (const finding of result.findings) {
    const safeCode: ClientSafeDlpCode =
      finding.code === "member_real_name"
        ? "pii_policy_violation"
        : finding.code;
    const safeWarning =
      finding.code === "member_real_name"
        ? "個人情報保護ポリシーに抵触する可能性がある表現が検出されました。"
        : finding.genericWarning;
    const dedupKey = `${safeCode}:${safeWarning}`;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      safeFindings.push({ code: safeCode, genericWarning: safeWarning });
    }
  }

  return {
    blocked: true,
    findings: safeFindings,
    userMessage: result.userMessage,
  };
}
