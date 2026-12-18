import { describe, expect, it } from 'vitest';
import { unlockFailureCode } from './unlock-route.util';

describe('unlockFailureCode', () => {
  it('opens when the local envelope matches the password', () => {
    expect(
      unlockFailureCode({ hasLocalEnvelope: true, localPasswordMatches: true, offline: false }),
    ).toBeNull();
  });

  it('keeps a wrong password on the login screen and does not switch to Drive', () => {
    expect(
      unlockFailureCode({ hasLocalEnvelope: true, localPasswordMatches: false, offline: false }),
    ).toBe('WRONG_PASSWORD');
    expect(
      unlockFailureCode({ hasLocalEnvelope: true, localPasswordMatches: false, offline: true }),
    ).toBe('WRONG_PASSWORD');
  });

  it('asks for storage choice when this device has no vault and is online', () => {
    expect(
      unlockFailureCode({ hasLocalEnvelope: false, localPasswordMatches: false, offline: false }),
    ).toBe('NO_LOCAL_VAULT');
  });

  it('blocks Drive login when this device has no vault and is offline', () => {
    expect(
      unlockFailureCode({ hasLocalEnvelope: false, localPasswordMatches: false, offline: true }),
    ).toBe('OFFLINE_NO_LOCAL_VAULT');
  });
});
