import { Injectable, Injector, inject } from '@angular/core';
import { openVault, openVaultWithKey, resealVault, sealVault } from '../crypto/vault-crypto';
import { generateRecoveryCode } from '../crypto/recovery-code';
import { isMasterRecoveryCode } from '../constants/master-recovery-code';
import { APP_NAME } from '../constants/app-name';
import { emptyFieldsForType } from '../items/item-registry';
import { Folder, Profile, VaultData, VaultItem, VaultSyncAccount, AppSettings, VaultEnvelope, AuditEntry } from '../models/vault.models';
import { SettingsService } from '../storage/settings.service';
import { VaultStoreService } from '../storage/vault-store.service';
import { DbService } from '../storage/db.service';
import { createId, nowIso } from '../utils/id';
import { appendAudit } from './audit.util';
import { assertSameProfile, folderIdsForProfile, isSharedFolder, profileAccessError } from './profile-access';
import { defaultProfilesAndFolders, ensureVaultShape } from './migrate';
import { SessionService } from './session.service';
import { SyncService } from '../sync/sync.service';
import { RecoveryService } from './recovery.service';
import { DriveApiService } from '../sync/drive-api.service';
import { GoogleAccountService } from '../auth/google-account.service';
import { unlockFailureCode } from '../auth/unlock-route.util';
import { vaultLoginError } from '../auth/vault-login.util';
import { wipedLastAccountCopy } from './delete-account.policy';
import { UserContextService } from './user-context.service';
import { UserRegistryApiService } from './user-registry-api.service';
import { UserRegistryRecord } from '../models/user-registry.models';
import { resolveGoogleClientId } from '../constants/google-oauth.config';
import { normalizeUsername, usernameError } from '../utils/username';
import { AppLogger } from './logger.util';

@Injectable({ providedIn: 'root' })
export class VaultService {
  private readonly store = inject(VaultStoreService);
  private readonly settings = inject(SettingsService);
  private readonly session = inject(SessionService);
  private readonly db = inject(DbService);
  private readonly injector = inject(Injector);
  private readonly users = inject(UserContextService);
  private readonly registry = inject(UserRegistryApiService);

  private recovery(): RecoveryService {
    return this.injector.get(RecoveryService);
  }

  private drive(): DriveApiService {
    return this.injector.get(DriveApiService);
  }

  private google(): GoogleAccountService {
    return this.injector.get(GoogleAccountService);
  }

  private syncService(): SyncService {
    return this.injector.get(SyncService);
  }

  vaultExists(): Promise<boolean> {
    return this.hasAnyVault();
  }

  async hasAnyVault(): Promise<boolean> {
    if (this.users.hasAnyUser()) {
      return true;
    }
    if (await this.store.hasLegacyVault()) {
      return true;
    }
    for (const username of this.users.getKnownUsernames()) {
      if (await this.store.hasVault(username)) {
        return true;
      }
    }
    return false;
  }

  async hasLocalVault(username: string): Promise<boolean> {
    return this.store.hasVault(normalizeUsername(username));
  }

  getActiveUsername(): string | null {
    return this.users.getActiveUsername();
  }

  getKnownUsernames(): string[] {
    return this.users.getKnownUsernames();
  }

  private useUserScope(username: string): void {
    const normalized = normalizeUsername(username);
    this.store.setUserScope(normalized);
    this.users.setActiveUsername(normalized);
    const persist = this.users.shouldPersistLocally(normalized);
    this.db.setEphemeralMode(!persist);
  }

  private driveScope(): string | undefined {
    return (
      this.session.vault?.meta.username?.trim().toLowerCase() ||
      this.users.getActiveUsername() ||
      undefined
    );
  }

  async registerUserOnServer(input: {
    username: string;
    password: string;
    recoveryCode: string;
    displayName?: string;
    recoveryEmail?: string;
    googleClientId?: string;
    driveFolderId?: string;
    driveAccountEmail?: string;
    googleIdentityEmail?: string;
  }): Promise<void> {
    try {
      await this.registry.registerUser({
        username: input.username,
        password: input.password,
        recoveryCode: input.recoveryCode,
        displayName: input.displayName,
        recoveryEmail: input.recoveryEmail,
        googleClientId: input.googleClientId,
        driveFolderId: input.driveFolderId,
        driveAccountEmail: input.driveAccountEmail,
        googleIdentityEmail: input.googleIdentityEmail,
      });
      this.users.rememberUsername(input.username);
    } catch (e) {
      AppLogger.warn('VaultService.registerUserOnServer: registry offline or failed', e);
      /* local vault still works if registry is offline */
    }
  }

  async syncUserRegistry(username: string, patch: {
    password?: string;
    recoveryCode?: string;
    recoveryEmail?: string;
    googleClientId?: string;
    driveFolderId?: string;
    driveAccountEmail?: string;
    googleIdentityEmail?: string;
    displayName?: string;
  }): Promise<void> {
    try {
      await this.registry.updateUser(username, patch);
    } catch {
      /* best effort */
    }
  }

  async lookupUserProfile(username: string) {
    return this.registry.lookupUser(username);
  }

  private defaultVault(ownerName?: string, username?: string): VaultData {
    const ts = nowIso();
    const { profiles, activeProfileId, folders } = defaultProfilesAndFolders(ts, ownerName);
    return {
      meta: { name: APP_NAME, username: username ? normalizeUsername(username) : undefined, createdAt: ts, updatedAt: ts, revision: 1 },
      profiles,
      activeProfileId,
      folders,
      collections: [],
      items: [],
      tags: [],
      auditLog: [],
      sync: { storageMode: 'device' },
    };
  }

  private async migrateLegacySyncSettings(vault: VaultData): Promise<void> {
    const raw = (await this.settings.load()) as unknown as Record<string, unknown>;
    const keys = [
      'storageMode',
      'googleClientId',
      'googleIdentityEmail',
      'googleIdentityId',
      'driveUsesSameGoogleAccount',
      'googleAccountEmail',
      'googleAccountId',
      'googleOnboardingComplete',
      'driveFolderId',
      'driveVerifiedAt',
      'lastSyncedAt',
    ] as const;
    let moved = false;
    ensureVaultShape(vault);
    for (const key of keys) {
      const value = raw[key];
      if (value !== undefined && value !== '' && value !== null && vault.sync![key] === undefined) {
        (vault.sync as Record<string, unknown>)[key] = value;
        moved = true;
      }
    }
    if (!moved) return;

    await this.settings.replace({
      theme: (raw['theme'] as AppSettings['theme']) || 'system',
      vaultRevision: Number(raw['vaultRevision'] || 0),
      installedAt: (raw['installedAt'] as string | null) ?? null,
    });
    await this.persist();
  }

  private shaped(): VaultData | null {
    const vault = this.session.vault;
    if (!vault) return null;
    ensureVaultShape(vault);
    return vault;
  }

