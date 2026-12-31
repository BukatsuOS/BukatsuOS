import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const nowIso = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

// ---------------------------------------------------------------------------
// 1. Auth & Public Club Profiles (ZERO sensitive PII in this table)
// ---------------------------------------------------------------------------
export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    loginId: text("login_id").notNull(),
    passwordHash: text("password_hash"),
    handle: text("handle").notNull(),
    role: text("role", { enum: ["advisor", "officer", "member", "alumni"] })
      .notNull()
      .default("member"),
    grade: integer("grade"),
    graduationYear: integer("graduation_year"),
    team: text("team"),
    githubUsername: text("github_username"),
    avatarUrl: text("avatar_url"),
    status: text("status", { enum: ["active", "alumni", "suspended"] })
      .notNull()
      .default("active"),
    createdAt: text("created_at").notNull().default(nowIso),
    updatedAt: text("updated_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("users_login_id_uidx").on(table.loginId),
    index("users_role_status_idx").on(table.role, table.status),
  ],
);

export const userPasskeys = sqliteTable(
  "user_passkeys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull().default(0),
    transports: text("transports"),
    deviceLabel: text("device_label"),
    createdAt: text("created_at").notNull().default(nowIso),
    lastUsedAt: text("last_used_at"),
  },
  (table) => [index("user_passkeys_user_idx").on(table.userId)],
);

export const oauthAccounts = sqliteTable(
  "oauth_accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    createdAt: text("created_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("oauth_accounts_provider_account_uidx").on(
      table.provider,
      table.providerAccountId,
    ),
    index("oauth_accounts_user_idx").on(table.userId),
  ],
);

export const inviteLinks = sqliteTable(
  "invite_links",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull(),
    role: text("role", { enum: ["advisor", "officer", "member", "alumni"] })
      .notNull()
      .default("member"),
    maxUses: integer("max_uses").notNull().default(1),
    usedCount: integer("used_count").notNull().default(0),
    expiresAt: text("expires_at").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    revokedAt: text("revoked_at"),
    createdAt: text("created_at").notNull().default(nowIso),
  },
  (table) => [uniqueIndex("invite_links_token_hash_uidx").on(table.tokenHash)],
);

// ---------------------------------------------------------------------------
// 2. Categorized PII Store (Structurally isolated from all AI tools)
// ---------------------------------------------------------------------------
export const piiCategories = sqliteTable("pii_categories", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  description: text("description"),
  sensitivity: text("sensitivity", {
    enum: ["public", "restricted", "confidential"],
  }).notNull(),
  encryptAtRest: integer("encrypt_at_rest", { mode: "boolean" })
    .notNull()
    .default(true),
  allowedRoles: text("allowed_roles").notNull(), // JSON array of ClubRole
  includeInDlpNameGuard: integer("include_in_dlp_name_guard", {
    mode: "boolean",
  })
    .notNull()
    .default(false),
  createdAt: text("created_at").notNull().default(nowIso),
  updatedAt: text("updated_at").notNull().default(nowIso),
});

export const memberPiiFields = sqliteTable(
  "member_pii_fields",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    categoryId: text("category_id")
      .notNull()
      .references(() => piiCategories.id),
    fieldKey: text("field_key").notNull(),
    fieldLabel: text("field_label").notNull(),
    /** AES-256-GCM encrypted payload: `v1:<iv_b64>:<ct_b64>` */
    ciphertext: text("ciphertext").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    updatedBy: text("updated_by")
      .notNull()
      .references(() => users.id),
    createdAt: text("created_at").notNull().default(nowIso),
    updatedAt: text("updated_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("member_pii_fields_user_cat_key_uidx").on(
      table.userId,
      table.categoryId,
      table.fieldKey,
    ),
    index("member_pii_fields_category_idx").on(table.categoryId),
  ],
);

