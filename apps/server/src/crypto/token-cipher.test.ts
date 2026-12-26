import { describe, expect, it } from 'vitest';
import { TokenCipher, generateOpaqueToken, sha256Hex } from './token-cipher.js';

const TEST_KEY_A = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_KEY_B = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

describe('TokenCipher (AES-256-GCM)', () => {
  it('round-trips plaintext with unique random IV per call', () => {
    const cipher = new TokenCipher(TEST_KEY_A);
    const secret = 'ntn_secret_oauth_token_123456789';

    const enc1 = cipher.encrypt(secret);
    const enc2 = cipher.encrypt(secret);

    expect(enc1).not.toBe(enc2);
    expect(enc1.startsWith('v1:')).toBe(true);
    expect(cipher.decrypt(enc1)).toBe(secret);
    expect(cipher.decrypt(enc2)).toBe(secret);
  });

  it('rejects decryption with wrong key or tampered ciphertext', () => {
    const cipherA = new TokenCipher(TEST_KEY_A);
    const cipherB = new TokenCipher(TEST_KEY_B);
    const encrypted = cipherA.encrypt('secret_value');

    expect(() => cipherB.decrypt(encrypted)).toThrow();

    const parts = encrypted.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:AAAA${parts[3]?.slice(4)}`;
    expect(() => cipherA.decrypt(tampered)).toThrow();
  });

  it('rejects invalid hex keys', () => {
    expect(() => new TokenCipher('short')).toThrow();
    expect(() => new TokenCipher('z'.repeat(64))).toThrow();
  });

  it('produces deterministic sha256 hashes and high-entropy opaque tokens', () => {
    expect(sha256Hex('dochub')).toHaveLength(64);
    expect(sha256Hex('dochub')).toBe(sha256Hex('dochub'));
    const tok1 = generateOpaqueToken(32);
    const tok2 = generateOpaqueToken(32);
    expect(tok1).not.toBe(tok2);
    expect(tok1.length).toBeGreaterThanOrEqual(40);
  });
});
