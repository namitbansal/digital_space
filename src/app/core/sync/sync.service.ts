import { Injectable, Injector, inject, signal } from '@angular/core';
import { decryptBytes, encryptString } from '../crypto/aes';
import { openVaultWithKey, readVaultRevision } from '../crypto/vault-crypto';
import { GoogleAccountService } from '../auth/google-account.service';
import { EncryptedAttachmentRecord, VaultSyncAccount } from '../models/vault.models';
import { SessionService } from '../services/session.service';
import { SettingsService } from '../storage/settings.service';
import { DbService } from '../storage/db.service';
import { VaultStoreService } from '../storage/vault-store.service';
import { nowIso } from '../utils/id';
import { VaultService } from '../services/vault.service';
import { DriveApiService } from './drive-api.service';
import { AppLogger } from '../services/logger.util';
import { mergeVaultData, vaultCatalogSignature } from './vault-merge.util';
import {
  appCategoryLabelForItem,
  appProfileLabelForItem,
  describeAppDriveItemPath,
  driveItemFileName,
  itemEncryptOnDrive,
} from './drive-layout.util';
import { VaultItem, Folder, Profile } from '../models/vault.models';

export type SyncStatusKind = 'idle' | 'syncing' | 'ok' | 'error' | 'conflict' | 'offline';

export interface SyncStatus {
  status: SyncStatusKind;
  message: string;
  lastSyncedAt: string | null;
}

@Injectable({ providedIn: 'root' })
export class SyncService {
  private readonly drive = inject(DriveApiService);
  private readonly store = inject(VaultStoreService);
  private readonly db = inject(DbService);
  private readonly settings = inject(SettingsService);
  private readonly session = inject(SessionService);
  private readonly google = inject(GoogleAccountService);
  private readonly injector = inject(Injector);

  private vaultService(): VaultService {
    return this.injector.get(VaultService);
  }

  readonly syncState = signal<SyncStatus>({
    status: 'idle',
    message: 'Local storage — works offline',
    lastSyncedAt: null,
  });

  /** Bumps after a sync that may have changed the open vault, so the screen can reload. */
  readonly catalogVersion = signal(0);

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private onlineListener: (() => void) | null = null;
  private visibleListener: (() => void) | null = null;
  private syncing: Promise<{ ok: boolean; skipped?: boolean; reason?: string; message?: string }> | null = null;

  init(): void {
    if (typeof window === 'undefined' || this.onlineListener) {
      return;
    }
    this.onlineListener = () => {
      if (navigator.onLine) {
        void this.scheduleAutoSync();
      } else {
        this.setState({ status: 'offline', message: 'Offline — only locally saved data is shown' });
      }
    };
    window.addEventListener('online', this.onlineListener);
    window.addEventListener('offline', this.onlineListener);
    if (!this.isOnline()) {
      this.setState({
        status: 'offline',
        message: 'Offline — only locally saved data is shown. Will sync when online.',
      });
    } else {
      this.refreshStatusMessage();
    }
  }

  isOnline(): boolean {
    return typeof navigator !== 'undefined' ? navigator.onLine : true;
  }

  shouldSync(sync?: VaultSyncAccount | null): boolean {
    const s = sync ?? this.session.vault?.sync;
    if (!s) return false;
    if (s.storageMode === 'hybrid' || s.storageMode === 'drive') return true;
    return Boolean(s.googleAccountEmail?.trim() && s.googleClientId?.trim());
  }

  private driveScope(): string | undefined {
    return this.session.vault?.meta.username?.trim().toLowerCase() || undefined;
  }

  private savedDriveRootId(): string | undefined {
    return this.session.vault?.sync?.driveFolderId?.trim() || undefined;
  }

  private async vaultLayout(clientId: string): Promise<import('./drive-api.service').DriveLayout> {
    const rootId = await this.vaultRootId(clientId);
    return this.drive.layoutForRoot(clientId, rootId);
  }

