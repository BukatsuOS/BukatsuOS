import { z } from "zod";

/**
 * Layer 1 (Structural Isolation) & Layer 4 (Write Tool Approval Queue).
 *
 * The AI runtime can ONLY invoke tools in `GATEKEEPER_ALLOWED_TOOLS`.
 * - ZERO tools can query `member_pii_fields`, `pii_categories`, or `pii_category_grants`.
 * - ZERO tools can mutate GitHub repositories, issues, or PRs.
 * - Write tools (`propose_output`, `propose_knowledge_draft`) NEVER write directly;
 *   they enqueue a `gatekeeper_approvals` record that requires explicit human approval.
 */

export const READ_ONLY_AI_TOOLS = [
  "search_knowledge",
  "get_github_progress",
  "read_output",
] as const;

export const APPROVAL_REQUIRED_AI_TOOLS = [
  "propose_output",
  "propose_knowledge_draft",
] as const;

export const GATEKEEPER_ALLOWED_TOOLS = [
  ...READ_ONLY_AI_TOOLS,
  ...APPROVAL_REQUIRED_AI_TOOLS,
] as const;

export type ReadOnlyAiToolName = (typeof READ_ONLY_AI_TOOLS)[number];
export type ApprovalRequiredAiToolName =
  (typeof APPROVAL_REQUIRED_AI_TOOLS)[number];
export type GatekeeperToolName = (typeof GATEKEEPER_ALLOWED_TOOLS)[number];

export const toolSchemas = {
  search_knowledge: z.object({
    query: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(10).default(5),
  }),
  get_github_progress: z.object({
    eventSlug: z.string().min(1).max(100).optional(),
    repoFullName: z.string().min(1).max(120).optional(),
  }),
  read_output: z.object({
    outputId: z.string().min(1).max(64),
  }),
  propose_output: z.object({
    title: z.string().min(1).max(160),
    contentMd: z.string().min(1).max(50_000),
    outputType: z
      .enum(["document", "summary", "report", "checklist"])
      .default("document"),
    visibility: z.enum(["private", "workspace", "club"]).default("workspace"),
  }),
  propose_knowledge_draft: z.object({
    slug: z
      .string()
      .min(2)
      .max(80)
      .regex(/^[a-z0-9-]+$/),
    title: z.string().min(1).max(160),
    bodyMd: z.string().min(1).max(50_000),
    tags: z.array(z.string().min(1).max(32)).max(10).default([]),
    sensitivity: z.enum(["public", "internal_club"]).default("internal_club"),
  }),
} as const;

export interface GatekeeperToolDescriptor {
  name: GatekeeperToolName;
  mode: "read_only" | "approval_required";
  description: string;
  /** Explicit audit trail proving zero PII tables are touched */
  allowedTables: readonly string[];
}

export const GATEKEEPER_TOOL_CATALOG: readonly GatekeeperToolDescriptor[] =
  Object.freeze([
    {
      name: "search_knowledge",
      mode: "read_only",
      description:
        "Search published club knowledge Markdown articles via D1 FTS5.",
      allowedTables: ["knowledge_docs", "knowledge_docs_fts"],
    },
    {
      name: "get_github_progress",
      mode: "read_only",
      description:
        "Read synced GitHub repository/issue/PR progress and club event milestones.",
      allowedTables: [
        "github_repos",
        "github_items",
        "github_commits",
        "club_events",
        "event_repo_links",
      ],
    },
    {
      name: "read_output",
      mode: "read_only",
      description:
        "Read an existing BukatsuOS Output document visible to the requesting member.",
      allowedTables: ["outputs"],
    },
    {
      name: "propose_output",
      mode: "approval_required",
      description:
        "Queue a proposed Output document for human review and approval in Gatekeeper.",
      allowedTables: ["gatekeeper_approvals"],
    },
    {
      name: "propose_knowledge_draft",
      mode: "approval_required",
      description:
        "Queue a draft club knowledge article for human review before saving to knowledge_docs.",
      allowedTables: ["gatekeeper_approvals"],
    },
  ]);

export interface ToolExecutionTrustContext {
  /**
   * True when the current AI session/request has ingested data tagged
   * `trust: "untrusted_external"` (e.g., from external search or MCP adapters).
   */
  hasUntrustedExternalData?: boolean;
  /** Optional provenance records attached to the current session/request */
  externalProvenance?: readonly { trust: "untrusted_external" }[];
}