export const piiCategoryGrants = sqliteTable(
  "pii_category_grants",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    categoryId: text("category_id")
      .notNull()
      .references(() => piiCategories.id, { onDelete: "cascade" }),
    canRead: integer("can_read", { mode: "boolean" }).notNull().default(true),
    canWrite: integer("can_write", { mode: "boolean" })
      .notNull()
      .default(false),
    grantedBy: text("granted_by")
      .notNull()
      .references(() => users.id),
    expiresAt: text("expires_at"),
    createdAt: text("created_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("pii_category_grants_user_cat_uidx").on(
      table.userId,
      table.categoryId,
    ),
  ],
);

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: text("id").primaryKey(),
    actorId: text("actor_id").references(() => users.id, {
      onDelete: "set null",
    }),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    categoryId: text("category_id"),
    /** Must NEVER store raw PII or matched member real names */
    metadataJson: text("metadata_json"),
    ipHash: text("ip_hash"),
    createdAt: text("created_at").notNull().default(nowIso),
  },
  (table) => [
    index("audit_logs_actor_created_idx").on(table.actorId, table.createdAt),
    index("audit_logs_action_created_idx").on(table.action, table.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// 3. GitHub Read-Only Sync & Club Milestone/Event Progress
// ---------------------------------------------------------------------------
export const githubRepos = sqliteTable(
  "github_repos",
  {
    id: text("id").primaryKey(),
    githubRepoId: integer("github_repo_id").notNull(),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    fullName: text("full_name").notNull(),
    description: text("description"),
    isPrivate: integer("is_private", { mode: "boolean" })
      .notNull()
      .default(false),
    defaultBranch: text("default_branch").notNull().default("main"),
    htmlUrl: text("html_url").notNull(),
    openIssuesCount: integer("open_issues_count").notNull().default(0),
    openPrsCount: integer("open_prs_count").notNull().default(0),
    lastPushedAt: text("last_pushed_at"),
    syncedAt: text("synced_at").notNull().default(nowIso),
    createdAt: text("created_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("github_repos_github_id_uidx").on(table.githubRepoId),
    uniqueIndex("github_repos_full_name_uidx").on(table.fullName),
  ],
);

export const githubItems = sqliteTable(
  "github_items",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => githubRepos.id, { onDelete: "cascade" }),
    githubItemId: integer("github_item_id").notNull(),
    itemType: text("item_type", { enum: ["issue", "pull_request"] }).notNull(),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    state: text("state", { enum: ["open", "closed", "merged"] }).notNull(),
    authorLogin: text("author_login"),
    assigneeLoginsJson: text("assignee_logins_json").notNull().default("[]"),
    labelsJson: text("labels_json").notNull().default("[]"),
    htmlUrl: text("html_url").notNull(),
    githubUpdatedAt: text("github_updated_at").notNull(),
    closedAt: text("closed_at"),
    syncedAt: text("synced_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("github_items_repo_type_num_uidx").on(
      table.repoId,
      table.itemType,
      table.number,
    ),
    index("github_items_repo_state_idx").on(table.repoId, table.state),
  ],
);

export const githubCommits = sqliteTable(
  "github_commits",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => githubRepos.id, { onDelete: "cascade" }),
    sha: text("sha").notNull(),
    messageHeadline: text("message_headline").notNull(),
    authorLogin: text("author_login"),
    committedAt: text("committed_at").notNull(),
    htmlUrl: text("html_url").notNull(),
  },
  (table) => [
    uniqueIndex("github_commits_repo_sha_uidx").on(table.repoId, table.sha),
    index("github_commits_repo_time_idx").on(table.repoId, table.committedAt),
  ],
);

export const clubEvents = sqliteTable(
  "club_events",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    dueDate: text("due_date"),
    status: text("status", {
      enum: ["planning", "active", "completed", "archived"],
    })
      .notNull()
      .default("active"),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: text("created_at").notNull().default(nowIso),
    updatedAt: text("updated_at").notNull().default(nowIso),
  },
  (table) => [uniqueIndex("club_events_slug_uidx").on(table.slug)],
);

export const eventRepoLinks = sqliteTable(
  "event_repo_links",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => clubEvents.id, { onDelete: "cascade" }),
    repoId: text("repo_id")
      .notNull()
      .references(() => githubRepos.id, { onDelete: "cascade" }),
    labelFilter: text("label_filter"),
    weight: integer("weight").notNull().default(1),
    createdAt: text("created_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("event_repo_links_event_repo_uidx").on(
      table.eventId,
      table.repoId,
    ),
  ],
);

// ---------------------------------------------------------------------------
// 4. AI Workspaces, Outputs, Club Knowledge (FTS5), Gatekeeper & BYOK
// ---------------------------------------------------------------------------
export const workspaces = sqliteTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    scope: text("scope", { enum: ["personal", "shared"] })
      .notNull()
      .default("personal"),
    contextSensitivity: text("context_sensitivity", {
      enum: ["public", "internal_club"],
    })
      .notNull()
      .default("internal_club"),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id),
    projectRepoId: text("project_repo_id").references(() => githubRepos.id, {
      onDelete: "set null",
    }),
    archivedAt: text("archived_at"),
    createdAt: text("created_at").notNull().default(nowIso),
    updatedAt: text("updated_at").notNull().default(nowIso),
  },
  (table) => [index("workspaces_owner_idx").on(table.ownerId)],
);

export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    memberRole: text("member_role", { enum: ["owner", "editor", "viewer"] })
      .notNull()
      .default("editor"),
    joinedAt: text("joined_at").notNull().default(nowIso),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.userId] })],
);

