import { describe, expect, it } from 'vitest';
import { remoteVaultIsNewer } from './sync-conflict.util';

describe('remoteVaultIsNewer', () => {
  it('loads Drive when the remote vault was updated later', () => {
    expect(remoteVaultIsNewer('2026-01-01T00:00:00.000Z', 4, '2026-02-01T00:00:00.000Z', 1)).toBe(true);
  });

  it('keeps the local vault when it is newer', () => {
    expect(remoteVaultIsNewer('2026-03-01T00:00:00.000Z', 2, '2026-02-01T00:00:00.000Z', 9)).toBe(false);
  });

  it('uses revision only when timestamps match', () => {
    const ts = '2026-04-01T00:00:00.000Z';
    expect(remoteVaultIsNewer(ts, 3, ts, 4)).toBe(true);
    expect(remoteVaultIsNewer(ts, 4, ts, 4)).toBe(false);
  });
});