  private async persist(opts?: { bump?: boolean; scheduleSync?: boolean }): Promise<void> {
    if (!this.session.isUnlocked() || !this.session.key || !this.session.vault || !this.session.envelope) {
      AppLogger.error('VaultService.persist: LOCKED');
      throw new Error('LOCKED');
    }
    ensureVaultShape(this.session.vault);
    if (opts?.bump !== false) {
      this.session.vault.meta.updatedAt = nowIso();
      this.session.vault.meta.revision = (this.session.vault.meta.revision || 0) + 1;
    }
    const envelope = await resealVault(this.session.key, this.session.envelope, this.session.vault);
    this.session.envelope = envelope;

    const username = this.session.vault.meta.username || this.users.getActiveUsername();
    if (this.session.localPersistence) {
      await this.store.saveEnvelope(envelope);
      await this.settings.save({ vaultRevision: this.session.vault.meta.revision });
    }
    if (opts?.scheduleSync !== false) this.syncService().scheduleAutoSync();
  }

  async createVault(username: string, password: string, ownerName?: string): Promise<{ vault: VaultData; recoveryCode: string }> {
    const nameErr = usernameError(username);
    if (nameErr) {
      AppLogger.error('VaultService.createVault: invalid username', { nameErr });
      throw new Error(nameErr);
    }
    const normalized = normalizeUsername(username);
    if (await this.store.hasVault(normalized)) {
      AppLogger.warn('VaultService.createVault: username already exists locally', { username: normalized });
      const err = new Error('USERNAME_LOCAL_EXISTS') as Error & { code?: string };
      err.code = 'USERNAME_LOCAL_EXISTS';
      throw err;
    }

    this.users.setLocalVaultPreference(normalized, true);
    this.useUserScope(normalized);
    const vault = this.defaultVault(ownerName, normalized);
    const recoveryCode = generateRecoveryCode();
    appendAudit(vault, { action: 'vault.create', summary: `${APP_NAME} created`, meta: { username: normalized } });
    const { envelope, key } = await sealVault(password, vault);
    await this.store.saveEnvelope(envelope);
    await this.recovery().saveRecoveryBundle(key, recoveryCode);
    await this.settings.save({ installedAt: nowIso(), vaultRevision: 1, recoveryEmail: undefined });
    this.session.setSession({ key, vault, envelope, localPersistence: true });
    this.users.rememberUsername(normalized);
    AppLogger.info('Vault created', { username: normalized });
    return { vault, recoveryCode };
  }

  async unlockVault(username: string, password: string): Promise<VaultData> {
    const nameErr = usernameError(username);
    if (nameErr) {
      AppLogger.error('VaultService.unlockVault: invalid username', { nameErr });
      throw vaultLoginError('USERNAME_INVALID');
    }

    const normalized = normalizeUsername(username);
    this.useUserScope(normalized);

    const offline = !this.syncService().isOnline();

    let envelope = await this.loadScopedEnvelope(normalized);
    if (envelope) {
      try {
        return await this.finishUnlockLocal(normalized, password, envelope);
      } catch (e) {
        const code = (e as Error & { code?: string }).code;
        if (code !== 'WRONG_PASSWORD') {
          throw e;
        }
      }
    }

    const failure = unlockFailureCode({
      hasLocalEnvelope: Boolean(envelope),
      localPasswordMatches: false,
      offline,
    });
    if (failure === 'WRONG_PASSWORD' || failure === 'OFFLINE_NO_LOCAL_VAULT') {
      throw vaultLoginError(failure);
    }

    const profile = await this.resolveRemoteProfile(normalized, password);
    throw vaultLoginError(failure || 'NO_LOCAL_VAULT', undefined, { profile });
  }

  /** Option A — save vault on this device and sync with Google Drive. */
  async provisionLocalVaultFromDrive(
    username: string,
    password: string,
    profile?: UserRegistryRecord,
  ): Promise<VaultData> {
    this.assertOnlineForDrive('OFFLINE_DRIVE_REQUIRED');
    return this.importFromDrive(normalizeUsername(username), password, profile, 'hybrid');
  }

  /** Option B — online-only session; no IndexedDB persistence on this device. */
  async loginOnlineOnly(username: string, password: string, profile?: UserRegistryRecord): Promise<VaultData> {
    this.assertOnlineForDrive('OFFLINE_DRIVE_REQUIRED');
    return this.importFromDrive(normalizeUsername(username), password, profile, 'drive');
  }

  private assertOnlineForDrive(code: 'OFFLINE_DRIVE_REQUIRED'): void {
    if (!this.syncService().isOnline()) {
      throw vaultLoginError(code);
    }
  }

  private async loadScopedEnvelope(username: string): Promise<VaultEnvelope | undefined> {
    let envelope = await this.store.loadEnvelope();
    if (!envelope) {
      await this.store.migrateLegacyToUser(username);
      envelope = await this.store.loadEnvelope();
    }
    return envelope;
  }

  /** Registry password check is optional — vault master password is verified on Drive or locally. */
  private async resolveRemoteProfile(
    username: string,
    password: string,
  ): Promise<UserRegistryRecord | undefined> {
    if (!this.syncService().isOnline()) {
      return undefined;
    }
    try {
      const auth = await this.registry.verifyLogin(username, password);
      if (auth.ok) return auth.profile;
    } catch {
      /* Registry password may differ from vault password — still load profile metadata. */
    }
    try {
      return await this.registry.lookupUser(username);
    } catch {
      return undefined;
    }
  }

  private async finishUnlockLocal(
    normalized: string,
    password: string,
    envelope: VaultEnvelope,
  ): Promise<VaultData> {
    let vault: VaultData;
    let key: CryptoKey;
    try {
      ({ vault, key } = await openVault(password, envelope));
    } catch (e) {
      AppLogger.error('VaultService.unlockVault: wrong password', e);
      throw vaultLoginError('WRONG_PASSWORD');
    }

    try {
      await this.registry.verifyLogin(normalized, password);
    } catch {
      /* Local vault is authoritative when it exists on this device. */
    }

    return this.completeUnlock(normalized, vault, key, envelope);
  }

