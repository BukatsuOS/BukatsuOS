/**
 * Vitest Node-environment shim for `cloudflare:workers`.
 * TypeScript continues to resolve types from `worker-configuration.d.ts`,
 * while Vitest aliases `"cloudflare:workers"` to this module at runtime.
 */
export class DurableObject<
  Env = Cloudflare.Env,
  Props = Record<string, never>,
> {
  declare [Rpc.__DURABLE_OBJECT_BRAND]: never;
  protected ctx: DurableObjectState<Props>;
  protected env: Env;

  constructor(ctx: DurableObjectState<Props>, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
