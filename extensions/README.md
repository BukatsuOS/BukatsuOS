# BukatsuOS Extensions (`extensions/`)

BukatsuOS works out of the box on **Cloudflare Workers Free + D1 + KV + Workers AI** with zero credit card and zero paid add-ons.

When a school club wants optional integrations (R2 object storage, Supabase pgvector semantic search, Google/GitHub/Discord OAuth, Discord notifications, or external MCP servers), implement one of the typed adapter interfaces in [`src/extensions/types.ts`](../src/extensions/types.ts) and register it here.

## Hybrid Extension Model

1. **Bundled extensions**: Toggled via `bukatsu.config.ts` (`extensions.bundled`) and D1 `extension_settings` (Admin UI).
2. **Custom extensions**: Added as TypeScript modules in `extensions/`, registered in your club's fork, and deployed with `wrangler deploy`.

## Security Rules & Enforced Isolation for Extensions

- **Enforced `ScopedExtensionEnv` isolation** (`src/extensions/scoped-env.ts`): Extensions never receive the raw Worker `AppEnv`. Declare only the exact secret/binding names you need in `requiredSecrets` and `requiredBindings`; `ExtensionRegistry.register()` rejects forbidden core keys (`DB`, `KV`, `AI`, `ASSETS`, `PII_MASTER_KEY`, `SESSION_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `APP_ENV`, prototype keys, and `*PII*` / `*SESSION*` / `*MASTER_KEY*` patterns) and passes a frozen null-prototype `ScopedExtensionEnv`.
- **Inbound validation, DLP & untrusted provenance** (`src/extensions/inbound.ts`): All external search hits and MCP tool results pass through schema/size/depth/count limits, `maxSensitivity` filtering, inbound DLP (regex + `NameGuard` real-name redaction/blocking), `trust: "untrusted_external"` provenance tagging, and `<untrusted_external_data>` delimiter framing with breakout escaping. Sessions that ingest `untrusted_external` data always require Gatekeeper approval for write/side-effect tools (`src/gatekeeper/tools.ts`).
- **Never** hardcode API keys or webhook URLs — read them from Wrangler Secrets via `ScopedExtensionEnv`.
- Keep dependencies tiny to stay well under the Cloudflare Workers Free **3 MB compressed bundle** and **10 ms CPU/request** limits.
- **Mid-term roadmap (community extensions)**: Before accepting untrusted third-party/community-distributed extensions, BukatsuOS will isolate each extension in its own Cloudflare Worker connected over Service Binding RPC with SQLite-backed Durable Objects (available on Workers Free) so no core bindings share an isolate.

## Included Starter Stubs

- [`storage-r2.ts`](./storage-r2.ts) — Cloudflare R2 `StorageAdapter` stub (requires R2 bucket binding).
- [`search-supabase.ts`](./search-supabase.ts) — Supabase `pgvector` `SearchAdapter` stub (optional external free tier).
- [`auth-oauth.ts`](./auth-oauth.ts) — GitHub / Google / Discord `AuthProviderAdapter` factory stub.
- [`notify-discord.ts`](./notify-discord.ts) — Discord Incoming Webhook `NotificationAdapter` stub.
