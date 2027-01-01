import type {
  AuthProviderAdapter,
  OAuthUserIdentity,
  ScopedExtensionEnv,
} from "../src/extensions/types.js";

export interface OAuthStubOptions {
  id: string;
  provider: "github" | "google" | "discord";
  name: string;
  authorizeEndpoint: string;
  scope: string;
  clientIdSecret: string;
  clientSecretName: string;
}

/**
 * Factory for optional OAuth AuthProviderAdapter stubs.
 * BukatsuOS defaults to invite-link + local ID/password + Passkey authentication.
 */
export function createOAuthExtensionStub(
  opts: OAuthStubOptions,
): AuthProviderAdapter {
  return {
    id: opts.id,
    name: opts.name,
    kind: "auth",
    version: "0.1.0",
    description: `Optional ${opts.name} login adapter linked to invited BukatsuOS accounts.`,
    bundled: true,
    requiredSecrets: [opts.clientIdSecret, opts.clientSecretName],

    async getAuthorizationUrl({
      state,
      redirectUri,
      env,
    }: {
      state: string;
      redirectUri: string;
      env: ScopedExtensionEnv;
    }) {
      const clientId = env[opts.clientIdSecret];
      if (typeof clientId !== "string" || !clientId) {
        throw new Error(`Missing OAuth client ID secret: ${opts.clientIdSecret}`);
      }
      const url = new URL(opts.authorizeEndpoint);
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", opts.scope);
      url.searchParams.set("state", state);
      return url.toString();
    },

    async exchangeCode(): Promise<OAuthUserIdentity> {
      throw new Error(
        `OAuth token exchange for "${opts.provider}" is a Phase 1 stub. Implement token & profile exchange before enabling in production.`,
      );
    },
  };
}

export const githubOAuthExtension = createOAuthExtensionStub({
  id: "auth-github-oauth",
  provider: "github",
  name: "GitHub OAuth",
  authorizeEndpoint: "https://github.com/login/oauth/authorize",
  scope: "read:user",
  clientIdSecret: "GITHUB_OAUTH_CLIENT_ID",
  clientSecretName: "GITHUB_OAUTH_CLIENT_SECRET",
});