export const workspaceMessages = sqliteTable(
  "workspace_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    senderId: text("sender_id").references(() => users.id, {
      onDelete: "set null",
    }),
    role: text("role", {
      enum: ["user", "assistant", "tool", "system"],
    }).notNull(),
    content: text("content").notNull(),
    providerId: text("provider_id"),
    modelId: text("model_id"),
    usedByok: integer("used_byok", { mode: "boolean" })
      .notNull()
      .default(false),
    tokensUsed: integer("tokens_used"),
    createdAt: text("created_at").notNull().default(nowIso),
  },
  (table) => [
    index("workspace_messages_ws_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
  ],
);

export const outputs = sqliteTable(
  "outputs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").references(() => workspaces.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    contentMd: text("content_md").notNull(),
    outputType: text("output_type", {
      enum: ["document", "summary", "report", "checklist"],
    })
      .notNull()
      .default("document"),
    visibility: text("visibility", {
      enum: ["private", "workspace", "club", "public_link"],
    })
      .notNull()
      .default("club"),
    shareSlug: text("share_slug"),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: text("created_at").notNull().default(nowIso),
    updatedAt: text("updated_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("outputs_share_slug_uidx").on(table.shareSlug),
    index("outputs_visibility_created_idx").on(table.visibility, table.createdAt),
  ],
);

export const knowledgeDocs = sqliteTable(
  "knowledge_docs",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    bodyMd: text("body_md").notNull(),
    tagsJson: text("tags_json").notNull().default("[]"),
    sensitivity: text("sensitivity", { enum: ["public", "internal_club"] })
      .notNull()
      .default("internal_club"),
    status: text("status", { enum: ["draft", "published", "archived"] })
      .notNull()
      .default("published"),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id),
    updatedBy: text("updated_by")
      .notNull()
      .references(() => users.id),
    createdAt: text("created_at").notNull().default(nowIso),
    updatedAt: text("updated_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("knowledge_docs_slug_uidx").on(table.slug),
    index("knowledge_docs_status_sensitivity_idx").on(
      table.status,
      table.sensitivity,
    ),
  ],
);

export const gatekeeperApprovals = sqliteTable(
  "gatekeeper_approvals",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    messageId: text("message_id").references(() => workspaceMessages.id, {
      onDelete: "set null",
    }),
    requestedBy: text("requested_by")
      .notNull()
      .references(() => users.id),
    toolName: text("tool_name", {
      enum: ["propose_output", "propose_knowledge_draft"],
    }).notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status", {
      enum: ["pending", "approved", "rejected", "expired"],
    })
      .notNull()
      .default("pending"),
    reviewedBy: text("reviewed_by").references(() => users.id),
    reviewNote: text("review_note"),
    resultEntityId: text("result_entity_id"),
    createdAt: text("created_at").notNull().default(nowIso),
    reviewedAt: text("reviewed_at"),
  },
  (table) => [
    index("gatekeeper_approvals_ws_status_idx").on(
      table.workspaceId,
      table.status,
    ),
  ],
);

export const userAiKeys = sqliteTable(
  "user_ai_keys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    /** AES-256-GCM encrypted personal BYOK API key (`v1:<iv_b64>:<ct_b64>`) */
    encryptedApiKey: text("encrypted_api_key").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    label: text("label"),
    createdAt: text("created_at").notNull().default(nowIso),
    updatedAt: text("updated_at").notNull().default(nowIso),
  },
  (table) => [
    uniqueIndex("user_ai_keys_user_provider_uidx").on(
      table.userId,
      table.providerId,
    ),
  ],
);

// ---------------------------------------------------------------------------
// 5. Hybrid Extensions Runtime Settings
// ---------------------------------------------------------------------------
export const extensionSettings = sqliteTable("extension_settings", {
  extensionId: text("extension_id").primaryKey(),
  kind: text("kind", {
    enum: ["ai", "auth", "storage", "search", "notification", "mcp"],
  }).notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  /** Non-secret JSON settings only; secrets must use Wrangler Secrets */
  configJson: text("config_json").notNull().default("{}"),
  updatedBy: text("updated_by").references(() => users.id, {
    onDelete: "set null",
  }),
  updatedAt: text("updated_at").notNull().default(nowIso),
});

export type UserRow = typeof users.$inferSelect;
export type PiiCategoryRow = typeof piiCategories.$inferSelect;
export type MemberPiiFieldRow = typeof memberPiiFields.$inferSelect;
export type GatekeeperApprovalRow = typeof gatekeeperApprovals.$inferSelect;
export type KnowledgeDocRow = typeof knowledgeDocs.$inferSelect;
export type OutputRow = typeof outputs.$inferSelect;
