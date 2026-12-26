import { randomBytes } from 'node:crypto';

// Crockford-inspired unambiguous Base32 alphabet (omits 0, O, 1, I, L)
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const SHORT_CODE_LENGTH = 6;

export function generateShortCode(): string {
  const bytes = randomBytes(SHORT_CODE_LENGTH);
  let raw = '';
  for (let i = 0; i < SHORT_CODE_LENGTH; i++) {
    const byte = bytes[i] ?? 0;
    raw += ALPHABET[byte % ALPHABET.length];
  }
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
}

export function normalizeShortCode(input: string): string {
  return input
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function isValidNormalizedShortCode(normalized: string): boolean {
  if (normalized.length !== SHORT_CODE_LENGTH) {
    return false;
  }
  for (const ch of normalized) {
    if (!ALPHABET.includes(ch)) {
      return false;
    }
  }
  return true;
}