  private async importFromDrive(
    normalized: string,
    password: string,
    profile: UserRegistryRecord | undefined,
    storageMode: 'hybrid' | 'drive',
  ): Promise<VaultData> {
    const localPersistence = storageMode !== 'drive';
    this.store.setUserScope(normalized);
    this.users.setActiveUsername(normalized);
    this.db.setEphemeralMode(!localPersistence);

    const clientId = resolveGoogleClientId(profile?.googleClientId);
    if (!clientId) throw vaultLoginError('NO_CLIENT_ID');

    let remote: Awaited<ReturnType<typeof this.loadVaultFromDrive>>;
    try {
      remote = await this.loadVaultFromDrive(normalized, password, clientId, profile);
    } catch (e) {
      this.users.clearLocalVaultPreference(normalized);
      throw e;
    }
    ensureVaultShape(remote.vault);
    if (!remote.vault.meta.username) {
      remote.vault.meta.username = normalized;
    }

    const signedInEmail = (await this.google().getAuthenticatedEmail()) || '';
    remote.vault.sync = {
      ...remote.vault.sync,
      storageMode,
      googleClientId: clientId,
      googleIdentityEmail:
        profile?.googleIdentityEmail || remote.vault.sync?.googleIdentityEmail || signedInEmail,
      googleAccountEmail:
        profile?.driveAccountEmail || remote.vault.sync?.googleAccountEmail || signedInEmail,
      driveFolderId: profile?.driveFolderId || remote.vault.sync?.driveFolderId || remote.layout.rootId,
      driveUsesSameGoogleAccount: remote.vault.sync?.driveUsesSameGoogleAccount ?? true,
      googleOnboardingComplete: true,
      lastSyncedAt: nowIso(),
    };

    this.session.setSession({
      key: remote.key,
      vault: remote.vault,
      envelope: remote.envelope,
      localPersistence,
    });

    if (localPersistence) {
      await this.store.saveEnvelope(remote.envelope);
      await this.settings.save({ installedAt: nowIso(), vaultRevision: remote.vault.meta.revision || 1 });
    }

    await this.syncService().pullAttachmentsFromDrive(clientId, remote.layout.attachmentsId);
    await this.migrateLegacySyncSettings(remote.vault);

    if (this.session.key && localPersistence) {
      await this.recovery().ensureMasterBackupRecord(this.session.key);
    }

    appendAudit(this.session.vault!, {
      action: localPersistence ? 'session.login.local-bootstrap' : 'session.login.online',
      summary: localPersistence
        ? 'Saved vault on this device from Google Drive'
        : 'Logged in online-only from Google Drive',
      meta: { username: normalized, storageMode },
    });
    await this.persist();
    this.users.setLocalVaultPreference(normalized, localPersistence);
    this.users.rememberUsername(normalized);
    await this.syncService().syncNow();
    AppLogger.info('Vault loaded from Drive', { username: normalized, storageMode });
    return this.session.vault!;
  }

  private async loadVaultFromDrive(
    username: string,
    password: string,
    clientId: string,
    profile?: UserRegistryRecord,
  ): Promise<{
    vault: VaultData;
    key: CryptoKey;
    envelope: VaultEnvelope;
    layout: Awaited<ReturnType<DriveApiService['ensureDriveLayout']>>;
  }> {
    await this.google().ensureAccessToken(clientId, {
      expectedEmails: this.expectedDriveEmails(profile),
    });
    const rootId = await this.drive().resolveVaultRootId(
      clientId,
      username,
      profile?.driveFolderId,
    );
    const layout = await this.drive().layoutForRoot(clientId, rootId);
    const envelope = await this.drive().downloadVaultEnc(clientId, rootId);
    if (!envelope) {
      throw vaultLoginError('NO_REMOTE_VAULT');
    }

    let vault: VaultData;
    let key: CryptoKey;
    try {
      ({ vault, key } = await openVault(password, envelope));
    } catch (e) {
      AppLogger.error('VaultService.loadVaultFromDrive: wrong password', e);
      throw vaultLoginError('WRONG_PASSWORD');
    }

    return { vault, key, envelope, layout };
  }

  private expectedDriveEmails(profile?: UserRegistryRecord): string[] {
    const emails = [profile?.driveAccountEmail, profile?.googleIdentityEmail].filter(Boolean) as string[];
    return [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@')))];
  }

  private async completeUnlock(
    normalized: string,
    vault: VaultData,
    key: CryptoKey,
    envelope: VaultEnvelope,
  ): Promise<VaultData> {
    ensureVaultShape(vault);
    if (!vault.meta.username) {
      vault.meta.username = normalized;
    }
    this.session.setSession({
      key,
      vault,
      envelope,
      localPersistence: this.users.shouldPersistLocally(normalized),
    });
    await this.migrateLegacySyncSettings(vault);
    if (this.session.key) {
      await this.recovery().ensureMasterBackupRecord(this.session.key);
      const recoveryEmail = (await this.settings.load()).recoveryEmail?.trim();
      if (recoveryEmail) {
        await this.recovery().ensureEmailRecoveryRecord(this.session.key, recoveryEmail);
      }
    }
    appendAudit(this.session.vault!, {
      action: 'session.unlock',
      summary: 'Logged in to app',
      meta: {
        username: normalized,
        ...this.profileAuditMeta(this.session.vault!, this.session.vault!.activeProfileId),
      },
    });
    await this.persist();
    await this.syncService().syncNow();
    AppLogger.info('Vault unlocked', { username: normalized, revision: this.session.vault?.meta.revision });
    return this.session.vault!;
  }

  async lockVault(reason: 'manual' | 'auto' = 'manual'): Promise<void> {
    if (this.session.isUnlocked() && this.session.vault) {
      appendAudit(this.session.vault, {
        action: reason === 'auto' ? 'session.lock.auto' : 'session.lock',
        summary: reason === 'auto' ? 'Auto-locked — logged out' : 'Logged out — vault locked',
        meta: {
          reason,
          ...this.profileAuditMeta(this.session.vault, this.session.vault.activeProfileId),
        },
      });
      try {
        await this.persist();
      } catch (e) {
        AppLogger.warn('VaultService.lockVault: persist failed before clear', e);
      }
    }
    this.session.clear();
    this.db.setEphemeralMode(false);
    AppLogger.info('Vault locked', { reason });
  }

  listAuditLog(): AuditEntry[] {
    const vault = this.getVault();
    if (!vault?.auditLog?.length) return [];
    return vault.auditLog.slice();
  }

  async recordAudit(input: {
    action: string;
    summary: string;
    meta?: Record<string, string | number | boolean>;
  }): Promise<void> {
    const vault = this.getVault();
    if (!vault) return;
    appendAudit(vault, input);
    await this.persist();
  }

  getVault(): VaultData | null {
    if (!this.session.isUnlocked()) return null;
    return this.shaped();
  }

  getActiveProfileId(): string | null {
    return this.getVault()?.activeProfileId ?? null;
  }

  private sanitizeFolderIds(folderIds: string[] | undefined, profileId: string): string[] {
    const allowed = folderIdsForProfile(this.getVault()!, profileId);
    return (folderIds || []).filter((id) => allowed.has(id));
  }

  private profileAuditMeta(vault: VaultData, profileId: string): { profileId: string; profile: string } {
    const profile = vault.profiles.find((p) => p.id === profileId);
    return { profileId, profile: profile?.name || 'Profile' };
  }

  assertAttachmentInActiveProfile(attachmentId: string): void {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    const pid = vault.activeProfileId;
    const owned = vault.items.some(
      (item) => item.profileId === pid && (item.attachments || []).some((a) => a.id === attachmentId),
    );
    if (!owned) throw profileAccessError();
  }

  listProfiles(): Profile[] {
    return this.getVault()?.profiles.slice() || [];
  }

  async setActiveProfile(profileId: string): Promise<void> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    const profile = vault.profiles.find((p) => p.id === profileId);
    if (!profile) throw new Error('UNKNOWN_PROFILE');
    vault.activeProfileId = profileId;
    appendAudit(vault, {
      action: 'profile.switch',
      summary: `Switched to profile “${profile.name}”`,
      meta: this.profileAuditMeta(vault, profileId),
    });
    await this.persist();
  }

