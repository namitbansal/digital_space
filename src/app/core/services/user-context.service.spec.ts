import { describe, expect, it, beforeEach } from 'vitest';
import { UserContextService } from './user-context.service';

function mockLocalStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => Array.from(store.keys())[index] ?? null,
    removeItem: (key) => store.delete(key),
    setItem: (key, value) => store.set(key, value),
  };
}

describe('UserContextService', () => {
  beforeEach(() => {
    (globalThis as { localStorage: Storage }).localStorage = mockLocalStorage();
  });

  it('tracks per-username local vault preference independently', () => {
    const users = new UserContextService();
    users.setLocalVaultPreference('alice', true);
    users.setLocalVaultPreference('bob', false);

    expect(users.getLocalVaultPreference('alice')).toBe(true);
    expect(users.getLocalVaultPreference('bob')).toBe(false);
    expect(users.shouldPersistLocally('alice')).toBe(true);
    expect(users.shouldPersistLocally('bob')).toBe(false);
  });

  it('defaults to local persistence when preference is unset', () => {
    const users = new UserContextService();
    users.rememberUsername('carol');
    expect(users.getLocalVaultPreference('carol')).toBeNull();
    expect(users.shouldPersistLocally('carol')).toBe(true);
  });
});
