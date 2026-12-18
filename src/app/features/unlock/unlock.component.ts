import { Component, EventEmitter, OnInit, Output, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { APP_NAME } from '../../core/constants/app-name';
import { googleErrorMessage } from '../../core/auth/google-errors';
import { unlockErrorMessage } from '../../core/auth/vault-login.util';
import { GuidancePanelComponent } from '../../shared/guidance-panel/guidance-panel.component';
import { UserContextService } from '../../core/services/user-context.service';
import { VaultService } from '../../core/services/vault.service';
import { SyncService } from '../../core/sync/sync.service';
import { hasPendingGoogleOAuthWithToken } from '../../core/auth/google-oauth-redirect.util';
import { LoggerService } from '../../core/services/logger.util';
import { UserRegistryRecord } from '../../core/models/user-registry.models';

type UnlockPhase = 'login' | 'storage_choice';

@Component({
  selector: 'app-unlock',
  standalone: true,
  imports: [FormsModule, GuidancePanelComponent],
  templateUrl: './unlock.component.html',
})
export class UnlockComponent implements OnInit {
  readonly appName = APP_NAME;
  private readonly vault = inject(VaultService);
  private readonly users = inject(UserContextService);
  private readonly sync = inject(SyncService);
  private readonly log = inject(LoggerService);

  @Output() unlocked = new EventEmitter<void>();
  @Output() forgot = new EventEmitter<void>();
  @Output() back = new EventEmitter<void>();

  phase: UnlockPhase = 'login';
  username = '';
  password = '';
  error = '';
  busy = false;
  oauthResumeHint = '';
  private pendingProfile?: UserRegistryRecord;

  get isOffline(): boolean {
    return !this.sync.isOnline();
  }

  ngOnInit(): void {
    this.username = this.users.getActiveUsername() || this.users.getKnownUsernames()[0] || '';
    if (hasPendingGoogleOAuthWithToken()) {
      this.oauthResumeHint = 'Unlock your vault to finish connecting Google.';
    }
  }

  submit(): void {
    void this.runUnlock(() => this.vault.unlockVault(this.username, this.password), 'Unlock successful');
  }

  chooseLocalVault(): void {
    void this.runUnlock(
      () => this.vault.provisionLocalVaultFromDrive(this.username, this.password, this.pendingProfile),
      'Local vault provisioned from Drive',
    );
  }

  chooseOnlineOnly(): void {
    void this.runUnlock(
      () => this.vault.loginOnlineOnly(this.username, this.password, this.pendingProfile),
      'Online-only login',
    );
  }

  backToLogin(): void {
    this.phase = 'login';
    this.error = '';
    this.pendingProfile = undefined;
  }

  private async runUnlock(task: () => Promise<unknown>, logLabel: string): Promise<void> {
    this.error = '';
    if (!this.username.trim()) {
      this.error = 'Enter your username.';
      return;
    }
    this.busy = true;
    try {
      await task();
      this.clearSecrets();
      this.log.info(logLabel, { username: this.username });
      this.unlocked.emit();
    } catch (err) {
      this.handleUnlockError(err);
    } finally {
      this.busy = false;
    }
  }

  private handleUnlockError(err: unknown): void {
    const code = (err as Error & { code?: string }).code;
    this.log.error('UnlockComponent failed', { code, err });
    if (code === 'NO_LOCAL_VAULT') {
      if (this.isOffline) {
        this.error = unlockErrorMessage('OFFLINE_NO_LOCAL_VAULT', this.appName);
        return;
      }
      this.pendingProfile = (err as Error & { profile?: UserRegistryRecord }).profile;
      this.phase = 'storage_choice';
      this.error = '';
      return;
    }
    if (code === 'WRONG_PASSWORD' && this.phase === 'storage_choice') {
      this.users.clearLocalVaultPreference(this.username);
      this.error = unlockErrorMessage(code, this.appName);
      return;
    }
    const base = unlockErrorMessage(code, this.appName);
    const generic = `We couldn't unlock ${this.appName}. Check your username and master password.`;
    this.error = base === generic ? googleErrorMessage(err, base) : base;
  }

  private clearSecrets(): void {
    this.password = '';
    this.pendingProfile = undefined;
    this.phase = 'login';
  }
}