  private async vaultRootId(clientId: string): Promise<string> {
    return this.drive.resolveVaultRootId(clientId, this.driveScope(), this.savedDriveRootId());
  }

  scheduleAutoSync(): void {
    if (!this.shouldSync() || !this.isOnline()) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => void this.pushSync(true), 1500);
  }

  /** Keep this device aligned with Drive while the vault is open. */
  startLiveSync(): void {
    this.stopLiveSync();
    if (typeof document !== 'undefined') {
      this.visibleListener = () => {
        if (document.visibilityState === 'visible') void this.syncNow({ quiet: true });
      };
      document.addEventListener('visibilitychange', this.visibleListener);
    }
    this.liveTimer = setInterval(() => {
      if (this.isOnline() && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
        void this.syncNow({ quiet: true });
      }
    }, 45_000);
  }

  stopLiveSync(): void {
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
    if (this.visibleListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibleListener);
    }
    this.visibleListener = null;
  }

  /** On login, combine this device with Google Drive so neither side loses an item. */
  async mergeOnLogin(): Promise<void> {
    await this.syncNow();
  }

  /**
   * Two-way sync. Items, photos, and family members that exist on either device are kept,
   * then the combined vault is saved here and uploaded to Google Drive.
   */
  async syncNow(opts?: { quiet?: boolean }): Promise<{ ok: boolean; skipped?: boolean; reason?: string; message?: string }> {
    if (this.syncing) return this.syncing;
    this.syncing = this.runSyncNow(opts?.quiet === true).finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  refreshStatusMessage(): void {
    const sync = this.session.vault?.sync;
    if (sync?.storageMode === 'drive') {
      this.setState({
        status: 'idle',
        message: 'Online only — data is loaded from Google Drive on this device',
        lastSyncedAt: sync.lastSyncedAt ?? null,
      });
      return;
    }
    if (!sync || sync.storageMode === 'device') {
      this.setState({ status: 'idle', message: 'Phone only — all data stays on this device', lastSyncedAt: null });
      return;
    }
    if (!this.isOnline()) {
      this.setState({
        status: 'offline',
        message: 'Offline — only locally saved data is shown. Will sync when online.',
        lastSyncedAt: sync.lastSyncedAt ?? null,
      });
      return;
    }
    this.setState({
      status: 'idle',
      message: sync.lastSyncedAt ? `Last synced ${this.formatWhen(sync.lastSyncedAt)}` : 'Ready to sync',
      lastSyncedAt: sync.lastSyncedAt ?? null,
    });
  }

  async pushSync(_autoMerge = false): Promise<{ ok: boolean; skipped?: boolean; reason?: string; message?: string }> {
    return this.syncNow();
  }

  private async runSyncNow(quiet = false): Promise<{ ok: boolean; skipped?: boolean; reason?: string; message?: string }> {
    const sync = this.session.vault?.sync;
    if (!this.shouldSync(sync)) {
      this.setState({ status: 'idle', message: 'Phone only — Google sync is off' });
      return { ok: true, skipped: true, message: 'Google sync is off on this device.' };
    }
    if (!this.isOnline()) {
      this.setState({ status: 'offline', message: 'Offline — changes saved on this device' });
      return { ok: false, reason: 'OFFLINE', message: 'You are offline. Changes stay on this device.' };
    }
    const key = this.session.key;
    const localVault = this.session.vault;
    if (!key || !localVault) {
      return { ok: false, reason: 'LOCKED' };
    }
    const clientId = sync?.googleClientId?.trim();
    if (!clientId || !sync?.googleAccountEmail) {
      this.setState({ status: 'error', message: 'Connect Google account to enable sync' });
      return { ok: false, reason: 'NO_GOOGLE', message: 'Connect your Google account first.' };
    }

    if (!quiet) {
      this.setState({ status: 'syncing', message: 'Syncing items from both devices…', lastSyncedAt: sync.lastSyncedAt ?? null });
    }
    try {
      await this.google.ensureAccessToken(clientId);
      const layout = await this.vaultLayout(clientId);
      const localEnvelope = this.session.envelope ?? (await this.store.loadEnvelope());
      if (!localEnvelope) throw new Error('No vault in session');

      const remoteEnvelope = await this.drive.downloadVaultEnc(clientId, layout.rootId);
      let message = 'Synced. Both devices now have the same items.';
      let contentChanged = !remoteEnvelope;
      if (!remoteEnvelope) {
        await this.drive.uploadVaultEnc(clientId, layout.rootId, localEnvelope);
        message = 'Uploaded this device. Tap Sync on the other device.';
      } else {
        const { vault: remoteVault } = await openVaultWithKey(remoteEnvelope, key);
        const merged = mergeVaultData(localVault, remoteVault);
        const localSig = vaultCatalogSignature(localVault);
        const remoteSig = vaultCatalogSignature(remoteVault);
        const mergedSig = vaultCatalogSignature(merged);
        const localIds = new Set(localVault.items.map((item) => item.id));
        const remoteIds = new Set(remoteVault.items.map((item) => item.id));
        const fromOther = merged.items.filter((item) => !localIds.has(item.id)).length;
        const sent = merged.items.filter((item) => !remoteIds.has(item.id)).length;

        contentChanged = mergedSig !== localSig || mergedSig !== remoteSig;
        if (mergedSig !== localSig) {
          await this.vaultService().replaceVaultContents(merged);
        }
        if (mergedSig !== remoteSig) {
          const envelope = this.session.envelope;
          if (!envelope) throw new Error('No vault in session');
          await this.drive.uploadVaultEnc(clientId, layout.rootId, envelope);
        }

        const onAnotherProfile = merged.items.some(
          (item) => !localIds.has(item.id) && item.profileId !== localVault.activeProfileId,
        );
        if (fromOther > 0 && sent > 0) {
          message = `Synced. ${fromOther} item(s) added here, and ${sent} sent to the other device. Tap Sync there too.`;
        } else if (fromOther > 0) {
          message = `Synced. ${fromOther} item(s) added from the other device.`;
        } else if (sent > 0) {
          message = `Synced. ${sent} item(s) sent. Tap Sync on the other device to see them.`;
        } else if (mergedSig === localSig && mergedSig === remoteSig) {
          message = 'Already up to date.';
        } else if (mergedSig !== localSig) {
          message = 'Synced. Updates from the other device are now on this one.';
        }
        if (onAnotherProfile) message += ' Switch family member if it is not in this list.';
      }

      const filesMoved = await this.syncAttachmentBytes(clientId, layout.attachmentsId);
      if (contentChanged || filesMoved) {
        try {
          await this.pushItemExports(clientId, layout.rootId);
        } catch (e) {
          AppLogger.warn('SyncService.pushItemExports failed (vault.enc backup still saved)', e);
        }
        await this.vaultService().uploadRecoveryIfPossible();
        const syncedAt = nowIso();
        await this.vaultService().updateSyncAccount(
          { driveFolderId: layout.rootId, lastSyncedAt: syncedAt },
          { skipAudit: true, bookkeeping: true },
        );
        this.catalogVersion.update((version) => version + 1);
        this.setState({ status: 'ok', message, lastSyncedAt: syncedAt });
        AppLogger.info('Sync complete', { syncedAt, message });
        return { ok: true, message };
      }

      this.setState({
        status: 'ok',
        message: 'Already up to date.',
        lastSyncedAt: sync.lastSyncedAt ?? null,
      });
      return { ok: true, message: 'Already up to date.' };
    } catch (e) {
      AppLogger.error('SyncService.syncNow failed', e);
      this.setState({ status: 'error', message: 'Sync failed — your data is still safe on this device' });
      return { ok: false, reason: 'ERROR', message: 'Sync failed. Your data is safe on this device.' };
    }
  }

  async pullSync(force = false): Promise<{ ok: boolean; imported?: boolean; skipped?: boolean; reason?: string }> {
    const sync = this.session.vault?.sync;
    if (!this.shouldSync(sync)) {
      return { ok: true, skipped: true };
    }
    if (!this.isOnline()) {
      this.setState({ status: 'offline', message: 'Offline — cannot download from Google Drive' });
      return { ok: false, reason: 'OFFLINE' };
    }
    const key = this.session.key;
    if (!key) {
      return { ok: false, reason: 'LOCKED' };
    }
    const clientId = sync?.googleClientId?.trim();
    if (!clientId || !sync?.googleAccountEmail) {
      return { ok: false, reason: 'NO_GOOGLE' };
    }

    this.setState({ status: 'syncing', message: 'Downloading encrypted vault…', lastSyncedAt: sync.lastSyncedAt ?? null });
    try {
      await this.google.ensureAccessToken(clientId);
      const vaultRootId = await this.vaultRootId(clientId);
      const layout = await this.drive.layoutForRoot(clientId, vaultRootId);
      const remote = await this.drive.downloadVaultEnc(clientId, vaultRootId);
      if (!remote) {
        this.setState({ status: 'ok', message: 'No backup on Google Drive yet' });
        return { ok: true };
      }

      const local = await this.store.loadEnvelope();
      const localRev = this.session.vault?.meta.revision ?? (await this.settings.load()).vaultRevision ?? 0;
      const remoteRev = await readVaultRevision(key, remote);

      if (local && localRev > remoteRev && !force) {
        AppLogger.warn('SyncService.pullSync: conflict — local is newer');
        await this.drive.backupEnvelope(clientId, layout.backupsId, remote, `remote-${Date.now()}`);
        this.setState({
          status: 'conflict',
          message: 'This device has newer data. Push to upload, or force pull to replace local.',
        });
        return { ok: false, reason: 'CONFLICT' };
      }

      if (local && force) {
        await this.drive.backupEnvelope(clientId, layout.backupsId, local, `pre-pull-${Date.now()}`);
      }

      if (this.session.localPersistence) {
        await this.store.saveEnvelope(remote);
        await this.settings.save({ vaultRevision: remoteRev || (await this.settings.load()).vaultRevision });
      } else {
        const { vault: remoteVault } = await openVaultWithKey(remote, key);
        this.session.setSession({
          key,
          vault: remoteVault,
          envelope: remote,
          localPersistence: false,
        });
      }
      await this.pullAttachments(clientId, layout.attachmentsId);
      const syncedAt = nowIso();
      await this.vaultService().recordAudit({
        action: 'sync.pull',
        summary: force ? 'Downloaded from Google Drive (forced)' : 'Downloaded from Google Drive',
        meta: { at: syncedAt },
      });
      await this.vaultService().updateSyncAccount({ driveFolderId: vaultRootId, lastSyncedAt: syncedAt }, { skipAudit: true });
      this.setState({ status: 'ok', message: 'Downloaded — lock and unlock to load', lastSyncedAt: syncedAt });
      AppLogger.info('Sync pull complete', { force, syncedAt });
      return { ok: true, imported: true };
    } catch (e) {
      AppLogger.error('SyncService.pullSync failed', e);
      this.setState({ status: 'error', message: 'Download failed' });
      return { ok: false, reason: 'ERROR' };
    }
  }

  /** Upload files this device has and download files it is missing. Unchanged files stay put. */
  private async syncAttachmentBytes(clientId: string, folderId: string): Promise<boolean> {
    const remoteIds = new Set(await this.drive.listAttachmentIds(clientId, folderId));
    const localRecords = await this.db.attachmentListAll();
    let moved = false;
    for (const record of localRecords) {
      if (!record?.id || !record.iv || !record.ciphertext || remoteIds.has(record.id)) continue;
      await this.drive.uploadAttachmentEnc(clientId, folderId, record);
      moved = true;
    }
    for (const id of remoteIds) {
      const existing = await this.db.attachmentGet(id);
      if (existing?.iv && existing.ciphertext) continue;
      const record = await this.drive.downloadAttachmentEnc(clientId, folderId, id);
      if (record?.id && record.iv && record.ciphertext) {
        await this.db.attachmentPut(record);
        moved = true;
      }
    }
    return moved;
  }

  private async pushAttachments(clientId: string, folderId: string): Promise<void> {
    await this.syncAttachmentBytes(clientId, folderId);
  }

  /** Export each vault item into Category/Encrypted or Category/Plain on Drive. */
  private async pushItemExports(clientId: string, rootId: string): Promise<void> {
    const vault = this.session.vault;
    const key = this.session.key;
    if (!vault || !key) return;

    const profiles = vault.profiles || [];
    const hiddenBuiltinIds = vault.hiddenBuiltinCategoryIds || [];
    for (const item of vault.items) {
      await this.exportItemToDrive(clientId, rootId, item, vault.folders, profiles, key, hiddenBuiltinIds);
    }
  }

  private async exportItemToDrive(
    clientId: string,
    rootId: string,
    item: VaultItem,
    folders: Folder[],
    profiles: Profile[],
    key: CryptoKey,
    hiddenBuiltinIds: readonly string[] = [],
  ): Promise<void> {
    const encrypted = itemEncryptOnDrive(item);
    const mode = encrypted ? 'Encrypted' : 'Plain';
    const profileName = appProfileLabelForItem(item, profiles);
    const category = appCategoryLabelForItem(item, folders, hiddenBuiltinIds);
    const folderId = await this.drive.ensureAppItemPath(clientId, rootId, profileName, category, mode);
    const drivePath = describeAppDriveItemPath(item, folders, profiles, encrypted, hiddenBuiltinIds);
    const payload = {
      id: item.id,
      type: item.type,
      title: item.title,
      description: item.description || '',
      fields: item.fields,
      customFields: item.customFields,
      attachments: item.attachments,
      profileId: item.profileId,
      encryptOnDrive: encrypted,
      drivePath,
      updatedAt: item.updatedAt,
    };
    const fileName = driveItemFileName(item, encrypted);
    if (encrypted) {
      const { iv, ciphertext } = await encryptString(key, JSON.stringify(payload));
      await this.drive.uploadPlainJson(clientId, folderId, fileName, { v: 1, iv, ciphertext });
    } else {
      await this.drive.uploadPlainJson(clientId, folderId, fileName, payload);
    }

    const attachments = item.attachments || [];
    if (!attachments.length) return;

    const filesFolderId = await this.drive.ensureChildFolder(clientId, folderId, 'files');
    for (const meta of attachments) {
      const record = await this.db.attachmentGet(meta.id);
      if (!record?.iv || !record.ciphertext) continue;
      if (encrypted) {
        await this.drive.uploadAttachmentEnc(clientId, filesFolderId, record);
      } else {
        const bytes = await decryptBytes(key, record.iv, record.ciphertext);
        await this.drive.uploadPlainBytes(clientId, filesFolderId, meta.fileName, bytes, meta.mimeType);
      }
    }
  }

  async pullAttachmentsFromDrive(clientId: string, folderId: string): Promise<void> {
    await this.pullAttachments(clientId, folderId);
  }

  private async pullAttachments(clientId: string, folderId: string): Promise<void> {
    const ids = await this.drive.listAttachmentIds(clientId, folderId);
    for (const id of ids) {
      const record = await this.drive.downloadAttachmentEnc(clientId, folderId, id);
      if (record?.id && record.iv && record.ciphertext) {
        await this.db.attachmentPut(record);
      }
    }
  }

  private setState(partial: Partial<SyncStatus>): void {
    this.syncState.update((s) => ({ ...s, ...partial }));
  }

  private formatWhen(iso: string): string {
    try {
      return new Date(iso).toLocaleString();
    } catch {
      return iso;
    }
  }
}
