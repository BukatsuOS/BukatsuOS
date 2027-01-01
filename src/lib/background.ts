/**
 * Redacts webhook URLs, bearer tokens, and common API key patterns from logs/errors.
 */
export function redactSensitiveText(input: string): string {
  return input
    .replace(
      /https:\/\/(?:ptb\.|canary\.)?(?:discord\.com|discordapp\.com)\/api\/webhooks\/[^\s"']+/gi,
      "[REDACTED_DISCORD_WEBHOOK]",
    )
    .replace(/Bearer\s+[A-Za-z0-9._\-+=]+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(?:gsk_|sk-|ghp_|github_pat_|AIza)[A-Za-z0-9._-]{8,}/g,
      "[REDACTED_KEY]",
    )
    .replace(
      /([?&](?:token|secret|key|api_key|access_token)=)[^&\s"']+/gi,
      "$1[REDACTED]",
    );
}

/**
 * Schedules background work via `c.executionCtx.waitUntil(...)` with structured
 * JSON error logging. Falls back to awaiting inline when `ExecutionContext` is
 * unavailable (e.g. 2-argument `app.fetch(req, env)` in tests).
 */
export async function scheduleBackground(
  c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  taskName: string,
  promise: Promise<unknown>,
): Promise<void> {
  const guarded = promise.catch((err) => {
    const raw = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        level: "error",
        message: "background_task_failed",
        taskName,
        error: redactSensitiveText(raw),
      }),
    );
  });

  try {
    c.executionCtx.waitUntil(guarded);
  } catch {
    await guarded;
  }
}
