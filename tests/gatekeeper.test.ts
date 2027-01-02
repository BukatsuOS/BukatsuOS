import { describe, expect, it } from "vitest";
import {
  decryptField,
  encryptField,
  generateMasterKeyBase64,
  importAesGcmKey,
  timingSafeEqualStrings,
} from "../src/gatekeeper/crypto.js";
import { scanTextForPii, toClientSafeDlpResult } from "../src/gatekeeper/dlp.js";
import {
  assertByokOwnership,
  evaluateProviderDataPolicy,
  selectPolicyCompliantProvider,
} from "../src/gatekeeper/policy.js";
import {
  GATEKEEPER_TOOL_CATALOG,
  isAllowedAiTool,
  requiresGatekeeperApproval,
  validateToolCall,
} from "../src/gatekeeper/tools.js";
import { hashPassword, verifyPassword } from "../src/auth/password.js";
import bukatsuConfig from "../bukatsu.config.js";

describe("Layer 4 / Storage: AES-256-GCM field encryption", () => {
  it("encrypts and decrypts with unique IV per call and AAD binding", async () => {
    const masterKey = generateMasterKeyBase64();
    const key = await importAesGcmKey(masterKey);
    const aad = "user-1:identity:real_name";

    const ct1 = await encryptField("山田 太郎", key, aad);
    const ct2 = await encryptField("山田 太郎", key, aad);

    expect(ct1.startsWith("v1:")).toBe(true);
    expect(ct2.startsWith("v1:")).toBe(true);
    // Unique 96-bit IV per encryption guarantees distinct ciphertexts
    expect(ct1).not.toBe(ct2);

    expect(await decryptField(ct1, key, aad)).toBe("山田 太郎");
    expect(await decryptField(ct2, key, aad)).toBe("山田 太郎");

    // Transplanting ciphertext to another user/field AAD must fail
    await expect(
      decryptField(ct1, key, "user-2:identity:real_name"),
    ).rejects.toThrow();

    // Decrypting with a different master key must fail
    const otherKey = await importAesGcmKey(generateMasterKeyBase64());
    await expect(decryptField(ct1, otherKey, aad)).rejects.toThrow();
  });

  it("accepts Base64URL (unpadded -/_) master keys identically to standard Base64", async () => {
    const standardKey = generateMasterKeyBase64();
    const base64UrlKey = standardKey
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");

    const kStd = await importAesGcmKey(standardKey);
    const kUrl = await importAesGcmKey(base64UrlKey);

    const encrypted = await encryptField("090-1234-5678", kUrl, "user-1:contact:phone");
    expect(await decryptField(encrypted, kStd, "user-1:contact:phone")).toBe(
      "090-1234-5678",
    );
  });

  it("rejects master keys that are not 256-bit", async () => {
    await expect(importAesGcmKey(btoa("short-key"))).rejects.toThrow(
      /expected 32 bytes/,
    );
  });

  it("compares strings in constant time via SHA-256", async () => {
    expect(await timingSafeEqualStrings("secret-abc", "secret-abc")).toBe(true);
    expect(await timingSafeEqualStrings("secret-abc", "secret-abd")).toBe(false);
    expect(await timingSafeEqualStrings("short", "much-longer-secret")).toBe(
      false,
    );
  });
});

