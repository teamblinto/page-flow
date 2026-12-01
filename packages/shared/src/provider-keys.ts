// Per-user AI provider keys (bring your own key). Web encrypts, the worker decrypts at the moment of use.
// Nothing here logs, and no error message holds a key, a secret or ciphertext.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';

/** Version of `PROVIDER_KEY_SECRET` that new rows are encrypted with; stored per row as `key_version`. */
export const PROVIDER_KEY_VERSION = 1;

/** Version -> 32-byte AES-256 key. Rotation adds the new secret under the next version and keeps the old one. */
export type ProviderKeyRing = Readonly<Record<number, Buffer>>;

/** The stored, encrypted form of one key (`user_provider_keys`). Binary fields are base64. */
export type EncryptedProviderKey = {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
};

export class ProviderKeyDecryptError extends Error {
  constructor() {
    super('a saved API key could not be decrypted');
    this.name = 'ProviderKeyDecryptError';
  }
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const IV_BYTES = 12; // GCM's standard nonce size
const TAG_BYTES = 16;

/** `PROVIDER_KEY_SECRET`: 32 random bytes, base64 (`openssl rand -base64 32`). The value never reaches an error. */
export const providerKeySecretSchema = z
  .string()
  .trim()
  .refine(
    (s) => BASE64_RE.test(s) && Buffer.from(s, 'base64').length === 32,
    'must be 32 bytes, base64-encoded (openssl rand -base64 32)',
  )
  .transform((s) => Buffer.from(s, 'base64'));

/** A provider API key as a user types it: printable ASCII without spaces. Issues never echo the value. */
export const providerApiKeySchema = z
  .string()
  .trim()
  .min(20, 'too short to be an API key')
  .max(512, 'too long to be an API key')
  .regex(/^[\x21-\x7e]+$/, 'an API key has no spaces or special characters');

/** The only shape an API response about a saved key may have. */
export type ProviderKeyInfo = { provider: string; last4: string; updatedAt: string };

/** Last four characters, the only part of a key that is ever shown again. */
export const keyLast4 = (plaintext: string): string => plaintext.slice(-4);

// The row's owner and provider are authenticated with the ciphertext, so a row copied to another user or
// provider fails to decrypt instead of being used there.
const aad = (userId: string, provider: string, version: number) =>
  Buffer.from(`page-flow/provider-key/v${version}\0${userId}\0${provider}`, 'utf8');

/** AES-256-GCM with a fresh random 96-bit IV, under the current `PROVIDER_KEY_VERSION`. */
export function encryptProviderKey(opts: {
  plaintext: string;
  userId: string;
  provider: string;
  secret: Buffer;
}): EncryptedProviderKey {
  if (opts.secret.length !== 32) throw new Error('PROVIDER_KEY_SECRET must be 32 bytes');
  const keyVersion = PROVIDER_KEY_VERSION;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', opts.secret, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(opts.userId, opts.provider, keyVersion));
  const ciphertext = Buffer.concat([cipher.update(opts.plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    keyVersion,
  };
}

/**
 * The plaintext key, for the worker at the moment it builds a model. Any failure (unknown key version,
 * wrong secret, tampered ciphertext, IV or tag, another user's or provider's row) throws
 * ProviderKeyDecryptError with one fixed message.
 */
export function decryptProviderKey(
  row: EncryptedProviderKey & { userId: string; provider: string },
  ring: ProviderKeyRing,
): string {
  const secret = ring[row.keyVersion];
  if (!secret || secret.length !== 32) throw new ProviderKeyDecryptError();
  try {
    const iv = Buffer.from(row.iv, 'base64');
    const tag = Buffer.from(row.authTag, 'base64');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new ProviderKeyDecryptError();
    const decipher = createDecipheriv('aes-256-gcm', secret, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(row.userId, row.provider, row.keyVersion));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(Buffer.from(row.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new ProviderKeyDecryptError();
  }
}