export interface ToolApprovalEvaluation {
  requiresApproval: boolean;
  canAutoExecute: boolean;
  reason:
    | "write_tool_default"
    | "untrusted_external_data_present"
    | "tool_declared_approval_required"
    | "read_only_allowed";
}

const ALLOWED_SET = new Set<string>(GATEKEEPER_ALLOWED_TOOLS);
const APPROVAL_SET = new Set<string>(APPROVAL_REQUIRED_AI_TOOLS);

export function isAllowedAiTool(name: string): name is GatekeeperToolName {
  return ALLOWED_SET.has(name);
}

export function requiresGatekeeperApproval(
  name: GatekeeperToolName,
): name is ApprovalRequiredAiToolName {
  return APPROVAL_SET.has(name);
}

export function hasUntrustedExternalContext(
  trustContext?: ToolExecutionTrustContext,
): boolean {
  if (!trustContext) return false;
  if (trustContext.hasUntrustedExternalData === true) return true;
  if (
    trustContext.externalProvenance &&
    trustContext.externalProvenance.some(
      (p) => p.trust === "untrusted_external",
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Evaluates whether a tool call (core Gatekeeper tool or external MCP tool)
 * MUST require Gatekeeper human approval and cannot auto-execute.
 *
 * Security invariant (indirect prompt-injection defense):
 * - Whenever the session/request has ingested `untrusted_external` data,
 *   ANY write or side-effect tool MUST require Gatekeeper approval and
 *   cannot auto-execute — even if an external tool declared `requiresApproval: false`.
 */
export function evaluateToolApprovalRequirement(params: {
  toolName: string;
  /** Whether the tool writes state or triggers external side effects (defaults to true for non-read-only tools) */
  hasSideEffects?: boolean;
  /** Whether the tool definition itself declares approval is required */
  declaredRequiresApproval?: boolean;
  /** Trust context for the current session/request */
  trustContext?: ToolExecutionTrustContext;
}): ToolApprovalEvaluation {
  const isCoreWriteTool = APPROVAL_SET.has(params.toolName);
  const isCoreReadOnlyTool = isAllowedAiTool(params.toolName) && !isCoreWriteTool;
  const hasSideEffects = params.hasSideEffects ?? !isCoreReadOnlyTool;
  const untrusted = hasUntrustedExternalContext(params.trustContext);

  if (untrusted && hasSideEffects) {
    return {
      requiresApproval: true,
      canAutoExecute: false,
      reason: "untrusted_external_data_present",
    };
  }

  if (isCoreWriteTool) {
    return {
      requiresApproval: true,
      canAutoExecute: false,
      reason: "write_tool_default",
    };
  }

  if (params.declaredRequiresApproval) {
    return {
      requiresApproval: true,
      canAutoExecute: false,
      reason: "tool_declared_approval_required",
    };
  }

  return {
    requiresApproval: false,
    canAutoExecute: true,
    reason: "read_only_allowed",
  };
}

/**
 * Convenience helper for external MCP tool invocations: returns `true` when
 * human Gatekeeper approval is mandatory (cannot auto-execute).
 */
export function requiresExternalToolApproval(
  tool: { name: string; requiresApproval: boolean; hasSideEffects?: boolean },
  trustContext?: ToolExecutionTrustContext,
): boolean {
  return evaluateToolApprovalRequirement({
    toolName: tool.name,
    hasSideEffects: tool.hasSideEffects ?? true,
    declaredRequiresApproval: tool.requiresApproval,
    trustContext,
  }).requiresApproval;
}

export function validateToolCall(
  name: string,
  rawArgs: unknown,
  trustContext?: ToolExecutionTrustContext,
) {
  if (!isAllowedAiTool(name)) {
    return {
      ok: false as const,
      error: `Tool "${name}" is blocked by Gatekeeper structural isolation allowlist.`,
    };
  }
  const schema = toolSchemas[name];
  const parsed = schema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false as const,
      error: `Invalid arguments for tool "${name}": ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  const approval = evaluateToolApprovalRequirement({
    toolName: name,
    trustContext,
  });
  return {
    ok: true as const,
    toolName: name,
    requiresApproval: approval.requiresApproval,
    canAutoExecute: approval.canAutoExecute,
    approvalReason: approval.reason,
    args: parsed.data,
  };
}
