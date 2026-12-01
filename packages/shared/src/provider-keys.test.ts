import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptProviderKey,
  encryptProviderKey,
  keyLast4,
  PROVIDER_KEY_VERSION,
  ProviderKeyDecryptError,
  providerApiKeySchema,
  providerKeySecretSchema,
  runEventSchema,
} from './index.js';

const secret = randomBytes(32);
const ring = { [PROVIDER_KEY_VERSION]: secret };
const KEY = 'sk-ant-api03-PLAINTEXT-SENTINEL-1234567890-wxyz';
const owner = { userId: 'user-1', provider: 'anthropic' };
const encrypt = () => encryptProviderKey({ plaintext: KEY, secret, ...owner });

/** Flip one bit of a base64 field. */
const flip = (b64: string, at = 0) => {
  const buf = Buffer.from(b64, 'base64');
  buf[at] = buf[at]! ^ 1;
  return buf.toString('base64');
};

describe('provider key encryption', () => {
  it('round-trips and stores nothing readable', () => {
    const enc = encrypt();
    expect(enc.keyVersion).toBe(PROVIDER_KEY_VERSION);
    expect(Buffer.from(enc.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(enc.authTag, 'base64')).toHaveLength(16);
    expect(JSON.stringify(enc)).not.toContain('SENTINEL');
    expect(decryptProviderKey({ ...enc, ...owner }, ring)).toBe(KEY);
  });

  it('uses a fresh IV each time', () => {
    const a = encrypt();
    const b = encrypt();
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it.each([
    ['a wrong auth tag', (e: ReturnType<typeof encrypt>) => ({ ...e, authTag: flip(e.authTag) })],
    [
      'a changed ciphertext',
      (e: ReturnType<typeof encrypt>) => ({ ...e, ciphertext: flip(e.ciphertext) }),
    ],
    ['a changed IV', (e: ReturnType<typeof encrypt>) => ({ ...e, iv: flip(e.iv) })],
    [
      'a truncated tag',
      (e: ReturnType<typeof encrypt>) => ({ ...e, authTag: e.authTag.slice(0, 8) }),
    ],
    ['an unknown key version', (e: ReturnType<typeof encrypt>) => ({ ...e, keyVersion: 99 })],
  ])('detects %s', (_name, tamper) => {
    expect(() => decryptProviderKey({ ...tamper(encrypt()), ...owner }, ring)).toThrow(
      ProviderKeyDecryptError,
    );
  });

  it('refuses a row moved to another user or provider', () => {
    const enc = encrypt();
    expect(() => decryptProviderKey({ ...enc, ...owner, userId: 'user-2' }, ring)).toThrow(
      ProviderKeyDecryptError,
    );
    expect(() => decryptProviderKey({ ...enc, ...owner, provider: 'openai' }, ring)).toThrow(
      ProviderKeyDecryptError,
    );
  });

  it('refuses the wrong secret with a message that holds no key material', () => {
    const err = (() => {
      try {
        decryptProviderKey({ ...encrypt(), ...owner }, { [PROVIDER_KEY_VERSION]: randomBytes(32) });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err).toBeInstanceOf(ProviderKeyDecryptError);
    expect(err!.message).toBe('a saved API key could not be decrypted');
  });

  it('shows only the last four characters', () => {
    expect(keyLast4(KEY)).toBe('wxyz');
  });
});

describe('providerKeySecretSchema', () => {
  it('accepts 32 bytes of base64 and returns the bytes', () => {
    expect(providerKeySecretSchema.parse(secret.toString('base64'))).toEqual(secret);
  });

  it.each(['', 'short', randomBytes(16).toString('base64'), randomBytes(32).toString('hex')])(
    'rejects %j without echoing it',
    (v) => {
      const r = providerKeySecretSchema.safeParse(v);
      expect(r.success).toBe(false);
      if (v) expect(JSON.stringify(r.error)).not.toContain(v);
    },
  );
});

describe('providerApiKeySchema', () => {
  it('trims and accepts a typical key', () => {
    expect(providerApiKeySchema.parse(`  ${KEY}\n`)).toBe(KEY);
  });

  it('rejects keys with spaces without echoing the value', () => {
    const v = 'sk-ant has SENTINEL spaces in it';
    const r = providerApiKeySchema.safeParse(v);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error)).not.toContain('SENTINEL');
  });
});

describe('key_source run event', () => {
  it('carries the provider and source only', () => {
    expect(
      runEventSchema.safeParse({ type: 'key_source', provider: 'openai', source: 'user' }).success,
    ).toBe(true);
    expect(
      runEventSchema.safeParse({ type: 'key_source', provider: 'openai', source: 'env' }).success,
    ).toBe(false);
  });
});
