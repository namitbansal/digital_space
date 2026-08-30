import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { recoveryApiPath, resolveRecoveryApiBase } from './user-registry-api.service';

export interface SendPinResponse {
  sent: boolean;
  expiresInSeconds: number;
  devPin?: string;
}

export interface VerifyPinResponse {
  verified: boolean;
  token: string;
  expiresInSeconds: number;
}

@Injectable({ providedIn: 'root' })
export class EmailRecoveryApiService {
  private readonly http = inject(HttpClient);

  private async apiUrl(path: string): Promise<string | null> {
    const base = await resolveRecoveryApiBase();
    if (!base) return null;
    return recoveryApiPath(base, path);
  }

  private offlineError(): Error {
    const err = new Error('RECOVERY_API_OFFLINE') as Error & { code?: string };
    err.code = 'RECOVERY_API_OFFLINE';
    return err;
  }

  async sendPin(email: string): Promise<SendPinResponse> {
    const url = await this.apiUrl('/recovery/send-pin');
    if (!url) return Promise.reject(this.offlineError());
    return firstValueFrom(this.http.post<SendPinResponse>(url, { email }));
  }

  async verifyPin(email: string, pin: string): Promise<VerifyPinResponse> {
    const url = await this.apiUrl('/recovery/verify-pin');
    if (!url) return Promise.reject(this.offlineError());
    return firstValueFrom(
      this.http.post<VerifyPinResponse>(url, {
        email,
        pin: pin.replace(/\D/g, ''),
      }),
    );
  }
}
