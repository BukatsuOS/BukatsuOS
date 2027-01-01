import type {
  ScopedExtensionEnv,
  StorageAdapter,
  StorageObject,
} from "../src/extensions/types.js";

/**
 * Optional Cloudflare R2 storage adapter stub.
 * Not enabled by default (R2 requires adding a payment method on Cloudflare).
 * To enable: bind `MEDIA_BUCKET` in `wrangler.jsonc` and register in `ExtensionRegistry`.
 */
export const r2StorageExtension: StorageAdapter = {
  id: "storage-r2",
  name: "Cloudflare R2 Object Storage",
  kind: "storage",
  version: "0.1.0",
  description: "Stores club attachments and output assets in Cloudflare R2.",
  bundled: true,
  requiredBindings: ["MEDIA_BUCKET"],
  externalRequirements: ["Cloudflare R2 bucket binding (MEDIA_BUCKET)"],

  async put(object: StorageObject, env: ScopedExtensionEnv) {
    const bucket = env.MEDIA_BUCKET as
      | {
          put: (
            key: string,
            value: ReadableStream<Uint8Array> | ArrayBuffer,
            options?: { httpMetadata?: { contentType?: string } },
          ) => Promise<unknown>;
        }
      | undefined;
    if (!bucket) {
      throw new Error(
        "R2 extension enabled but MEDIA_BUCKET binding is not configured in wrangler.jsonc.",
      );
    }
    await bucket.put(object.key, object.body, {
      httpMetadata: { contentType: object.contentType },
    });
    return { key: object.key };
  },

  async get(key: string, env: ScopedExtensionEnv) {
    const bucket = env.MEDIA_BUCKET as
      | {
          get: (key: string) => Promise<{
            body: ReadableStream<Uint8Array>;
            size: number;
            httpMetadata?: { contentType?: string };
          } | null>;
        }
      | undefined;
    if (!bucket) return null;
    const obj = await bucket.get(key);
    if (!obj) return null;
    return {
      key,
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      body: obj.body,
      sizeBytes: obj.size,
    };
  },

  async delete(key: string, env: ScopedExtensionEnv) {
    const bucket = env.MEDIA_BUCKET as
      | { delete: (key: string) => Promise<void> }
      | undefined;
    if (!bucket) return;
    await bucket.delete(key);
  },
};
