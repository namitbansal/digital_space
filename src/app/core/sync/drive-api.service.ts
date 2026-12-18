import { Injectable, inject } from '@angular/core';
import { EncryptedAttachmentRecord, VaultEnvelope, VaultRecoveryRecord, VaultCodeRecoveryRecord, VaultEmailRecoveryRecord } from '../models/vault.models';
import { GoogleAccountService } from '../auth/google-account.service';
import { APP_NAME } from '../constants/app-name';
import { AppLogger } from '../services/logger.util';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const APP_FOLDER = APP_NAME;

export interface DriveLayout {
  /** Folder for this vault's encrypted files (`vault.enc`, recovery files). */
  rootId: string;
  attachmentsId: string;
  backupsId: string;
  /** Top-level app folder in Google Drive (e.g. "Personal Vault"). */
  appRootId: string;
}

@Injectable({ providedIn: 'root' })
export class DriveApiService {
  private readonly google = inject(GoogleAccountService);

  private async authHeaders(clientId: string, json = true): Promise<HeadersInit> {
    const token = await this.google.ensureAccessToken(clientId);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (json) headers['Content-Type'] = 'application/json';
    return headers;
  }

  private async driveFetch<T = unknown>(url: string, options: RequestInit = {}): Promise<T> {
    const res = await fetch(url, options);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const message = `Drive API ${res.status}: ${text.slice(0, 200)}`;
      AppLogger.error('DriveApiService.driveFetch failed', { status: res.status, message });
      throw new Error(message);
    }
    if (res.status === 204) return null as T;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) return (await res.json()) as T;
    return (await res.text()) as T;
  }

  async ensureDriveLayout(clientId: string, vaultScope?: string, knownRootId?: string): Promise<DriveLayout> {
    const appRootId = await this.findOrCreateAppFolder(clientId);
    const scope = vaultScope?.trim().toLowerCase();
    let rootId: string;
    if (knownRootId?.trim()) {
      const preferred = knownRootId.trim();
      const vault = await this.downloadVaultEnc(clientId, preferred);
      if (vault) {
        rootId = preferred;
      } else if (scope) {
        rootId = await this.ensureChildFolder(clientId, appRootId, scope);
      } else {
        rootId = preferred;
      }
    } else if (scope) {
      rootId = await this.ensureChildFolder(clientId, appRootId, scope);
    } else {
      rootId = appRootId;
    }
    const attachmentsId = await this.ensureChildFolder(clientId, rootId, 'attachments');
    const backupsId = await this.ensureChildFolder(clientId, rootId, 'backups');
    return { rootId, attachmentsId, backupsId, appRootId };
  }

  /**
   * App-aligned path: Library / {profile} / {category} / {Encrypted|Plain}.
   * vault.enc and attachments/ stay at vault root (same as local IndexedDB scope).
   */
  async ensureAppItemPath(
    clientId: string,
    vaultRootId: string,
    profileName: string,
    categoryName: string,
    mode: 'Encrypted' | 'Plain',
  ): Promise<string> {
    const libraryId = await this.ensureChildFolder(clientId, vaultRootId, 'Library');
    const profileId = await this.ensureChildFolder(clientId, libraryId, profileName);
    const categoryId = await this.ensureChildFolder(clientId, profileId, categoryName);
    return this.ensureChildFolder(clientId, categoryId, mode);
  }

  /** @deprecated Use {@link ensureAppItemPath} for item exports. */
  async ensureCategoryPath(
    clientId: string,
    rootId: string,
    category: string,
    mode: 'Encrypted' | 'Plain',
  ): Promise<string> {
    const categoryId = await this.ensureChildFolder(clientId, rootId, category);
    return this.ensureChildFolder(clientId, categoryId, mode);
  }

  async uploadPlainJson(clientId: string, parentId: string, name: string, object: unknown): Promise<void> {
    await this.uploadMultipart(clientId, parentId, name, JSON.stringify(object, null, 2), 'application/json');
  }

  async uploadPlainBytes(
    clientId: string,
    parentId: string,
    name: string,
    bytes: Uint8Array,
    mimeType: string,
  ): Promise<void> {
    const existing = await this.findFileInFolder(clientId, parentId, name);
    const token = await this.google.ensureAccessToken(clientId);
    const contentType = mimeType || 'application/octet-stream';
    if (existing) {
      const res = await fetch(`${UPLOAD}/files/${existing.id}?uploadType=media`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType },
        body: bytes as BlobPart,
      });
      if (!res.ok) throw new Error(`Upload failed ${res.status}`);
      return;
    }
    const created = await this.driveFetch<{ id: string }>(`${DRIVE}/files?fields=id`, {
      method: 'POST',
      headers: await this.authHeaders(clientId),
      body: JSON.stringify({ name, parents: [parentId] }),
    });
    const res = await fetch(`${UPLOAD}/files/${created.id}?uploadType=media`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType },
      body: bytes as BlobPart,
    });
    if (!res.ok) throw new Error(`Upload failed ${res.status}`);
  }

  /** Folders under an existing vault root (scoped or legacy). */
  async layoutForRoot(clientId: string, vaultRootId: string): Promise<DriveLayout> {
    const appRootId = await this.findOrCreateAppFolder(clientId);
    const attachmentsId = await this.ensureChildFolder(clientId, vaultRootId, 'attachments');
    const backupsId = await this.ensureChildFolder(clientId, vaultRootId, 'backups');
    return { rootId: vaultRootId, attachmentsId, backupsId, appRootId };
  }

  /** Try scoped vault folder first, then legacy app root (pre–per-user folders). */
  async resolveVaultRootId(clientId: string, vaultScope?: string, knownRootId?: string): Promise<string> {
    const preferred = knownRootId?.trim();
    if (preferred) {
      const vault = await this.downloadVaultEnc(clientId, preferred);
      if (vault) return preferred;
    }

    const scope = vaultScope?.trim().toLowerCase();
    if (scope) {
      const discovered = await this.findVaultRootForScope(clientId, scope);
      if (discovered) return discovered;
    }

    const layout = await this.ensureDriveLayout(clientId, vaultScope, preferred);
    const scoped = await this.downloadVaultEnc(clientId, layout.rootId);
    if (scoped) return layout.rootId;

    if (!scope) return layout.rootId;

    const legacy = await this.ensureDriveLayout(clientId);
    const legacyVault = await this.downloadVaultEnc(clientId, legacy.rootId);
    return legacyVault ? legacy.rootId : layout.rootId;
  }

  /** Scan every username folder — handles duplicate folders on Drive. */
  async findVaultRootForScope(clientId: string, vaultScope: string): Promise<string | null> {
    const appRootId = await this.findOrCreateAppFolder(clientId);
    const headers = await this.authHeaders(clientId);
    const q = encodeURIComponent(
      `name='${escapeDriveQueryValue(vaultScope)}' and '${appRootId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    );
    const found = await this.driveFetch<{ files?: { id: string }[] }>(
      `${DRIVE}/files?q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime desc`,
      { headers },
    );
    return this.pickFolderWithVault(clientId, found.files || []);
  }

  async uploadVaultEnc(clientId: string, parentId: string, envelope: VaultEnvelope): Promise<void> {
    await this.uploadJsonFile(clientId, parentId, 'vault.enc', envelope);
  }

  async downloadVaultEnc(clientId: string, parentId: string): Promise<VaultEnvelope | null> {
    return this.downloadJsonFile<VaultEnvelope>(clientId, parentId, 'vault.enc');
  }

  async uploadRecoveryEnc(clientId: string, parentId: string, record: VaultRecoveryRecord): Promise<void> {
    await this.uploadJsonFile(clientId, parentId, 'vault-recovery.enc', record);
  }

  async downloadRecoveryEnc(clientId: string, parentId: string): Promise<VaultRecoveryRecord | null> {
    return this.downloadJsonFile<VaultRecoveryRecord>(clientId, parentId, 'vault-recovery.enc');
  }

  async uploadCodeRecoveryEnc(clientId: string, parentId: string, record: VaultCodeRecoveryRecord): Promise<void> {
    await this.uploadJsonFile(clientId, parentId, 'vault-recovery-code.enc', record);
  }

  async downloadCodeRecoveryEnc(clientId: string, parentId: string): Promise<VaultCodeRecoveryRecord | null> {
    return this.downloadJsonFile<VaultCodeRecoveryRecord>(clientId, parentId, 'vault-recovery-code.enc');
  }

  async uploadMasterCodeRecoveryEnc(clientId: string, parentId: string, record: VaultCodeRecoveryRecord): Promise<void> {
    await this.uploadJsonFile(clientId, parentId, 'vault-master-recovery-code.enc', record);
  }

  async downloadMasterCodeRecoveryEnc(clientId: string, parentId: string): Promise<VaultCodeRecoveryRecord | null> {
    return this.downloadJsonFile<VaultCodeRecoveryRecord>(clientId, parentId, 'vault-master-recovery-code.enc');
  }

  async uploadEmailRecoveryEnc(clientId: string, parentId: string, record: VaultEmailRecoveryRecord): Promise<void> {
    await this.uploadJsonFile(clientId, parentId, 'vault-email-recovery.enc', record);
  }

  async downloadEmailRecoveryEnc(clientId: string, parentId: string): Promise<VaultEmailRecoveryRecord | null> {
    return this.downloadJsonFile<VaultEmailRecoveryRecord>(clientId, parentId, 'vault-email-recovery.enc');
  }

  /** Upload attachment as encrypted record only — `{ id, iv, ciphertext }`, never plaintext bytes. */
  async uploadAttachmentEnc(clientId: string, folderId: string, record: EncryptedAttachmentRecord): Promise<void> {
    await this.uploadJsonFile(clientId, folderId, `${record.id}.enc`, record);
  }

  async downloadAttachmentEnc(
    clientId: string,
    folderId: string,
    id: string,
  ): Promise<EncryptedAttachmentRecord | null> {
    return this.downloadJsonFile<EncryptedAttachmentRecord>(clientId, folderId, `${id}.enc`);
  }

  async listAttachmentIds(clientId: string, folderId: string): Promise<string[]> {
    const headers = await this.authHeaders(clientId);
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false and name contains '.enc'`);
    const found = await this.driveFetch<{ files?: { name: string }[] }>(
      `${DRIVE}/files?q=${q}&fields=files(name)`,
      { headers },
    );
    return (found.files || [])
      .map((f) => f.name.replace(/\.enc$/, ''))
      .filter(Boolean);
  }

  async backupEnvelope(clientId: string, backupsFolderId: string, envelope: VaultEnvelope, label: string): Promise<void> {
    const name = `vault-backup-${label || Date.now()}.enc`;
    await this.uploadJsonFile(clientId, backupsFolderId, name, envelope);
  }

  private async findOrCreateAppFolder(clientId: string): Promise<string> {
    const headers = await this.authHeaders(clientId);
    const q = encodeURIComponent(
      `name='${escapeDriveQueryValue(APP_FOLDER)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    );
    const found = await this.driveFetch<{ files?: { id: string }[] }>(
      `${DRIVE}/files?q=${q}&spaces=drive&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc`,
      { headers },
    );
    if (found.files?.length) {
      if (found.files.length > 1) {
        AppLogger.warn('DriveApiService: duplicate app folders on Drive — using most recent', {
          name: APP_FOLDER,
          count: found.files.length,
        });
      }
      return found.files[0].id;
    }

    const created = await this.driveFetch<{ id: string }>(`${DRIVE}/files?fields=id,name`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: APP_FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
    });
    return created.id;
  }

  async ensureChildFolder(clientId: string, parentId: string, name: string): Promise<string> {
    const headers = await this.authHeaders(clientId);
    const q = encodeURIComponent(
      `name='${escapeDriveQueryValue(name)}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    );
    const found = await this.driveFetch<{ files?: { id: string; modifiedTime?: string }[] }>(
      `${DRIVE}/files?q=${q}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc`,
      { headers },
    );
    const folders = found.files || [];
    if (folders.length === 1) return folders[0].id;

    if (folders.length > 1) {
      const withVault = await this.pickFolderWithVault(clientId, folders);
      if (withVault) {
        AppLogger.warn('DriveApiService: duplicate user folders — reusing folder with vault.enc', {
          name,
          folderId: withVault,
          count: folders.length,
        });
        return withVault;
      }
      AppLogger.warn('DriveApiService: duplicate user folders — using most recent', {
        name,
        count: folders.length,
      });
      return folders[0].id;
    }

    const created = await this.driveFetch<{ id: string }>(`${DRIVE}/files?fields=id,name`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
    });
    return created.id;
  }

  private async pickFolderWithVault(
    clientId: string,
    folders: { id: string }[],
  ): Promise<string | null> {
    for (const folder of folders) {
      const vault = await this.downloadVaultEnc(clientId, folder.id);
      if (vault) return folder.id;
    }
    return null;
  }

  private async findFileInFolder(clientId: string, parentId: string, name: string) {
    const headers = await this.authHeaders(clientId);
    const q = encodeURIComponent(`name='${name}' and '${parentId}' in parents and trashed=false`);
    const found = await this.driveFetch<{ files?: { id: string }[] }>(
      `${DRIVE}/files?q=${q}&fields=files(id,name,modifiedTime)`,
      { headers },
    );
    return found.files?.[0] || null;
  }

  private async uploadJsonFile(clientId: string, parentId: string, name: string, object: unknown): Promise<void> {
    await this.uploadMultipart(clientId, parentId, name, JSON.stringify(object), 'application/json');
  }

  private async uploadMultipart(
    clientId: string,
    parentId: string,
    name: string,
    body: string,
    mimeType: string,
  ): Promise<void> {
    const existing = await this.findFileInFolder(clientId, parentId, name);
    const metadata = { name, parents: existing ? undefined : [parentId] };
    const boundary = 'vaultsync';
    const payload =
      `--${boundary}\r\n` +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      `${JSON.stringify(existing ? { name } : metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n` +
      `${body}\r\n` +
      `--${boundary}--`;

    const token = await this.google.ensureAccessToken(clientId);
    const url = existing
      ? `${UPLOAD}/files/${existing.id}?uploadType=multipart`
      : `${UPLOAD}/files?uploadType=multipart`;
    const method = existing ? 'PATCH' : 'POST';

    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: payload,
    });
    if (!res.ok) throw new Error(`Upload failed ${res.status}`);
  }

  /**
   * Delete every Drive copy of this username under Personal Vault
   * (vault.enc, attachments, backups, Library, and duplicate username folders).
   * Does not delete the parent Personal Vault folder.
   */
  async deleteUserDriveData(clientId: string, vaultScope: string, knownRootId?: string): Promise<void> {
    const scope = vaultScope.trim().toLowerCase();
    const appFolderIds = await this.findAppFolderIds(clientId);
    const targets = new Set<string>();

    for (const appRootId of appFolderIds) {
      const named = await this.listChildFolders(clientId, appRootId, scope);
      for (const folder of named) targets.add(folder.id);
    }

    const preferred = knownRootId?.trim();
    if (preferred && !appFolderIds.includes(preferred)) {
      targets.add(preferred);
    }

    for (const folderId of targets) {
      await this.deleteFolderTree(clientId, folderId);
    }
  }

  private async findAppFolderIds(clientId: string): Promise<string[]> {
    const headers = await this.authHeaders(clientId);
    const q = encodeURIComponent(
      `name='${escapeDriveQueryValue(APP_FOLDER)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    );
    const found = await this.driveFetch<{ files?: { id: string }[] }>(
      `${DRIVE}/files?q=${q}&spaces=drive&fields=files(id)&pageSize=100`,
      { headers },
    );
    return (found.files || []).map((file) => file.id);
  }

  private async listChildFolders(
    clientId: string,
    parentId: string,
    name: string,
  ): Promise<{ id: string }[]> {
    const headers = await this.authHeaders(clientId);
    const q = encodeURIComponent(
      `name='${escapeDriveQueryValue(name)}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    );
    const found = await this.driveFetch<{ files?: { id: string }[] }>(
      `${DRIVE}/files?q=${q}&fields=files(id)&pageSize=100`,
      { headers },
    );
    return found.files || [];
  }

  private async deleteFolderTree(clientId: string, folderId: string): Promise<void> {
    let pageToken = '';
    do {
      const headers = await this.authHeaders(clientId);
      const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
      const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const found = await this.driveFetch<{
        files?: { id: string; mimeType?: string }[];
        nextPageToken?: string;
      }>(`${DRIVE}/files?q=${q}&fields=files(id,mimeType),nextPageToken&pageSize=100${page}`, { headers });
      for (const file of found.files || []) {
        if (file.mimeType === 'application/vnd.google-apps.folder') {
          await this.deleteFolderTree(clientId, file.id);
        } else {
          await this.deleteDriveFile(clientId, file.id);
        }
      }
      pageToken = found.nextPageToken || '';
    } while (pageToken);

    await this.deleteDriveFile(clientId, folderId);
  }

  private async deleteDriveFile(clientId: string, fileId: string): Promise<void> {
    const token = await this.google.ensureAccessToken(clientId);
    const res = await fetch(`${DRIVE}/files/${fileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404 || res.status === 204 || res.ok) return;
    const text = await res.text().catch(() => '');
    throw new Error(`Drive delete failed ${res.status}: ${text.slice(0, 180)}`);
  }

  private async downloadJsonFile<T>(clientId: string, parentId: string, name: string): Promise<T | null> {
    const file = await this.findFileInFolder(clientId, parentId, name);
    if (!file) return null;
    const headers = await this.authHeaders(clientId, false);
    const text = await this.driveFetch<string>(`${DRIVE}/files/${file.id}?alt=media`, { headers });
    return typeof text === 'string' ? (JSON.parse(text) as T) : (text as T);
  }
}

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
