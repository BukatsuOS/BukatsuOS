import type {
  ScopedExtensionEnv,
  SearchAdapter,
  SearchHit,
} from "../src/extensions/types.js";

/**
 * Optional Supabase pgvector semantic search adapter stub.
 * Default BukatsuOS uses D1 FTS5 (`knowledge_docs_fts`) with zero external services.
 */
export const supabaseSearchExtension: SearchAdapter = {
  id: "search-supabase-pgvector",
  name: "Supabase pgvector Knowledge Search",
  kind: "search",
  version: "0.1.0",
  description:
    "Optional semantic search over club knowledge_docs via Supabase pgvector RPC.",
  bundled: true,
  requiredSecrets: ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"],
  externalRequirements: ["Supabase Free Tier project with pgvector RPC"],

  async searchKnowledge({
    query,
    limit,
    maxSensitivity,
    env,
  }: {
    query: string;
    limit: number;
    maxSensitivity: "public" | "internal_club";
    env: ScopedExtensionEnv;
  }): Promise<SearchHit[]> {
    const baseUrl = env.SUPABASE_URL;
    const apiKey = env.SUPABASE_SERVICE_ROLE_KEY;
    if (typeof baseUrl !== "string" || typeof apiKey !== "string") {
      throw new Error(
        "Supabase search extension requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY secrets.",
      );
    }

    const response = await fetch(
      `${baseUrl.replace(/\/$/, "")}/rest/v1/rpc/search_club_knowledge`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: apiKey,
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query_text: query,
          match_count: limit,
          max_sensitivity: maxSensitivity,
        }),
      },
    );

    if (!response.ok) {
      throw new Error(`Supabase search RPC failed with HTTP ${response.status}.`);
    }
    return (await response.json()) as SearchHit[];
  },
};
