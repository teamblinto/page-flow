// The run creator's Figma token (D29a): a provider-key row with provider `figma`, decrypted with the same key ring
// and crypto as BYOK keys, at the moment of use and never cached.
import {
  decryptProviderKey,
  FIGMA_TOKEN_PROVIDER,
  ProviderKeyDecryptError,
  type EncryptedProviderKey,
  type ProviderKeyRing,
} from '@page-flow/shared';
import { FigmaFetchError } from './errors.js';

export type EncryptedTokenRow = EncryptedProviderKey & { userId: string; provider: string };

export type TokenDeps = {
  /** `readEncryptedProviderKey(db, userId, provider)`. */
  readUserKey: (userId: string, provider: string) => Promise<EncryptedTokenRow | null>;
  ring: ProviderKeyRing;
};

// A header value: printable ASCII, no spaces. Anything else would make fetch throw a TypeError that may quote it.
const TOKEN_RE = /^[\x21-\x7e]{1,512}$/;

/** The plaintext token. `no_token` when none is saved, `token_unreadable` when it does not decrypt. */
export async function resolveFigmaToken(userId: string, deps: TokenDeps): Promise<string> {
  const row = await deps.readUserKey(userId, FIGMA_TOKEN_PROVIDER);
  if (!row) throw new FigmaFetchError('no_token');
  let token: string;
  try {
    token = decryptProviderKey(row, deps.ring);
  } catch (err) {
    if (err instanceof ProviderKeyDecryptError) throw new FigmaFetchError('token_unreadable');
    throw err;
  }
  if (!TOKEN_RE.test(token)) throw new FigmaFetchError('token_unreadable');
  return token;
}
