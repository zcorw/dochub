import { describe, expect, it } from 'vitest';
import {
  signDeviceAccessToken,
  signWebSessionToken,
  verifyDeviceAccessToken,
  verifyWebSessionToken,
} from './jwt.js';

const SECRET_A = 'super_secret_key_for_unit_tests_alpha_123456';
const SECRET_B = 'super_secret_key_for_unit_tests_beta_654321';

describe('JWT signing and verification', () => {
  it('signs and verifies device access tokens and rejects cross-type misuse', async () => {
    const token = await signDeviceAccessToken(
      { sub: 'u_1', bid: 'b_1', pid: 'p_1', sid: 's_1' },
      SECRET_A,
      60,
    );

    const claims = await verifyDeviceAccessToken(token, SECRET_A);
    expect(claims).toEqual({
      typ: 'device_access',
      sub: 'u_1',
      bid: 'b_1',
      pid: 'p_1',
      sid: 's_1',
    });

    await expect(verifyDeviceAccessToken(token, SECRET_B)).rejects.toThrow();
    await expect(verifyWebSessionToken(token, SECRET_A)).rejects.toThrow();
  });

  it('signs and verifies web session tokens', async () => {
    const token = await signWebSessionToken(
      {
        sub: 'u_2',
        psub: 'pocket_sub_2',
        email: 'user@example.com',
        name: 'Alice',
        groups: ['admins'],
      },
      SECRET_A,
      60,
    );

    const claims = await verifyWebSessionToken(token, SECRET_A);
    expect(claims).toEqual({
      typ: 'web_session',
      sub: 'u_2',
      psub: 'pocket_sub_2',
      email: 'user@example.com',
      name: 'Alice',
      groups: ['admins'],
    });
    await expect(verifyDeviceAccessToken(token, SECRET_A)).rejects.toThrow();
  });
});
