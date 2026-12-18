import { Injectable, Injector, inject, signal } from '@angular/core';
import { decryptBytes, encryptString } from '../crypto/aes';
import { openVaultWithKey, readVaultRevision, readVaultUpdatedAt } from '../crypto/vault-crypto';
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
import { remoteVaultIsNewer } from './sync-conflict.util';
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

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private onlineListener: (() => void) | null = null;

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

  /**
   * On login: compare local vs Google Drive by updatedAt timestamp (revision as tiebreaker).
   * Newer copy wins and is copied to the other side — works offline-first on phone.
   */
  async mergeOnLogin(): Promise<void> {
    const sync = this.session.vault?.sync;
    if (!this.shouldSync(sync) || !this.isOnline()) {
      this.refreshStatusMessage();
      return;
    }
    const key = this.session.key;
    const localVault = this.session.vault;
    const localEnvelope = this.session.envelope;
    if (!key || !localVault || !localEnvelope) {
      return;
    }

    const clientId = sync?.googleClientId?.trim();
    if (!clientId || !sync?.googleAccountEmail) {
      return;
    }

    this.setState({ status: 'syncing', message: 'Checking Google Drive for updates…', lastSyncedAt: sync.lastSyncedAt ?? null });
    try {
      await this.google.ensureAccessToken(clientId);
      const vaultRootId = await this.vaultRootId(clientId);
      const layout = await this.drive.layoutForRoot(clientId, vaultRootId);
      const remoteEnvelope = await this.drive.downloadVaultEnc(clientId, vaultRootId);

      if (!remoteEnvelope) {
        await this.pushSync(true);
        return;
      }

      const localUpdatedAt = localVault.meta.updatedAt || '';
      const localRevision = localVault.meta.revision ?? 0;
      const remoteUpdatedAt = await readVaultUpdatedAt(key, remoteEnvelope);
      const remoteRevision = await readVaultRevision(key, remoteEnvelope);
      const remoteWins = remoteVaultIsNewer(localUpdatedAt, localRevision, remoteUpdatedAt, remoteRevision);

      if (remoteWins) {
        const { vault: remoteVault } = await openVaultWithKey(remoteEnvelope, key);
        this.session.setSession({
          key,
          vault: remoteVault,
          envelope: remoteEnvelope,
          localPersistence: this.session.localPersistence,
        });
        if (this.session.localPersistence) {
          await this.store.saveEnvelope(remoteEnvelope);
        }
        await this.pullAttachments(clientId, layout.attachmentsId);
        const syncedAt = nowIso();
        await this.vaultService().updateSyncAccount({ driveFolderId: vaultRootId, lastSyncedAt: syncedAt }, { skipAudit: true });
        this.setState({
          status: 'ok',
          message: 'Synced from Google Drive (newer backup loaded)',
          lastSyncedAt: syncedAt,
        });
        AppLogger.info('Sync pull complete — remote vault loaded', { syncedAt });
        return;
      }

      await this.pushSync(true);
      await this.pullAttachments(clientId, layout.attachmentsId);
    } catch (e) {
      AppLogger.error('SyncService.mergeOnLogin failed', e);
      this.setState({ status: 'error', message: 'Sync on login failed — using data on this device' });
    }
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

  async pushSync(autoMerge = false): Promise<{ ok: boolean; skipped?: boolean; reason?: string }> {
    const sync = this.session.vault?.sync;
    if (!this.shouldSync(sync)) {
      this.setState({ status: 'idle', message: 'Phone only — Google sync is off' });
      return { ok: true, skipped: true };
    }
    if (!this.isOnline()) {
      this.setState({ status: 'offline', message: 'Offline — changes saved on this device' });
      return { ok: false, reason: 'OFFLINE' };
    }
    const key = this.session.key;
    if (!key) {
      return { ok: false, reason: 'LOCKED' };
    }
    const clientId = sync?.googleClientId?.trim();
    if (!clientId || !sync?.googleAccountEmail) {
      this.setState({ status: 'error', message: 'Connect Google account to enable sync' });
      return { ok: false, reason: 'NO_GOOGLE' };
    }

    this.setState({ status: 'syncing', message: 'Uploading encrypted backup…', lastSyncedAt: sync.lastSyncedAt ?? null });
    try {
      await this.google.ensureAccessToken(clientId);
      const layout = await this.vaultLayout(clientId);
      const envelope = this.session.envelope ?? (await this.store.loadEnvelope());
      if (!envelope) throw new Error('No vault in session');

      const remoteEnvelope = await this.drive.downloadVaultEnc(clientId, layout.rootId);
      const localUpdatedAt = this.session.vault?.meta.updatedAt ?? '';
      const localRevision = this.session.vault?.meta.revision ?? (await this.settings.load()).vaultRevision ?? 0;
      let remoteUpdatedAt = '';
      let remoteRevision = 0;
      if (remoteEnvelope) {
        remoteUpdatedAt = await readVaultUpdatedAt(key, remoteEnvelope);
        remoteRevision = await readVaultRevision(key, remoteEnvelope);
      }

      if (
        remoteEnvelope &&
        remoteVaultIsNewer(localUpdatedAt, localRevision, remoteUpdatedAt, remoteRevision)
      ) {
        if (autoMerge) {
          await this.mergeOnLogin();
          return { ok: true };
        }
        AppLogger.warn('SyncService.pushSync: conflict — remote is newer');
        await this.drive.backupEnvelope(clientId, layout.backupsId, envelope, `local-${Date.now()}`);
        this.setState({
          status: 'conflict',
          message: 'Google Drive has a newer vault. Pull to download, or push again to overwrite.',
          lastSyncedAt: sync.lastSyncedAt ?? null,
        });
        await this.vaultService().updateSyncAccount({ driveFolderId: layout.rootId }, { skipAudit: true });
        return { ok: false, reason: 'CONFLICT' };
      }

      await this.drive.uploadVaultEnc(clientId, layout.rootId, envelope);
      await this.pushAttachments(clientId, layout.attachmentsId);
      try {
        await this.pushItemExports(clientId, layout.rootId);
      } catch (e) {
        AppLogger.warn('SyncService.pushItemExports failed (vault.enc backup still saved)', e);
      }
      await this.vaultService().uploadRecoveryIfPossible();
      const syncedAt = nowIso();
      await this.vaultService().recordAudit({
        action: 'sync.push',
        summary: 'Backed up to Google Drive',
        meta: { at: syncedAt },
      });
      await this.vaultService().updateSyncAccount({ driveFolderId: layout.rootId, lastSyncedAt: syncedAt }, { skipAudit: true });
      this.setState({ status: 'ok', message: 'Synced to Google Drive — vault + category folders updated', lastSyncedAt: syncedAt });
      AppLogger.info('Sync push complete', { syncedAt });
      return { ok: true };
    } catch (e) {
      AppLogger.error('SyncService.pushSync failed', e);
      this.setState({ status: 'error', message: 'Sync failed — your data is still safe on this device' });
      return { ok: false, reason: 'ERROR' };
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

  private async pushAttachments(clientId: string, folderId: string): Promise<void> {
    const records = await this.db.attachmentListAll();
    for (const record of records) {
      if (record?.id && record.iv && record.ciphertext) {
        await this.drive.uploadAttachmentEnc(clientId, folderId, record);
      }
    }
  }

  /** Export each vault item into Category/Encrypted or Category/Plain on Drive. */
  private async pushItemExports(clientId: string, rootId: string): Promise<void> {
    const vault = this.session.vault;
    const key = this.session.key;
    if (!vault || !key) return;

    const profiles = vault.profiles || [];
    for (const item of vault.items) {
      await this.exportItemToDrive(clientId, rootId, item, vault.folders, profiles, key);
    }
  }

  private async exportItemToDrive(
    clientId: string,
    rootId: string,
    item: VaultItem,
    folders: Folder[],
    profiles: Profile[],
    key: CryptoKey,
  ): Promise<void> {
    const encrypted = itemEncryptOnDrive(item);
    const mode = encrypted ? 'Encrypted' : 'Plain';
    const profileName = appProfileLabelForItem(item, profiles);
    const category = appCategoryLabelForItem(item, folders);
    const folderId = await this.drive.ensureAppItemPath(clientId, rootId, profileName, category, mode);
    const drivePath = describeAppDriveItemPath(item, folders, profiles, encrypted);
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
