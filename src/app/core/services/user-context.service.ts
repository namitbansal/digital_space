import { Injectable } from '@angular/core';
import { normalizeUsername } from '../utils/username';

const GLOBAL_KEY = 'digital-space-global';

/** null = user has not chosen yet on this device. */
export type LocalVaultPreference = boolean | null;

interface GlobalUserIndex {
  knownUsernames: string[];
  activeUsername: string | null;
  /** Per-username device storage preference — isolated per account. */
  localVaultByUser?: Record<string, boolean>;
}

@Injectable({ providedIn: 'root' })
export class UserContextService {
  private activeUsername: string | null = null;

  private readIndex(): GlobalUserIndex {
    try {
      const raw = localStorage.getItem(GLOBAL_KEY);
      if (!raw) return { knownUsernames: [], activeUsername: null };
      const parsed = JSON.parse(raw) as Partial<GlobalUserIndex>;
      return {
        knownUsernames: Array.isArray(parsed.knownUsernames) ? parsed.knownUsernames : [],
        activeUsername: parsed.activeUsername ?? null,
        localVaultByUser:
          parsed.localVaultByUser && typeof parsed.localVaultByUser === 'object'
            ? parsed.localVaultByUser
            : {},
      };
    } catch {
      return { knownUsernames: [], activeUsername: null, localVaultByUser: {} };
    }
  }

  private writeIndex(index: GlobalUserIndex): void {
    localStorage.setItem(GLOBAL_KEY, JSON.stringify(index));
  }

  getKnownUsernames(): string[] {
    return this.readIndex().knownUsernames.slice();
  }

  getActiveUsername(): string | null {
    return this.activeUsername ?? this.readIndex().activeUsername;
  }

  setActiveUsername(username: string): void {
    const normalized = normalizeUsername(username);
    this.activeUsername = normalized;
    const index = this.readIndex();
    index.activeUsername = normalized;
    if (!index.knownUsernames.includes(normalized)) {
      index.knownUsernames.unshift(normalized);
    }
    this.writeIndex(index);
  }

  rememberUsername(username: string): void {
    const normalized = normalizeUsername(username);
    const index = this.readIndex();
    if (!index.knownUsernames.includes(normalized)) {
      index.knownUsernames.unshift(normalized);
      this.writeIndex(index);
    }
  }

  hasAnyUser(): boolean {
    return this.getKnownUsernames().length > 0;
  }

  getLocalVaultPreference(username: string): LocalVaultPreference {
    const normalized = normalizeUsername(username);
    const prefs = this.readIndex().localVaultByUser || {};
    if (!(normalized in prefs)) return null;
    return prefs[normalized] ?? null;
  }

  setLocalVaultPreference(username: string, enabled: boolean): void {
    const normalized = normalizeUsername(username);
    const index = this.readIndex();
    index.localVaultByUser = index.localVaultByUser || {};
    index.localVaultByUser[normalized] = enabled;
    this.writeIndex(index);
  }

  /** Drop this username from the on-device account list. */
  forgetUsername(username: string): void {
    const normalized = normalizeUsername(username);
    const index = this.readIndex();
    index.knownUsernames = index.knownUsernames.filter((name) => name !== normalized);
    if (index.activeUsername === normalized) {
      index.activeUsername = index.knownUsernames[0] ?? null;
    }
    if (index.localVaultByUser && normalized in index.localVaultByUser) {
      delete index.localVaultByUser[normalized];
    }
    if (this.activeUsername === normalized) {
      this.activeUsername = index.activeUsername;
    }
    this.writeIndex(index);
  }

  clearLocalVaultPreference(username: string): void {
    const normalized = normalizeUsername(username);
    const index = this.readIndex();
    if (!index.localVaultByUser || !(normalized in index.localVaultByUser)) return;
    delete index.localVaultByUser[normalized];
    this.writeIndex(index);
  }

  shouldPersistLocally(username?: string | null): boolean {
    const active = username ? normalizeUsername(username) : this.getActiveUsername();
    if (!active) return true;
    const pref = this.getLocalVaultPreference(active);
    return pref !== false;
  }
}
