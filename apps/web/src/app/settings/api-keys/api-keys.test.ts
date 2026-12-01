import { describe, expect, it } from 'vitest';
import { errorMessage, keyEndpoint, maskedKey, PROVIDER_LABELS } from './api-keys';

describe('API keys settings helpers', () => {
  it('lists the supported providers', () => {
    expect(Object.keys(PROVIDER_LABELS)).toEqual(['anthropic', 'openai']);
  });

  it('sends the Figma token to its own route and provider keys to theirs', () => {
    expect(keyEndpoint('figma')).toBe('/api/me/figma-token');
    expect(keyEndpoint('openai')).toBe('/api/me/provider-keys/openai');
  });

  it('masks a saved key down to its last four characters', () => {
    expect(maskedKey('wxyz')).toBe('••••wxyz');
  });

  it('maps API error codes to messages and never shows a bare known code', () => {
    for (const code of [
      'key_invalid',
      'key_check_unavailable',
      'rate_limited',
      'invalid_request',
    ]) {
      expect(errorMessage(code)).not.toContain(code);
    }
    expect(errorMessage('weird')).toContain('weird');
  });
});