  listFolders(): Folder[] {
    const vault = this.getVault();
    if (!vault) return [];
    const pid = vault.activeProfileId;
    return vault.folders.filter((f) => isSharedFolder(f) || f.profileId === pid);
  }

  async upsertFolder(input: { id?: string; name: string; shared?: boolean }): Promise<Folder> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    const ts = nowIso();
    const pid = vault.activeProfileId;
    let folder = input.id ? vault.folders.find((f) => f.id === input.id) : undefined;
    const creating = !folder;
    if (folder) {
      if (!isSharedFolder(folder)) {
        assertSameProfile(pid, folder.profileId);
      }
      folder.name = input.name.trim();
      folder.updatedAt = ts;
      if (input.shared !== undefined) {
        folder.profileId = input.shared ? '' : pid;
      }
    } else {
      folder = {
        id: input.id || createId('folder'),
        name: input.name.trim() || 'Folder',
        profileId: input.shared ? '' : pid,
        createdAt: ts,
      };
      vault.folders.push(folder);
    }
    appendAudit(vault, {
      action: creating ? 'folder.create' : 'folder.update',
      summary: creating ? `Folder created “${folder.name}”` : `Folder renamed “${folder.name}”`,
      meta: { folderId: folder.id, name: folder.name, ...this.profileAuditMeta(vault, pid) },
    });
    await this.persist();
    return folder;
  }

  async hideBuiltinCategory(typeId: string): Promise<void> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    const id = typeId.trim();
    if (!id || id === 'custom') return;
    const hidden = new Set(vault.hiddenBuiltinCategoryIds || []);
    if (hidden.has(id)) return;
    hidden.add(id);
    vault.hiddenBuiltinCategoryIds = [...hidden];
    appendAudit(vault, {
      action: 'folder.delete',
      summary: `Category removed “${id}”`,
      meta: { folderId: id, builtin: true },
    });
    await this.persist();
  }

  async deleteFolder(folderId: string): Promise<void> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    const folder = vault.folders.find((f) => f.id === folderId);
    if (!folder) throw new Error('UNKNOWN_FOLDER');
    if (!isSharedFolder(folder)) {
      assertSameProfile(vault.activeProfileId, folder.profileId);
    }
    const name = folder.name;
    vault.folders = vault.folders.filter((f) => f.id !== folderId);
    for (const item of vault.items) {
      if (!isSharedFolder(folder) && item.profileId !== folder.profileId) continue;
      item.folderIds = (item.folderIds || []).filter((fid) => fid !== folderId);
    }
    appendAudit(vault, {
      action: 'folder.delete',
      summary: `Folder deleted “${name}”`,
      meta: { folderId, name, ...this.profileAuditMeta(vault, folder.profileId) },
    });
    await this.persist();
  }

  listItems(opts: { folderId?: string } = {}): VaultItem[] {
    const vault = this.getVault();
    if (!vault) return [];
    const pid = vault.activeProfileId;
    return vault.items.filter((i) => {
      if (i.profileId !== pid) return false;
      if (opts.folderId && !(i.folderIds || []).includes(opts.folderId)) return false;
      return true;
    });
  }

  listAllItems(): VaultItem[] {
    const vault = this.getVault();
    if (!vault) return [];
    return vault.items.slice();
  }

  async upsertItem(input: Partial<VaultItem> & { type?: string; title?: string }): Promise<VaultItem> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    const ts = nowIso();
    const pid = vault.activeProfileId;
    const existing = input.id ? vault.items.find((i) => i.id === input.id) : undefined;
    const prevAttachments = existing?.attachments ? [...existing.attachments] : [];
    let item = existing;
    const creating = !item;

    if (item) {
      assertSameProfile(pid, item.profileId);
      const folderIds = this.sanitizeFolderIds(input.folderIds ?? item.folderIds, pid);
      Object.assign(item, {
        type: input.type ?? item.type,
        title: input.title ?? item.title,
        description: input.description ?? item.description,
        favorite: input.favorite ?? item.favorite,
        tags: input.tags ?? item.tags,
        profileId: pid,
        folderIds,
        fields: input.fields ?? item.fields,
        customFields: input.customFields ?? item.customFields,
        attachments: input.attachments ?? item.attachments,
        attachmentIds: (input.attachments ?? item.attachments ?? []).map((a) => a.id),
        encryptOnDrive: input.encryptOnDrive ?? item.encryptOnDrive ?? true,
        updatedAt: ts,
      });
    } else {
      const folderIds = this.sanitizeFolderIds(input.folderIds, pid);
      item = {
        id: input.id || createId('item'),
        type: input.type || 'password',
        title: input.title || 'Untitled',
        description: input.description || '',
        favorite: Boolean(input.favorite),
        tags: input.tags || [],
        profileId: pid,
        folderIds,
        collectionIds: folderIds,
        fields: input.fields || emptyFieldsForType(input.type || 'password'),
        customFields: input.customFields || [],
        attachments: input.attachments || [],
        attachmentIds: (input.attachments || []).map((a) => a.id),
        encryptOnDrive: input.encryptOnDrive ?? true,
        createdAt: ts,
        updatedAt: ts,
      };
      vault.items.push(item);
    }

    const fileNames = (item.attachments || []).map((a) => a.fileName).join(', ');
    appendAudit(vault, {
      action: creating ? 'item.create' : 'item.update',
      summary: creating ? `Added “${item.title}”` : `Updated “${item.title}”`,
      meta: {
        itemId: item.id,
        title: item.title,
        type: item.type,
        ...this.profileAuditMeta(vault, pid),
        ...(fileNames ? { files: fileNames } : {}),
      },
    });

    if (!creating) {
      const newIds = new Set((item.attachments || []).map((a) => a.id));
      const oldIds = new Set(prevAttachments.map((a) => a.id));
      for (const att of item.attachments || []) {
        if (!oldIds.has(att.id)) {
          appendAudit(vault, {
            action: 'attachment.add',
            summary: `File added “${att.fileName}” to “${item.title}”`,
            meta: {
              itemId: item.id,
              title: item.title,
              fileName: att.fileName,
              fileSize: att.size,
              mimeType: att.mimeType,
              ...this.profileAuditMeta(vault, pid),
            },
          });
        }
      }
      for (const att of prevAttachments) {
        if (!newIds.has(att.id)) {
          appendAudit(vault, {
            action: 'attachment.remove',
            summary: `File removed “${att.fileName}” from “${item.title}”`,
            meta: {
              itemId: item.id,
              title: item.title,
              fileName: att.fileName,
              ...this.profileAuditMeta(vault, pid),
            },
          });
        }
      }
    } else if (item.attachments?.length) {
      for (const att of item.attachments) {
        appendAudit(vault, {
          action: 'attachment.add',
          summary: `File added “${att.fileName}” to “${item.title}”`,
          meta: {
            itemId: item.id,
            title: item.title,
            fileName: att.fileName,
            fileSize: att.size,
            mimeType: att.mimeType,
            ...this.profileAuditMeta(vault, pid),
          },
        });
      }
    }

    await this.persist();
    return item;
  }

  async deleteItem(id: string): Promise<void> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    const item = vault.items.find((i) => i.id === id);
    if (!item) throw new Error('UNKNOWN_ITEM');
    assertSameProfile(vault.activeProfileId, item.profileId);
    const title = item.title;
    const files = (item.attachments || []).map((a) => a.fileName).join(', ');
    vault.items = vault.items.filter((i) => i.id !== id);
    appendAudit(vault, {
      action: 'item.delete',
      summary: `Deleted “${title}”`,
      meta: {
        itemId: id,
        title,
        type: item.type,
        fileCount: item.attachments?.length || 0,
        ...this.profileAuditMeta(vault, item.profileId),
        ...(files ? { files } : {}),
      },
    });
    await this.persist();
  }

  getSyncAccount(): VaultSyncAccount {
    const vault = this.getVault();
    return vault?.sync ? { ...vault.sync } : {};
  }

  async updateSyncAccount(
    partial: Partial<VaultSyncAccount>,
    opts?: { skipAudit?: boolean; bookkeeping?: boolean },
  ): Promise<VaultSyncAccount> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    ensureVaultShape(vault);
    vault.sync = { ...vault.sync, ...partial };
    if (!opts?.skipAudit) {
      appendAudit(vault, { action: 'sync.update', summary: 'Sync settings updated' });
    }
    await this.persist(opts?.bookkeeping ? { bump: false, scheduleSync: false } : undefined);
    return { ...vault.sync };
  }

  /** Replace the open vault with a merged copy and save it without starting another sync. */
  async replaceVaultContents(next: VaultData): Promise<void> {
    if (!this.session.isUnlocked() || !this.session.key || !this.session.envelope) throw new Error('LOCKED');
    ensureVaultShape(next);
    this.session.vault = next;
    await this.persist({ scheduleSync: false });
  }

  async clearGoogleAccount(): Promise<void> {
    await this.updateSyncAccount({
      googleIdentityEmail: '',
      googleIdentityId: '',
      googleAccountEmail: '',
      googleAccountId: '',
      driveFolderId: '',
      driveVerifiedAt: null,
      lastSyncedAt: null,
      googleOnboardingComplete: false,
    });
  }

  recoveryGoogleId(sync?: VaultSyncAccount | null): string {
    const s = sync ?? this.getSyncAccount();
    return (s.googleIdentityId || s.googleAccountId || '').trim();
  }

  /** Where this account's data currently lives. */
  accountDataLocations(): { hasLocal: boolean; hasDrive: boolean } {
    const sync = this.getSyncAccount();
    const mode = sync.storageMode || 'device';
    const hasDrive =
      mode === 'drive' ||
      mode === 'hybrid' ||
      Boolean(sync.driveFolderId?.trim() || sync.googleAccountEmail?.trim());
    const hasLocal = mode !== 'drive' && this.session.localPersistence;
    return { hasLocal, hasDrive };
  }

  /**
   * Delete this account's local vault, Google Drive tree, or both.
   * The registry username is removed when the delete wipes the last remaining copy
   * (Drive-only, local-only, or both copies of a hybrid account).
   */
  async deleteAccountData(input: {
    username: string;
    password: string;
    deleteLocal: boolean;
    deleteDrive: boolean;
  }): Promise<{
    localDeleted: boolean;
    driveDeleted: boolean;
    usernameRemoved: boolean;
    message: string;
  }> {
    if (!input.deleteLocal && !input.deleteDrive) {
      throw Object.assign(new Error('Choose local storage, Google Drive, or both.'), { code: 'NOTHING_SELECTED' });
    }

    await this.verifyMasterPassword(input.password);
    const username = normalizeUsername(input.username || this.getVault()?.meta.username || '');
    if (!username) throw Object.assign(new Error('LOCKED'), { code: 'LOCKED' });
    const locations = this.accountDataLocations();

    let driveDeleted = false;
    if (input.deleteDrive) {
      if (!this.syncService().isOnline()) {
        throw Object.assign(new Error('OFFLINE'), { code: 'OFFLINE' });
      }
      const sync = this.getSyncAccount();
      const clientId = resolveGoogleClientId(sync.googleClientId);
      if (!clientId) throw vaultLoginError('NO_CLIENT_ID');
      const expected = [sync.googleAccountEmail, sync.googleIdentityEmail].filter(Boolean) as string[];
      await this.google().ensureAccessToken(clientId, {
        selectAccount: true,
        expectedEmails: expected,
      });
      await this.drive().deleteUserDriveData(clientId, username, sync.driveFolderId);
      driveDeleted = true;
      if (!input.deleteLocal && this.session.vault) {
        await this.updateSyncAccount(
          { driveFolderId: '', driveVerifiedAt: null, lastSyncedAt: null },
          { skipAudit: true },
        );
      }
    }

    let localDeleted = false;
    if (input.deleteLocal) {
      try {
        await this.db.deleteUserDatabase(username);
        this.session.clear();
        this.google().clearAuth();
        this.db.setEphemeralMode(false);
        localDeleted = true;
      } catch (e) {
        if (!driveDeleted) throw e;
        AppLogger.error('VaultService.deleteAccountData: local delete failed after Drive delete', e);
        return {
          localDeleted: false,
          driveDeleted: true,
          usernameRemoved: false,
          message:
            'Google Drive data was deleted, but data on this device could not be removed. Close other tabs of this app and try local delete again. The username was kept.',
        };
      }
    }

    const wipedLastCopy = wipedLastAccountCopy({
      hasLocal: locations.hasLocal,
      hasDrive: locations.hasDrive,
      localDeleted,
      driveDeleted,
    });

    let usernameRemoved = false;
    let registryNote = '';
    if (wipedLastCopy) {
      try {
        await this.registry.deleteUser(username, input.password);
        this.users.forgetUsername(username);
        if (this.session.isUnlocked()) {
          this.session.clear();
          this.google().clearAuth();
        }
        usernameRemoved = true;
      } catch (e) {
        const code = (e as Error & { code?: string }).code;
        AppLogger.warn('VaultService.deleteAccountData: registry username not removed', e);
        registryNote =
          code === 'AUTH_FAILED'
            ? ' Data was deleted, but the registry password did not match, so the username is still registered.'
            : ' Data was deleted, but the username is still in the registry because the recovery API was unavailable.';
      }
    }

    const parts: string[] = [];
    if (localDeleted) parts.push('local vault');
    if (driveDeleted) parts.push('Google Drive folder');
    let message = parts.length ? `Deleted ${parts.join(' and ')}.` : 'Nothing was deleted.';
    if (usernameRemoved) message += ' Username removed from the registry.';
    else message += registryNote;

    return { localDeleted, driveDeleted, usernameRemoved, message };
  }

  async verifyMasterPassword(password: string): Promise<void> {
    if (!this.session.envelope) {
      AppLogger.error('VaultService.verifyMasterPassword: LOCKED');
      throw new Error('LOCKED');
    }
    try {
      await openVault(password, this.session.envelope);
    } catch (e) {
      AppLogger.error('VaultService.verifyMasterPassword: WRONG_PASSWORD', e);
      const err = new Error('WRONG_PASSWORD') as Error & { code?: string };
      err.code = 'WRONG_PASSWORD';
      throw err;
    }
  }

  async completeDeviceOnlyOnboarding(input: {
    masterPassword: string;
    recoveryCode: string;
  }): Promise<void> {
    await this.verifyMasterPassword(input.masterPassword);

    await this.updateSyncAccount({
      storageMode: 'device',
      googleOnboardingComplete: true,
    });

    appendAudit(this.session.vault!, {
      action: 'vault.setup.complete',
      summary: 'Vault setup complete (this device only)',
    });
    appendAudit(this.session.vault!, { action: 'session.login', summary: 'Logged in to app — setup complete' });
    await this.persist();

    const username = this.session.vault?.meta.username || this.users.getActiveUsername();
    if (username) {
      await this.registerUserOnServer({
        username,
        password: input.masterPassword,
        recoveryCode: input.recoveryCode,
        displayName: this.getSelfProfile()?.name,
      });
    }
    AppLogger.info('Device-only onboarding complete', { username });
  }

  async completeGoogleOnboarding(input: {
    masterPassword: string;
    recoveryCode: string;
    googleClientId: string;
    identityEmail: string;
    identityId: string;
    driveUsesSameAccount: boolean;
    driveEmail?: string;
    driveId?: string;
    syncToDrive?: boolean;
    saveOnPhone?: boolean;
    driveFolderId?: string;
    driveVerifiedAt?: string | null;
  }): Promise<void> {
    await this.verifyMasterPassword(input.masterPassword);
    const clientId = input.googleClientId.trim();
    if (!clientId) {
      AppLogger.error('VaultService.completeGoogleOnboarding: NO_CLIENT_ID');
      throw new Error('NO_CLIENT_ID');
    }
    if (!input.identityEmail || !input.identityId) {
      AppLogger.error('VaultService.completeGoogleOnboarding: NO_GOOGLE_IDENTITY');
      throw new Error('NO_GOOGLE_IDENTITY');
    }

    const driveEmail = input.driveUsesSameAccount ? input.identityEmail : input.driveEmail;
    const driveId = input.driveUsesSameAccount ? input.identityId : input.driveId;
    if (!driveEmail || !driveId) {
      AppLogger.error('VaultService.completeGoogleOnboarding: NO_DRIVE_ACCOUNT');
      throw new Error('NO_DRIVE_ACCOUNT');
    }
    const syncToDrive = input.syncToDrive !== false;

    await this.settings.save({ googleClientId: clientId, recoveryEmail: input.identityEmail.trim().toLowerCase() });
    await this.updateSyncAccount({
      googleClientId: clientId,
      googleIdentityEmail: input.identityEmail,
      googleIdentityId: input.identityId,
      driveUsesSameGoogleAccount: input.driveUsesSameAccount,
      googleAccountEmail: driveEmail,
      googleAccountId: driveId,
      storageMode: syncToDrive ? 'hybrid' : 'device',
      googleOnboardingComplete: true,
      driveFolderId: input.driveFolderId || '',
      driveVerifiedAt: input.driveVerifiedAt ?? (input.driveFolderId ? nowIso() : null),
    });

    appendAudit(this.session.vault!, {
      action: 'sync.google.onboard',
      summary: input.driveUsesSameAccount
        ? 'Google account linked for identity and Drive backup'
        : 'Google identity and separate Drive account linked',
    });
    appendAudit(this.session.vault!, { action: 'session.login', summary: 'Logged in to app — setup complete' });
    if (this.session.key) {
      await this.recovery().ensureEmailRecoveryRecord(this.session.key, input.identityEmail);
    }
    await this.persist();
    await this.uploadRecoveryIfPossible();

    const username = this.session.vault?.meta.username || this.users.getActiveUsername();
    let driveFolderId = input.driveFolderId || '';
    if (syncToDrive && !driveFolderId) {
      void this.syncService().pushSync(true);
      try {
        const layout = await this.drive().ensureDriveLayout(clientId, this.driveScope());
        driveFolderId = layout.rootId;
      } catch (e) {
        AppLogger.warn('VaultService.completeGoogleOnboarding: Drive layout failed (best effort)', e);
      }
    }

    if (username) {
      await this.registerUserOnServer({
        username,
        password: input.masterPassword,
        recoveryCode: input.recoveryCode,
        displayName: this.getSelfProfile()?.name,
        recoveryEmail: input.identityEmail,
        googleIdentityEmail: input.identityEmail,
        googleClientId: clientId,
        driveFolderId,
        driveAccountEmail: driveEmail,
      });
    }
    AppLogger.info('Google onboarding complete', { username, driveFolderId, syncToDrive });
  }

  prepareRecoveryForUser(username: string): void {
    this.useUserScope(username);
  }

  async upsertProfile(input: { id?: string; name: string; relationship?: string }): Promise<Profile> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    const ts = nowIso();
    let profile = input.id ? vault.profiles.find((p) => p.id === input.id) : undefined;
    const creating = !profile;
    if (profile) {
      profile.name = input.name.trim();
      profile.relationship = input.relationship || profile.relationship;
      profile.updatedAt = ts;
    } else {
      profile = {
        id: input.id || createId('prof'),
        name: input.name.trim() || 'Profile',
        relationship: input.relationship || 'other',
        color: '#5c5a55',
        createdAt: ts,
      };
      vault.profiles.push(profile);
    }
    appendAudit(vault, {
      action: creating ? 'profile.create' : 'profile.update',
      summary: creating ? `Profile added “${profile.name}”` : `Profile updated “${profile.name}”`,
      meta: this.profileAuditMeta(vault, profile.id),
    });
    await this.persist();
    return profile;
  }

  async deleteProfile(profileId: string): Promise<void> {
    const vault = this.getVault();
    if (!vault) throw new Error('LOCKED');
    if (vault.profiles.length <= 1) throw new Error('LAST_PROFILE');
    if (profileId === vault.activeProfileId) throw new Error('ACTIVE_PROFILE');
    const profile = vault.profiles.find((p) => p.id === profileId);
    const name = profile?.name || 'Profile';
    vault.profiles = vault.profiles.filter((p) => p.id !== profileId);
    vault.folders = vault.folders.filter((f) => f.profileId !== profileId);
    vault.items = vault.items.filter((i) => i.profileId !== profileId);
    if (vault.activeProfileId === profileId) {
      vault.activeProfileId = vault.profiles[0].id;
    }
    appendAudit(vault, {
      action: 'profile.delete',
      summary: `Profile deleted “${name}”`,
      meta: { ...this.profileAuditMeta(vault, profileId), name },
    });
    await this.persist();
  }

  getSelfProfile(): Profile | null {
    const vault = this.getVault();
    if (!vault) return null;
    return vault.profiles.find((p) => p.id === 'prof_me' || p.relationship === 'self') || null;
  }

  async updateOwnerName(name: string): Promise<Profile> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('NAME_REQUIRED');
    const self = this.getSelfProfile();
    if (!self) throw new Error('NO_OWNER');
    return this.upsertProfile({ id: self.id, name: trimmed, relationship: 'self' });
  }

  async syncRecoveryEmail(email: string): Promise<void> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return;
    await this.settings.save({ recoveryEmail: normalized });
    if (this.session.isUnlocked() && this.session.key) {
      await this.recovery().ensureEmailRecoveryRecord(this.session.key, normalized);
      await this.uploadRecoveryIfPossible();
    }
  }

  /**
   * Reset master password using vault-recovery.enc on Google Drive.
   * Requires the same Google account that was linked while logged in.
   */
  async resetMasterPasswordViaGoogle(input: {
    clientId: string;
    googleAccountId: string;
    googleAccountEmail: string;
    newPassword: string;
  }): Promise<void> {
    const clientId = input.clientId.trim();
    if (!clientId) {
      AppLogger.error('VaultService.resetMasterPasswordViaGoogle: NO_CLIENT_ID');
      throw new Error('NO_CLIENT_ID');
    }
    if (!input.newPassword || input.newPassword.length < 8) throw new Error('PASSWORD_TOO_SHORT');

    await this.google().ensureAccessToken(clientId);
    const layout = await this.drive().ensureDriveLayout(clientId, this.driveScope());
    const vaultKey = await this.recovery().unlockVaultKeyFromGoogleRecovery(clientId, input.googleAccountId, layout.rootId);

    let envelope: VaultEnvelope | null = await this.drive().downloadVaultEnc(clientId, layout.rootId);
    if (!envelope) {
      envelope = (await this.store.loadEnvelope()) ?? null;
    }
    if (!envelope) {
      const err = new Error('NO_VAULT') as Error & { code?: string };
      err.code = 'NO_VAULT';
      throw err;
    }

    const { vault: peek } = await openVaultWithKey(envelope, vaultKey);
    const storageMode =
      peek.sync?.storageMode && peek.sync.storageMode !== 'device' ? peek.sync.storageMode : 'hybrid';

    await this.applyMasterPasswordReset({
      envelope,
      vaultKey,
      newPassword: input.newPassword,
      auditSummary: 'Master password reset via Google Drive recovery',
      syncPatch: {
        storageMode,
        googleClientId: clientId,
        googleIdentityEmail: peek.sync?.googleIdentityEmail || input.googleAccountEmail,
        googleIdentityId: peek.sync?.googleIdentityId || peek.sync?.googleAccountId || input.googleAccountId,
        googleAccountId: peek.sync?.googleAccountId || input.googleAccountId,
        googleAccountEmail: peek.sync?.googleAccountEmail || input.googleAccountEmail,
        driveUsesSameGoogleAccount: peek.sync?.driveUsesSameGoogleAccount,
        googleOnboardingComplete: true,
        driveFolderId: layout.rootId,
        lastSyncedAt: nowIso(),
      },
      googleAccountId: peek.sync?.googleIdentityId || peek.sync?.googleAccountId || input.googleAccountId,
      clientId,
      driveRootId: layout.rootId,
    });
    AppLogger.info('Password reset via Google complete');
  }

  async resetMasterPasswordViaEmail(email: string, newPassword: string): Promise<void> {
    const normalized = email.trim().toLowerCase();
    if (!normalized || !normalized.includes('@')) throw new Error('EMAIL_REQUIRED');
    if (!newPassword || newPassword.length < 8) throw new Error('PASSWORD_TOO_SHORT');

    const settings = await this.settings.load();
    const clientId = settings.googleClientId?.trim();

    let emailRecord = (await this.recovery().loadBundle())?.emailRecord ?? null;
    if (!emailRecord && clientId) {
      try {
        await this.google().ensureAccessToken(clientId);
        const layout = await this.drive().ensureDriveLayout(clientId, this.driveScope());
        emailRecord = await this.recovery().downloadEmailRecoveryFromDrive(clientId, layout.rootId);
      } catch {
        /* local only */
      }
    }

    const vaultKey = await this.recovery().unlockVaultKeyFromEmail(normalized, emailRecord);

    let envelope: VaultEnvelope | null = (await this.store.loadEnvelope()) ?? null;
    if (!envelope && clientId) {
      try {
        await this.google().ensureAccessToken(clientId);
        const layout = await this.drive().ensureDriveLayout(clientId, this.driveScope());
        envelope = await this.drive().downloadVaultEnc(clientId, layout.rootId);
      } catch {
        /* fall through */
      }
    }
    if (!envelope) {
      const err = new Error('NO_VAULT') as Error & { code?: string };
      err.code = 'NO_VAULT';
      throw err;
    }

    await this.applyMasterPasswordReset({
      envelope,
      vaultKey,
      newPassword,
      auditSummary: 'Master password reset via email recovery PIN',
    });
    AppLogger.info('Password reset via email complete');
  }

  async resetMasterPasswordViaCode(recoveryCode: string, newPassword: string): Promise<void> {
    if (!recoveryCode.trim()) throw new Error('CODE_REQUIRED');
    if (!newPassword || newPassword.length < 8) throw new Error('PASSWORD_TOO_SHORT');

    const useMaster = isMasterRecoveryCode(recoveryCode);
    const settings = await this.settings.load();
    const clientId = settings.googleClientId?.trim();

    let envelope: VaultEnvelope | null = (await this.store.loadEnvelope()) ?? null;
    if (!envelope && clientId) {
      try {
        await this.google().ensureAccessToken(clientId);
        const layout = await this.drive().ensureDriveLayout(clientId, this.driveScope());
        envelope = await this.drive().downloadVaultEnc(clientId, layout.rootId);
      } catch {
        /* fall through */
      }
    }
    if (!envelope) {
      const err = new Error('NO_VAULT') as Error & { code?: string };
      err.code = 'NO_VAULT';
      throw err;
    }

    let vaultKey: CryptoKey;
    if (useMaster) {
      if (envelope.masterRecovery) {
        vaultKey = await this.recovery().unlockVaultKeyFromEnvelopeMaster(envelope);
      } else {
        let masterCodeRecord = (await this.recovery().loadBundle())?.masterCodeRecord ?? null;
        if (!masterCodeRecord && clientId) {
          try {
            await this.google().ensureAccessToken(clientId);
            const layout = await this.drive().ensureDriveLayout(clientId, this.driveScope());
            masterCodeRecord = await this.recovery().downloadMasterCodeRecoveryFromDrive(clientId, layout.rootId);
          } catch {
            /* local only */
          }
        }
        vaultKey = await this.recovery().unlockVaultKeyFromMasterCode(masterCodeRecord);
      }
    } else {
      let codeRecord = (await this.recovery().loadBundle())?.codeRecord ?? null;
      if (!codeRecord && clientId) {
        try {
          await this.google().ensureAccessToken(clientId);
          const layout = await this.drive().ensureDriveLayout(clientId, this.driveScope());
          codeRecord = await this.recovery().downloadCodeRecoveryFromDrive(clientId, layout.rootId);
        } catch {
          /* local only */
        }
      }
      vaultKey = await this.recovery().unlockVaultKeyFromCode(recoveryCode, codeRecord);
    }

    await this.applyMasterPasswordReset({
      envelope,
      vaultKey,
      newPassword,
      auditSummary: useMaster
        ? 'Master password reset via universal backup recovery code'
        : 'Master password reset via recovery code',
      recoveryCode: useMaster ? undefined : recoveryCode,
    });
    AppLogger.info('Password reset via recovery code complete', { useMaster });
  }

  async regenerateRecoveryCode(currentPassword: string): Promise<string> {
    if (!this.session.isUnlocked() || !this.session.envelope || !this.session.key) {
      throw new Error('LOCKED');
    }
    try {
      await openVault(currentPassword, this.session.envelope);
    } catch {
      const err = new Error('WRONG_PASSWORD') as Error & { code?: string };
      err.code = 'WRONG_PASSWORD';
      throw err;
    }
    const recoveryCode = generateRecoveryCode();
    await this.recovery().saveRecoveryBundle(this.session.key, recoveryCode);
    await this.uploadRecoveryIfPossible();
    appendAudit(this.session.vault!, {
      action: 'vault.recovery.regenerate',
      summary: 'Recovery code regenerated',
    });
    await this.persist();
    return recoveryCode;
  }

  hasCodeRecovery(): Promise<boolean> {
    return this.recovery().hasCodeRecovery();
  }

  private async applyMasterPasswordReset(input: {
    envelope: VaultEnvelope;
    vaultKey: CryptoKey;
    newPassword: string;
    auditSummary: string;
    recoveryCode?: string;
    syncPatch?: Partial<VaultSyncAccount>;
    googleAccountId?: string;
    clientId?: string;
    driveRootId?: string;
  }): Promise<void> {
    const { vault } = await openVaultWithKey(input.envelope, input.vaultKey);
    ensureVaultShape(vault);
    appendAudit(vault, { action: 'vault.password.reset', summary: input.auditSummary });

    if (input.syncPatch) {
      vault.sync = { ...vault.sync, ...input.syncPatch };
    }

    const { envelope: nextEnvelope, key: nextKey } = await sealVault(input.newPassword, vault);
    await this.store.saveEnvelope(nextEnvelope);

    if (input.clientId && input.driveRootId) {
      await this.drive().uploadVaultEnc(input.clientId, input.driveRootId, nextEnvelope);
      if (input.googleAccountId) {
        await this.recovery().uploadGoogleRecovery(input.clientId, input.driveRootId, nextKey, input.googleAccountId);
      }
      await this.recovery().uploadCodeRecoveryToDrive(input.clientId, input.driveRootId);
    }

    if (input.recoveryCode) {
      await this.recovery().saveRecoveryBundle(nextKey, input.recoveryCode);
    } else {
      await this.recovery().refreshRecoveryBundle(nextKey);
      await this.recovery().ensureMasterBackupRecord(nextKey);
    }

    this.session.setSession({ key: nextKey, vault, envelope: nextEnvelope });
    const settings = await this.settings.load();
    await this.settings.save({
      googleClientId: input.clientId || settings.googleClientId,
      vaultRevision: vault.meta.revision,
      installedAt: settings.installedAt,
    });
    await this.syncService().syncNow();

    const username = vault.meta.username || this.users.getActiveUsername();
    if (username) {
      await this.syncUserRegistry(username, {
        password: input.newPassword,
        recoveryCode: input.recoveryCode,
        googleClientId: input.clientId,
        driveFolderId: input.driveRootId,
      });
    }
  }

  async uploadRecoveryIfPossible(): Promise<void> {
    if (!this.session.isUnlocked() || !this.session.key) return;
    const sync = this.session.vault?.sync;
    const clientId = sync?.googleClientId?.trim();
    const googleAccountId = this.recoveryGoogleId(sync);
    if (!clientId || !googleAccountId || !sync?.googleAccountEmail) return;
    if (sync.storageMode !== 'hybrid' && sync.storageMode !== 'drive') return;

    try {
      await this.google().ensureAccessToken(clientId);
      const layout = await this.drive().ensureDriveLayout(clientId, this.driveScope());
      await this.recovery().uploadGoogleRecovery(clientId, layout.rootId, this.session.key, googleAccountId);
      await this.recovery().uploadCodeRecoveryToDrive(clientId, layout.rootId);
    } catch {
      // Recovery upload is best-effort; vault sync still works without it.
    }
  }

  async changeMasterPassword(currentPassword: string, newPassword: string): Promise<void> {
    if (!this.session.isUnlocked() || !this.session.vault || !this.session.envelope) {
      throw new Error('LOCKED');
    }
    if (!newPassword || newPassword.length < 8) throw new Error('PASSWORD_TOO_SHORT');
    try {
      await openVault(currentPassword, this.session.envelope);
    } catch {
      const err = new Error('WRONG_PASSWORD') as Error & { code?: string };
      err.code = 'WRONG_PASSWORD';
      throw err;
    }
    const vault = this.session.vault;
    appendAudit(vault, { action: 'vault.password.change', summary: 'Master password changed' });
    const { envelope, key } = await sealVault(newPassword, vault);
    await this.store.saveEnvelope(envelope);
    this.session.setSession({ key, vault, envelope });
    await this.settings.save({ vaultRevision: vault.meta.revision });
    await this.recovery().refreshRecoveryBundle(key);
    await this.uploadRecoveryIfPossible();
    this.syncService().scheduleAutoSync();
  }
}
