import { Injectable, Injector, inject } from '@angular/core';
import { VaultSyncAccount } from '../models/vault.models';
import { VaultService } from '../services/vault.service';
import { GoogleOAuthConfigService } from './google-oauth-config.service';
import { AppLogger } from '../services/logger.util';

type GoogleTokenResponse = {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

type GoogleTokenError = {
  type?: string;
  message?: string;
};

type GoogleUserInfo = {
  sub: string;
  email: string;
  name?: string;
  picture?: string;
};

declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (response: GoogleTokenResponse) => void;
            error_callback?: (error: GoogleTokenError) => void;
            use_fedcm_for_prompt?: boolean;
          }) => { requestAccessToken: (opts?: { prompt?: string }) => void };
        };
      };
    };
  }
}

const GIS_SCRIPT = 'https://accounts.google.com/gsi/client';
const DRIVE_SCOPE = 'openid email profile https://www.googleapis.com/auth/drive.file';

export type EnsureAccessTokenOptions = {
  /** Show Google account picker (recommended for unlock / Drive bootstrap). */
  selectAccount?: boolean;
  /** When set, the signed-in Google email must be one of these (case-insensitive). */
  expectedEmails?: string[];
};

@Injectable({ providedIn: 'root' })
export class GoogleAccountService {
  private readonly injector = inject(Injector);
  private readonly oauthConfig = inject(GoogleOAuthConfigService);

  private scriptPromise: Promise<void> | null = null;
  private accessToken: string | null = null;
  private tokenExpiry = 0;

  private vaultService(): VaultService {
    return this.injector.get(VaultService);
  }

  getAccount(): VaultSyncAccount {
    return this.vaultService().getSyncAccount();
  }

  getAccessToken(): string | null {
    if (this.accessToken && Date.now() < this.tokenExpiry - 60_000) return this.accessToken;
    return null;
  }

  clearAuth(): void {
    this.accessToken = null;
    this.tokenExpiry = 0;
  }

  setAccessToken(accessToken: string, expiresIn = 3600): void {
    this.accessToken = accessToken;
    this.tokenExpiry = Date.now() + expiresIn * 1000;
  }

  async finishConnectAfterToken(
    resolvedClientId: string,
    options?: { persist?: boolean },
  ): Promise<{ email: string; id: string }> {
    if (!this.accessToken) {
      AppLogger.error('finishConnectAfterToken: NO_ACCESS_TOKEN');
      const err = new Error('NO_ACCESS_TOKEN') as Error & { code?: string };
      err.code = 'NO_ACCESS_TOKEN';
      throw err;
    }
    return this.finishConnect(resolvedClientId, options);
  }

  /** Load Google Identity Services for token refresh (sync / Drive API). */
  async prepareSignIn(clientId: string): Promise<void> {
    if (!clientId.trim()) {
      AppLogger.error('prepareSignIn: NO_CLIENT_ID');
      const err = new Error('NO_CLIENT_ID') as Error & { code?: string };
      err.code = 'NO_CLIENT_ID';
      throw err;
    }
    await this.loadScript();
  }

  async ensureAccessToken(clientId?: string, options?: EnsureAccessTokenOptions): Promise<string> {
    const resolvedClientId = await this.resolveClientId(clientId);
    const expected = normalizeExpectedEmails(options?.expectedEmails);
    const forcePicker = Boolean(options?.selectAccount) || expected.length > 0;

    if (!forcePicker) {
      const existing = this.getAccessToken();
      if (existing) return existing;
    } else if (expected.length > 0) {
      const existing = this.getAccessToken();
      if (existing && (await this.tokenMatchesExpectedEmails(existing, expected))) {
        return existing;
      }
    }

    this.clearAuth();
    await this.prepareSignIn(resolvedClientId);
    const prompt = forcePicker ? 'select_account' : '';
    const token = await this.requestAccessToken(resolvedClientId, prompt);
    await this.assertTokenMatchesExpectedEmails(token, expected);
    return token;
  }

  /** Email for the current in-memory Google access token (after sign-in). */
  async getAuthenticatedEmail(): Promise<string> {
    const token = this.getAccessToken();
    if (!token) return '';
    const profile = await this.fetchUserInfo(token);
    return profile.email.trim();
  }

  async disconnect(): Promise<void> {
    this.clearAuth();
    await this.vaultService().clearGoogleAccount();
  }

  private async finishConnect(
    resolvedClientId: string,
    options?: { persist?: boolean },
  ): Promise<{ email: string; id: string }> {
    const profile = await this.fetchUserInfo(this.accessToken!);

    if (options?.persist !== false) {
      await this.vaultService().updateSyncAccount({
        googleClientId: resolvedClientId,
        googleAccountEmail: profile.email,
        googleAccountId: profile.sub,
      });
    }

    return { email: profile.email, id: profile.sub };
  }

  private async resolveClientId(clientId?: string): Promise<string> {
    const sync = this.vaultService().getSyncAccount();
    const resolvedClientId = await this.oauthConfig.resolve(clientId || sync.googleClientId);
    if (!resolvedClientId) {
      AppLogger.error('resolveClientId: NO_CLIENT_ID');
      const err = new Error('NO_CLIENT_ID') as Error & { code?: string };
      err.code = 'NO_CLIENT_ID';
      throw err;
    }
    return resolvedClientId;
  }

