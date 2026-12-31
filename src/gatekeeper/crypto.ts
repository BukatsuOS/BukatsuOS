const AES_GCM_VERSION = "v1";
const AES_KEY_BYTES = 32; // 256-bit
const AES_GCM_IV_BYTES = 12; // 96-bit recommended NIST IV size

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const normalized = b64.trim().replace(/-/g, "+").replace(/_/g, "/");
  const mod = normalized.length % 4;
  if (mod === 1) {
    throw new Error("Invalid Base64/Base64URL input length.");
  }
  const padded = mod === 0 ? normalized : normalized + "=".repeat(4 - mod);
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Generates a cryptographically secure 256-bit AES-GCM master key (base64).
 */
export function generateMasterKeyBase64(): string {
  const raw = new Uint8Array(AES_KEY_BYTES);
  crypto.getRandomValues(raw);
  return bytesToBase64(raw);
}

/**
 * Imports a base64-encoded 256-bit master key for AES-256-GCM field encryption.
 */
export async function importAesGcmKey(
  masterKeyBase64: string,
): Promise<CryptoKey> {
  const raw = base64ToBytes(masterKeyBase64.trim());
  if (raw.byteLength !== AES_KEY_BYTES) {
    throw new Error(
      `Invalid AES-256-GCM master key length: expected ${AES_KEY_BYTES} bytes, got ${raw.byteLength}.`,
    );
  }
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * Encrypts a single PII field or BYOK secret with a fresh random 96-bit IV.
 * Optional AAD binds ciphertext to (userId, categoryId, fieldKey) to prevent swap attacks.
 * Format: `v1:<iv_b64>:<ciphertext_b64>`
 */
export async function encryptField(
  plaintext: string,
  key: CryptoKey,
  aad?: string,
): Promise<string> {
  const iv = new Uint8Array(new ArrayBuffer(AES_GCM_IV_BYTES));
  crypto.getRandomValues(iv);

  const encoder = new TextEncoder();
  const data = encoder.encode(plaintext);
  const algorithm: AesGcmParams = aad
    ? { name: "AES-GCM", iv, additionalData: encoder.encode(aad) }
    : { name: "AES-GCM", iv };

  const encrypted = await crypto.subtle.encrypt(algorithm, key, data);
  const ctBytes = new Uint8Array(encrypted);
  return `${AES_GCM_VERSION}:${bytesToBase64(iv)}:${bytesToBase64(ctBytes)}`;
}

/**
 * Decrypts a `v1:<iv_b64>:<ciphertext_b64>` payload.
 */
export async function decryptField(
  payload: string,
  key: CryptoKey,
  aad?: string,
): Promise<string> {
  const parts = payload.split(":");
  if (parts.length !== 3 || parts[0] !== AES_GCM_VERSION) {
    throw new Error("Unsupported or malformed encrypted field payload.");
  }

  const iv = base64ToBytes(parts[1]!);
  const ciphertext = base64ToBytes(parts[2]!);
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error("Invalid AES-GCM IV length.");
  }

  const encoder = new TextEncoder();
  const algorithm: AesGcmParams = aad
    ? { name: "AES-GCM", iv, additionalData: encoder.encode(aad) }
    : { name: "AES-GCM", iv };

  const decrypted = await crypto.subtle.decrypt(algorithm, key, ciphertext);
  return new TextDecoder().decode(decrypted);
}

/**
 * Constant-time string comparison via SHA-256 fixed-length hashing.
 * Avoids leaking secret length or prefix via timing differences.
 */
export async function timingSafeEqualStrings(
  provided: string,
  expected: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  const subtleWithTimingSafe = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean;
  };
  if (typeof subtleWithTimingSafe.timingSafeEqual === "function") {
    return subtleWithTimingSafe.timingSafeEqual(hashA, hashB);
  }

  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

/**
 * SHA-256 hex digest helper for token hashes and salted IP hashes.
 */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
