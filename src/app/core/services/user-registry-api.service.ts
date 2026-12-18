import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import {
  RegisterUserInput,
  UpdateUserRegistryInput,
  UserRegistryRecord,
} from '../models/user-registry.models';
import { normalizeUsername } from '../utils/username';

const LAN_HOST = /^\d{1,3}(\.\d{1,3}){3}$/;
let cachedRemoteBase: string | null | undefined;

function isLocalDevHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || LAN_HOST.test(host);
}

function appBasePath(): string {
  if (typeof document === 'undefined') return '/';
  const base = document.querySelector('base')?.getAttribute('href') || '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/** `/api` on localhost (dev proxy). Optional `public/config/recovery-api.json` on production. */
export async function resolveRecoveryApiBase(): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  if (isLocalDevHost(window.location.hostname)) return '/api';

  if (cachedRemoteBase !== undefined) return cachedRemoteBase;

  try {
    const res = await fetch(`${appBasePath()}config/recovery-api.json`, { cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as { baseUrl?: string };
      const url = String(data.baseUrl || '')
        .trim()
        .replace(/\/$/, '');
      cachedRemoteBase = url || null;
      return cachedRemoteBase;
    }
  } catch {
    /* no remote API */
  }

  cachedRemoteBase = null;
  return null;
}

export function recoveryApiPath(base: string, path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  if (base.startsWith('http://') || base.startsWith('https://')) {
    return `${base.replace(/\/$/, '')}${suffix}`;
  }
  return `${base.replace(/\/$/, '')}${suffix}`;
}

@Injectable({ providedIn: 'root' })
export class UserRegistryApiService {
  private readonly http = inject(HttpClient);

  private async apiUrl(path: string): Promise<string | null> {
    const base = await resolveRecoveryApiBase();
    if (!base) return null;
    return recoveryApiPath(base, path);
  }

  async checkUsernameAvailable(username: string): Promise<{ available: boolean }> {
    const u = normalizeUsername(username);
    const url = await this.apiUrl(`/users/${encodeURIComponent(u)}/available`);
    if (!url) return { available: true };
    return firstValueFrom(this.http.get<{ available: boolean }>(url));
  }

  async registerUser(input: RegisterUserInput): Promise<UserRegistryRecord> {
    const url = await this.apiUrl('/users/register');
    if (!url) {
      const err = new Error('REGISTRY_OFFLINE') as Error & { code?: string };
      err.code = 'REGISTRY_OFFLINE';
      throw err;
    }
    return firstValueFrom(
      this.http.post<UserRegistryRecord>(url, {
        ...input,
        username: normalizeUsername(input.username),
      }),
    );
  }

  async lookupUser(username: string): Promise<UserRegistryRecord> {
    const u = normalizeUsername(username);
    const url = await this.apiUrl(`/users/${encodeURIComponent(u)}`);
    if (!url) {
      const err = new Error('REGISTRY_OFFLINE') as Error & { code?: string };
      err.code = 'REGISTRY_OFFLINE';
      throw err;
    }
    return firstValueFrom(this.http.get<UserRegistryRecord>(url));
  }

  async verifyLogin(
    username: string,
    password: string,
  ): Promise<{ ok: boolean; profile: UserRegistryRecord; offline?: boolean }> {
    const url = await this.apiUrl('/users/verify-login');
    if (!url) {
      return {
        ok: true,
        offline: true,
        profile: { username: normalizeUsername(username) } as UserRegistryRecord,
      };
    }
    try {
      const result = await firstValueFrom(
        this.http.post<{ ok: boolean; profile: UserRegistryRecord }>(url, {
          username: normalizeUsername(username),
          password,
        }),
      );
      return { ...result, offline: false };
    } catch (e) {
      const status = e instanceof HttpErrorResponse ? e.status : 0;
      if (status === 401 || status === 400) {
        const err = new Error('AUTH_FAILED') as Error & { code?: string };
        err.code = 'AUTH_FAILED';
        throw err;
      }
      throw e;
    }
  }

  /**
   * Remove a username from the recovery registry.
   * 404 counts as already removed.
   */
  async deleteUser(username: string, password: string): Promise<{ deleted: boolean }> {
    const u = normalizeUsername(username);
    const url = await this.apiUrl(`/users/${encodeURIComponent(u)}`);
    if (!url) {
      const err = new Error('REGISTRY_OFFLINE') as Error & { code?: string };
      err.code = 'REGISTRY_OFFLINE';
      throw err;
    }
    try {
      return await firstValueFrom(
        this.http.delete<{ deleted: boolean }>(url, { body: { password } }),
      );
    } catch (e) {
      const status = e instanceof HttpErrorResponse ? e.status : 0;
      if (status === 404) return { deleted: true };
      if (status === 401 || status === 400) {
        const err = new Error('AUTH_FAILED') as Error & { code?: string };
        err.code = 'AUTH_FAILED';
        throw err;
      }
      throw e;
    }
  }

  async updateUser(username: string, patch: UpdateUserRegistryInput): Promise<UserRegistryRecord> {
    const u = normalizeUsername(username);
    const url = await this.apiUrl(`/users/${encodeURIComponent(u)}`);
    if (!url) {
      const err = new Error('REGISTRY_OFFLINE') as Error & { code?: string };
      err.code = 'REGISTRY_OFFLINE';
      throw err;
    }
    return firstValueFrom(this.http.patch<UserRegistryRecord>(url, patch));
  }
}
