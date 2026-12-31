import type {
  AiProviderConfig,
  ContextSensitivity,
} from "../config/types.js";

/**
 * Layer 3 of the 4-Layer AI Gatekeeper: Provider Data-Policy Guard.
 *
 * Ensures that external providers whose terms allow model training (`may_train`)
 * NEVER receive `internal_club` knowledge, private GitHub data, or internal
 * workspace context.
 */

export interface PolicyEvaluationInput {
  provider: Pick<AiProviderConfig, "id" | "label" | "dataPolicy" | "enabled">;
  contextSensitivity: ContextSensitivity;
  includesInternalKnowledge?: boolean;
  includesPrivateGithubData?: boolean;
}

export interface PolicyDecision {
  allowed: boolean;
  reasonCode: "ALLOWED" | "PROVIDER_DISABLED" | "PROVIDER_POLICY_VIOLATION";
  message: string;
}

export function requiresNoTrainingProvider(input: {
  contextSensitivity: ContextSensitivity;
  includesInternalKnowledge?: boolean;
  includesPrivateGithubData?: boolean;
}): boolean {
  return (
    input.contextSensitivity === "internal_club" ||
    Boolean(input.includesInternalKnowledge) ||
    Boolean(input.includesPrivateGithubData)
  );
}

export function evaluateProviderDataPolicy(
  input: PolicyEvaluationInput,
): PolicyDecision {
  if (!input.provider.enabled) {
    return {
      allowed: false,
      reasonCode: "PROVIDER_DISABLED",
      message: `AIプロバイダー "${input.provider.id}" は現在無効化されています。`,
    };
  }

  const needsZeroTraining = requiresNoTrainingProvider(input);
  if (needsZeroTraining && input.provider.dataPolicy !== "no_training") {
    return {
      allowed: false,
      reasonCode: "PROVIDER_POLICY_VIOLATION",
      message: `プロバイダー "${input.provider.id}" (dataPolicy: ${input.provider.dataPolicy}) は学習利用の可能性があるため、部内限定コンテキスト・非公開リポジトリ情報を含むリクエストでは利用できません。Workers AI などの no_training プロバイダーを選択してください。`,
    };
  }

  return {
    allowed: true,
    reasonCode: "ALLOWED",
    message: "Provider data policy check passed.",
  };
}

/**
 * Selects the first policy-compliant enabled provider following fallback order.
 */
export function selectPolicyCompliantProvider(
  providers: readonly AiProviderConfig[],
  fallbackOrder: readonly string[],
  context: {
    contextSensitivity: ContextSensitivity;
    includesInternalKnowledge?: boolean;
    includesPrivateGithubData?: boolean;
  },
): AiProviderConfig | null {
  const byId = new Map(providers.map((p) => [p.id, p]));
  for (const id of fallbackOrder) {
    const provider = byId.get(id);
    if (!provider) continue;
    const decision = evaluateProviderDataPolicy({
      provider,
      ...context,
    });
    if (decision.allowed) {
      return provider;
    }
  }
  return null;
}

/**
 * Enforces strict personal BYOK isolation: a BYOK key belongs strictly to its
 * owner even inside a shared workspace.
 */
export function assertByokOwnership(
  requesterUserId: string,
  keyOwnerUserId: string,
): void {
  if (requesterUserId !== keyOwnerUserId) {
    throw new Error(
      "BYOK isolation violation: personal API keys cannot be used by other workspace members.",
    );
  }
}
