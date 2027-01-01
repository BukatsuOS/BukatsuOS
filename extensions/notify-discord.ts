import type {
  NotificationAdapter,
  NotificationPayload,
  ScopedExtensionEnv,
} from "../src/extensions/types.js";

/**
 * Optional Discord Incoming Webhook notification adapter.
 * Must NEVER receive or transmit personal info (PII).
 */
export const discordNotificationExtension: NotificationAdapter = {
  id: "notify-discord-webhook",
  name: "Discord Webhook Notifications",
  kind: "notification",
  version: "0.1.0",
  description:
    "Sends non-PII milestone progress and Gatekeeper approval notifications to a club Discord channel.",
  bundled: true,
  requiredSecrets: ["DISCORD_WEBHOOK_URL"],

  async send(payload: NotificationPayload, env: ScopedExtensionEnv) {
    const webhookUrl = env.DISCORD_WEBHOOK_URL;
    if (typeof webhookUrl !== "string" || !webhookUrl.startsWith("https://")) {
      throw new Error(
        "Discord notification extension requires a valid DISCORD_WEBHOOK_URL secret.",
      );
    }

    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [
          {
            title: payload.title,
            description: payload.body,
            url: payload.url,
            footer: { text: `BukatsuOS • ${payload.event}` },
          },
        ],
      }),
    });

    if (!response.ok) {
      throw new Error(`Discord webhook failed with HTTP ${response.status}.`);
    }
  },
};
