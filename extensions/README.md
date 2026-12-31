# BukatsuOS Extensions (`extensions/`)

BukatsuOS works out of the box on **Cloudflare Workers Free + D1 + KV + Workers AI** with zero credit card and zero paid add-ons.

When a school club wants optional integrations (R2 object storage, Supabase pgvector semantic search, Google/GitHub/Discord OAuth, Discord notifications, or external MCP servers), implement one of the typed adapter interfaces in [`src/extensions/types.ts`](../src/extensions/types.ts) and register it here.

## Hybrid Extension Model

1. **Bundled extensions**: Toggled via `bukatsu.config.ts` (`extensions.bundled`) and D1 `extension_settings` (Admin UI).
2. **Custom extensions**: Added as TypeScript modules in `extensions/`, registered in your club's fork, and deployed with `wrangler deploy`.

## Security Rules for Extensions

- **Never** query `member_pii_fields` or bypass `src/gatekeeper/` DLP/policy checks.
- **Never** hardcode API keys or webhook URLs — read them from Wrangler Secrets via `env`.
- Keep dependencies tiny to stay well under the Cloudflare Workers Free **3 MB compressed bundle** and **10 ms CPU/request** limits.

## Included Starter Stubs

- [`storage-r2.ts`](./storage-r2.ts) — Cloudflare R2 `StorageAdapter` stub (requires R2 bucket binding).
- [`search-supabase.ts`](./search-supabase.ts) — Supabase `pgvector` `SearchAdapter` stub (optional external free tier).
- [`auth-oauth.ts`](./auth-oauth.ts) — GitHub / Google / Discord `AuthProviderAdapter` factory stub.
- [`notify-discord.ts`](./notify-discord.ts) — Discord Incoming Webhook `NotificationAdapter` stub.
