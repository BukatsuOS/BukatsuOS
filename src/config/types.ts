export type ClubRole = "advisor" | "officer" | "member" | "alumni";

export type PiiSensitivity = "public" | "restricted" | "confidential";

export type AiDataPolicy = "no_training" | "may_train";

export type ContextSensitivity = "public" | "internal_club";

export interface PiiCategoryConfig {
  id: string;
  label: string;
  description: string;
  sensitivity: PiiSensitivity;
  /** Whether fields in this category must be encrypted with AES-256-GCM in D1 */
  encryptAtRest: boolean;
  /** Default roles allowed to view this category (officers may also receive per-category grants) */
  allowedRoles: ClubRole[];
  /** Whether decrypted values in this category feed the server-side real-name DLP guard */
  includeInDlpNameGuard: boolean;
}

export interface AiProviderConfig {
  id: string;
  label: string;
  kind: "workers-ai" | "openai-compat" | "gemini" | "groq";
  model: string;
  /** Determines whether this provider may receive `internal_club` context */
  dataPolicy: AiDataPolicy;
  enabled: boolean;
  baseUrl?: string;
  /** Wrangler secret name holding the shared club API key (never embed raw keys) */
  apiKeySecretName?: string;
}

export interface BukatsuConfig {
  club: {
    name: string;
    shortName: string;
    locale: "ja" | "en";
    /** Fiscal / academic year start month in Japan (typically 4 = April) */
    academicYearStartMonth: number;
    defaultTheme: "dark" | "light" | "system";
  };
  auth: {
    /** BukatsuOS disables open self-registration by default */
    inviteOnly: boolean;
    allowLocalPassword: boolean;
    allowPasskeys: boolean;
    sessionTtlSeconds: number;
    enabledOAuthProviders: string[];
  };
  piiCategories: PiiCategoryConfig[];
  ai: {
    defaultProviderId: string;
    fallbackOrder: string[];
    allowPersonalByok: boolean;
    quotas: {
      dailyRequestsPerUser: number;
      dailyRequestsClubTotal: number;
    };
    providers: AiProviderConfig[];
  };
  github: {
    org: string;
    syncRepos: string[];
    defaultBranch: string;
    /** GitHub integration in BukatsuOS is strictly read-only */
    readOnly: true;
    defaultEvents: Array<{
      slug: string;
      title: string;
      dueDate?: string;
    }>;
  };
  extensions: {
    /** Bundled optional adapters toggled at deploy/runtime */
    bundled: Record<string, boolean>;
    /** Paths/identifiers of custom extensions loaded from `extensions/` */
    custom: string[];
  };
}

export function defineBukatsuConfig(config: BukatsuConfig): BukatsuConfig {
  return config;
}