describe("Layer 2: Server-side Pre-send DLP scanner", () => {
  it("allows clean technical club prompts", () => {
    const res = scanTextForPii(
      "文化祭ゲームのSvelte 5とCanvas描画ループのパフォーマンス改善案を教えて",
      { registeredRealNames: ["山田太郎", "佐藤花子"] },
    );
    expect(res.blocked).toBe(false);
    expect(res.findings).toHaveLength(0);
    expect(res.userMessage).toBeNull();
  });

  it("blocks Japanese phone numbers, emails, postal codes, and student IDs", () => {
    const phoneRes = scanTextForPii("連絡先は 090-1234-5678 です");
    expect(phoneRes.blocked).toBe(true);
    expect(phoneRes.findings.some((f) => f.code === "jp_phone")).toBe(true);

    const emailRes = scanTextForPii("student.taro@example.ed.jp に送って");
    expect(emailRes.blocked).toBe(true);
    expect(emailRes.findings.some((f) => f.code === "email")).toBe(true);

    const postalRes = scanTextForPii("〒150-0001 東京都渋谷区神宮前1-2-3");
    expect(postalRes.blocked).toBe(true);
    expect(
      postalRes.findings.some((f) => f.code === "jp_postal_or_address"),
    ).toBe(true);

    const sidRes = scanTextForPii("学籍番号: 26A1042 の提出状況");
    expect(sidRes.blocked).toBe(true);
    expect(sidRes.findings.some((f) => f.code === "student_id")).toBe(true);
  });

  it("blocks registered real names (even spaced/full-width) WITHOUT leaking the matched name or oracle details", () => {
    const realName = "佐藤花子";
    const res = scanTextForPii("今日の発表担当は 佐 藤　花 子 さんです", {
      registeredRealNames: ["山田太郎", realName],
    });

    expect(res.blocked).toBe(true);
    expect(res.findings.some((f) => f.code === "member_real_name")).toBe(true);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("佐藤");
    expect(serialized).not.toContain("花子");
    expect(serialized).not.toContain("山田");
    expect(serialized).not.toContain("氏名");
    expect(serialized).not.toContain("実名");

    const clientSafe = toClientSafeDlpResult(res);
    expect(clientSafe.blocked).toBe(true);
    expect(clientSafe.findings).toEqual([
      {
        code: "pii_policy_violation",
        genericWarning:
          "個人情報保護ポリシーに抵触する可能性がある表現が検出されました。",
      },
    ]);
    const clientSerialized = JSON.stringify(clientSafe);
    expect(clientSerialized).not.toContain("member_real_name");
    expect(clientSerialized).not.toContain("氏名");
    expect(clientSerialized).not.toContain("佐藤");
  });
});

describe("Layer 3: Provider data-policy guard & BYOK isolation", () => {
  const workersAi = {
    id: "workers-ai",
    label: "Workers AI",
    dataPolicy: "no_training" as const,
    enabled: true,
  };
  const externalMayTrain = {
    id: "gemini-free",
    label: "Gemini Free",
    dataPolicy: "may_train" as const,
    enabled: true,
  };

  it("blocks may_train providers on internal_club context or private GitHub data", () => {
    const internalDecision = evaluateProviderDataPolicy({
      provider: externalMayTrain,
      contextSensitivity: "internal_club",
    });
    expect(internalDecision.allowed).toBe(false);
    expect(internalDecision.reasonCode).toBe("PROVIDER_POLICY_VIOLATION");

    const privateRepoDecision = evaluateProviderDataPolicy({
      provider: externalMayTrain,
      contextSensitivity: "public",
      includesPrivateGithubData: true,
    });
    expect(privateRepoDecision.allowed).toBe(false);
    expect(privateRepoDecision.reasonCode).toBe("PROVIDER_POLICY_VIOLATION");

    const publicDecision = evaluateProviderDataPolicy({
      provider: externalMayTrain,
      contextSensitivity: "public",
      includesInternalKnowledge: false,
      includesPrivateGithubData: false,
    });
    expect(publicDecision.allowed).toBe(true);
  });

  it("allows no_training providers (Workers AI) for internal_club context", () => {
    const decision = evaluateProviderDataPolicy({
      provider: workersAi,
      contextSensitivity: "internal_club",
      includesInternalKnowledge: true,
      includesPrivateGithubData: true,
    });
    expect(decision.allowed).toBe(true);
  });

  it("selects policy-compliant fallback provider", () => {
    const chosen = selectPolicyCompliantProvider(
      bukatsuConfig.ai.providers,
      ["gemini-free", "workers-ai"],
      { contextSensitivity: "internal_club" },
    );
    expect(chosen?.id).toBe("workers-ai");
  });

  it("enforces strict BYOK sender ownership", () => {
    expect(() => assertByokOwnership("user-1", "user-1")).not.toThrow();
    expect(() => assertByokOwnership("user-1", "user-2")).toThrow(
      /BYOK isolation violation/,
    );
  });
});

