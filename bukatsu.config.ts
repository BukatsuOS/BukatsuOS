import { defineBukatsuConfig } from "./src/config/types.js";

/**
 * BukatsuOS club configuration.
 * Edit this file for your school computer club, then run `npm run setup`.
 * Never store secrets (API keys, master keys, webhook secrets) in this file.
 */
export default defineBukatsuConfig({
  club: {
    name: "Sample High School Computer Club",
    shortName: "PC部",
    locale: "ja",
    academicYearStartMonth: 4,
    defaultTheme: "dark",
  },
  auth: {
    inviteOnly: true,
    allowLocalPassword: true,
    allowPasskeys: true,
    sessionTtlSeconds: 60 * 60 * 24 * 7, // 7 days
    enabledOAuthProviders: [],
  },
  piiCategories: [
    {
      id: "public_profile",
      label: "公開プロフィール",
      description: "ハンドルネーム・学年・班・GitHub IDなど部内で共有する基本情報",
      sensitivity: "public",
      encryptAtRest: false,
      allowedRoles: ["advisor", "officer", "member", "alumni"],
      includeInDlpNameGuard: false,
    },
    {
      id: "identity",
      label: "本人確認・学籍",
      description: "本名・ふりがな・学籍番号・クラス番号（AI送信禁止・暗号化保存）",
      sensitivity: "confidential",
      encryptAtRest: true,
      allowedRoles: ["advisor"],
      includeInDlpNameGuard: true,
    },
    {
      id: "contact",
      label: "部員連絡先",
      description: "メールアドレス・電話番号・住所（暗号化保存・閲覧監査ログ必須）",
      sensitivity: "restricted",
      encryptAtRest: true,
      allowedRoles: ["advisor", "officer"],
      includeInDlpNameGuard: false,
    },
    {
      id: "emergency_contact",
      label: "緊急連絡先・保護者情報",
      description: "保護者氏名・緊急電話番号・合宿/遠征時の配慮事項（顧問専用）",
      sensitivity: "confidential",
      encryptAtRest: true,
      allowedRoles: ["advisor"],
      includeInDlpNameGuard: true,
    },
  ],
  ai: {
    defaultProviderId: "workers-ai",
    fallbackOrder: ["workers-ai"],
    allowPersonalByok: true,
    quotas: {
      dailyRequestsPerUser: 40,
      dailyRequestsClubTotal: 400,
    },
    providers: [
      {
        id: "workers-ai",
        label: "Cloudflare Workers AI (Free Default)",
        kind: "workers-ai",
        model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        dataPolicy: "no_training",
        enabled: true,
      },
      {
        id: "gemini-free",
        label: "Google Gemini (Optional External)",
        kind: "gemini",
        model: "gemini-2.5-flash",
        dataPolicy: "may_train",
        enabled: false,
        apiKeySecretName: "GEMINI_API_KEY",
      },
      {
        id: "groq-free",
        label: "Groq OpenAI-Compatible (Optional External)",
        kind: "groq",
        model: "llama-3.3-70b-versatile",
        dataPolicy: "may_train",
        enabled: false,
        baseUrl: "https://api.groq.com/openai/v1",
        apiKeySecretName: "GROQ_API_KEY",
      },
    ],
  },
  github: {
    org: "example-school-pc-club",
    syncRepos: [],
    defaultBranch: "main",
    readOnly: true,
    defaultEvents: [
      {
        slug: "school-festival-2026",
        title: "文化祭展示 2026",
        dueDate: "2026-10-31",
      },
    ],
  },
  extensions: {
    bundled: {
      "auth-github-oauth": false,
      "auth-google-oauth": false,
      "auth-discord-oauth": false,
      "notify-discord-webhook": false,
      "storage-r2": false,
      "search-supabase-pgvector": false,
    },
    custom: [],
  },
});
