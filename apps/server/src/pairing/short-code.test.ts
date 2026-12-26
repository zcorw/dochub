import { describe, expect, it } from 'vitest';
import { generateShortCode, isValidNormalizedShortCode, normalizeShortCode } from './short-code.js';

describe('short-code utilities', () => {
  it('generates formatted 6-char unambiguous codes without 0/O/1/I/L', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateShortCode();
      expect(code).toMatch(/^[2-9A-HJ-NP-Z]{3}-[2-9A-HJ-NP-Z]{3}$/);
      expect(code).not.toMatch(/[01OIL]/);
      expect(isValidNormalizedShortCode(normalizeShortCode(code))).toBe(true);
    }
  });

  it('normalizes lowercase, spaces, and dashes tolerantly', () => {
    expect(normalizeShortCode(' k7m-94x ')).toBe('K7M94X');
    expect(normalizeShortCode('k7m 94x')).toBe('K7M94X');
    expect(isValidNormalizedShortCode('K7M94X')).toBe(true);
    expect(isValidNormalizedShortCode('K7M01O')).toBe(false);
    expect(isValidNormalizedShortCode('SHORT')).toBe(false);
  });
});