describe("Layer 1 & 4: Structural tool allowlist & approval gating", () => {
  it("never exposes PII tables or GitHub write tools", () => {
    for (const tool of GATEKEEPER_TOOL_CATALOG) {
      expect(tool.allowedTables).not.toContain("member_pii_fields");
      expect(tool.allowedTables).not.toContain("pii_categories");
      expect(tool.allowedTables).not.toContain("pii_category_grants");
    }

    expect(isAllowedAiTool("read_member_pii")).toBe(false);
    expect(isAllowedAiTool("create_github_issue")).toBe(false);
    expect(validateToolCall("read_member_pii", {}).ok).toBe(false);
  });

  it("requires explicit human approval for write tools only", () => {
    expect(requiresGatekeeperApproval("search_knowledge")).toBe(false);
    expect(requiresGatekeeperApproval("get_github_progress")).toBe(false);
    expect(requiresGatekeeperApproval("read_output")).toBe(false);
    expect(requiresGatekeeperApproval("propose_output")).toBe(true);
    expect(requiresGatekeeperApproval("propose_knowledge_draft")).toBe(true);

    const validated = validateToolCall("propose_output", {
      title: "文化祭デモ手順書",
      contentMd: "# 手順\n1. ビルド確認",
    });
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.requiresApproval).toBe(true);
    }
  });
});

describe("Auth: PBKDF2-SHA256 password hashing", () => {
  it("hashes and verifies passwords with unique salts", async () => {
    const h1 = await hashPassword("correct-horse-battery-staple");
    const h2 = await hashPassword("correct-horse-battery-staple");

    expect(h1).not.toBe(h2);
    expect(await verifyPassword("correct-horse-battery-staple", h1)).toBe(true);
    expect(await verifyPassword("wrong-password", h1)).toBe(false);
  });
});

// すべて架空のダミーデータです。
describe("Layer 2: 日本の電話番号・郵便番号・学籍番号の表記ゆれ", () => {
  const codes = (text: string) => scanTextForPii(text).findings.map((f) => f.code);

  it.each([
    ["携帯 090", "090-0000-0000"],
    ["携帯 080", "080-0000-0000"],
    ["携帯 070", "070-0000-0000"],
    ["IP 電話 050", "050-0000-0000"],
    ["ハイフンなし", "09000000000"],
    ["空白区切り", "090 0000 0000"],
    ["全角数字と全角ハイフン", "０９０－００００－００００"],
    ["固定電話 2 桁市外局番", "03-0000-0000"],
    ["固定電話 3 桁市外局番", "045-000-0000"],
    ["フリーダイヤル", "0120-000-000"],
  ])("電話番号を検知する: %s", (_label, number) => {
    expect(codes(`連絡先は ${number} です`)).toContain("jp_phone");
  });

  it.each(["〒000-0000", "〒 000-0000", "000-0000", "〒０００－００００"])(
    "郵便番号を検知する: %s",
    (postal) => {
      expect(codes(`住所欄: ${postal}`)).toContain("jp_postal_or_address");
    },
  );

  it.each(["学籍番号: TEST-0001", "生徒番号：000123", "26S0123", "S26-0420", "２６Ｓ０１２３"])(
    "学籍番号を検知する: %s",
    (id) => {
      expect(codes(`${id} の提出物`)).toContain("student_id");
    },
  );

  it.each([
    "Svelte 5.19.2 に更新する",
    "v1.2.3-beta.4 をリリース",
    "締切は 2026-04-01 です",
    "2026/04/01 10:30 開始",
    "予算は 120000 円",
    "ポート 8080 と 5173 を使う",
    "部室は 3-201 です",
  ])("バージョン番号や日付は検知しない: %s", (text) => {
    expect(codes(text)).toEqual([]);
  });
});