  private loadScript(): Promise<void> {
    if (window.google?.accounts?.oauth2) {
      return Promise.resolve();
    }
    if (this.scriptPromise) {
      return this.scriptPromise;
    }

    this.scriptPromise = new Promise((resolve, reject) => {
      const finish = () => {
        if (window.google?.accounts?.oauth2) {
          resolve();
        } else {
          AppLogger.error('GIS script loaded but oauth2 unavailable');
          reject(new Error('GIS_UNAVAILABLE'));
        }
      };

      const existing = document.querySelector(`script[src="${GIS_SCRIPT}"]`) as HTMLScriptElement | null;
      if (existing) {
        if (window.google?.accounts?.oauth2) {
          resolve();
          return;
        }
        if (existing.dataset['gisLoaded'] === 'true') {
          finish();
          return;
        }
        existing.addEventListener(
          'load',
          () => {
            existing.dataset['gisLoaded'] = 'true';
            finish();
          },
          { once: true },
        );
        existing.addEventListener('error', () => reject(new Error('GIS_LOAD_FAILED')), { once: true });
        return;
      }

      const script = document.createElement('script');
      script.src = GIS_SCRIPT;
      script.async = true;
      script.defer = true;
      script.onload = () => {
        script.dataset['gisLoaded'] = 'true';
        finish();
      };
      script.onerror = () => reject(new Error('GIS_LOAD_FAILED'));
      document.head.appendChild(script);
    });

    return this.scriptPromise;
  }

  private requestAccessToken(clientId: string, prompt: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!window.google?.accounts?.oauth2) {
        AppLogger.error('requestAccessToken: GIS_UNAVAILABLE');
        const err = new Error('GIS_UNAVAILABLE') as Error & { code?: string };
        err.code = 'GIS_UNAVAILABLE';
        reject(err);
        return;
      }

      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        fn();
      };

      const timeoutId = window.setTimeout(() => {
        finish(() => {
          AppLogger.error('requestAccessToken: AUTH_TIMEOUT');
          const err = new Error('Google sign-in timed out.') as Error & { code?: string };
          err.code = 'AUTH_TIMEOUT';
          reject(err);
        });
      }, 90_000);

      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        use_fedcm_for_prompt: false,
        callback: (response) => {
          if (response.error || !response.access_token) {
            finish(() => {
              const code = mapGoogleAuthError(response.error);
              AppLogger.error('GIS token callback error', { code, response });
              const err = new Error(response.error_description || response.error || 'GOOGLE_AUTH_FAILED') as Error & {
                code?: string;
              };
              err.code = code;
              reject(err);
            });
            return;
          }
          finish(() => {
            this.accessToken = response.access_token!;
            const expiresIn = Number(response.expires_in || 3600);
            this.tokenExpiry = Date.now() + expiresIn * 1000;
            resolve(response.access_token!);
          });
        },
        error_callback: (error) => {
          finish(() => {
            const code = mapGoogleAuthError(error.type, error.message);
            AppLogger.error('GIS token error_callback', { code, error });
            const err = new Error(error.message || error.type || 'GOOGLE_AUTH_FAILED') as Error & { code?: string };
            err.code = code;
            reject(err);
          });
        },
      });

      client.requestAccessToken(prompt ? { prompt } : {});
    });
  }

  private async fetchUserInfo(accessToken: string): Promise<GoogleUserInfo> {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      AppLogger.error('fetchUserInfo failed', { status: res.status });
      const err = new Error('GOOGLE_PROFILE_FAILED') as Error & { code?: string };
      err.code = 'GOOGLE_PROFILE_FAILED';
      throw err;
    }
    return (await res.json()) as GoogleUserInfo;
  }

  private async tokenMatchesExpectedEmails(token: string, expected: string[]): Promise<boolean> {
    if (!expected.length) return true;
    try {
      const profile = await this.fetchUserInfo(token);
      return expected.includes(profile.email.trim().toLowerCase());
    } catch {
      return false;
    }
  }

  private async assertTokenMatchesExpectedEmails(token: string, expected: string[]): Promise<void> {
    if (!expected.length) return;
    const profile = await this.fetchUserInfo(token);
    const email = profile.email.trim().toLowerCase();
    if (expected.includes(email)) return;
    this.clearAuth();
    AppLogger.warn('Google account mismatch for vault unlock', { email, expected });
    const err = new Error('GOOGLE_ACCOUNT_MISMATCH') as Error & { code?: string };
    err.code = 'GOOGLE_ACCOUNT_MISMATCH';
    throw err;
  }
}

function normalizeExpectedEmails(emails?: string[]): string[] {
  if (!emails?.length) return [];
  const out = new Set<string>();
  for (const raw of emails) {
    const email = String(raw || '').trim().toLowerCase();
    if (email.includes('@')) out.add(email);
  }
  return [...out];
}

function mapGoogleAuthError(type?: string, message?: string): string {
  const raw = String(type || message || '').toLowerCase();
  if (raw.includes('popup_closed') || raw === 'popup_closed') return 'POPUP_CLOSED';
  if (raw.includes('popup_failed')) return 'POPUP_FAILED_TO_OPEN';
  if (raw.includes('access_denied')) return 'ACCESS_DENIED';
  if (raw.includes('origin') || raw.includes('redirect_uri')) return 'ORIGIN_MISMATCH';
  if (raw.includes('invalid_client')) return 'INVALID_CLIENT';
  return (type || 'GOOGLE_AUTH_FAILED').toUpperCase();
}
