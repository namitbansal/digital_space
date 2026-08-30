import { AttachmentMeta, Folder, VaultItem } from '../models/vault.models';

/** Human-readable Drive folder path — for UI only. */
export function describeDriveLayout(appName: string, username?: string): string {
  const user = username?.trim().toLowerCase();
  return user ? `${appName} / ${user}` : appName;
}

const TYPE_DRIVE_FOLDERS: Record<string, string> = {
  password: 'Passwords',
  social: 'Social Accounts',
  bankAccount: 'Bank Accounts',
  creditCard: 'Cards',
  vehicle: 'Vehicles',
  document: 'Documents',
  custom: 'Notes',
};

export type DriveStorageMode = 'Encrypted' | 'Plain';

export function attachmentIsImage(meta: AttachmentMeta): boolean {
  return (meta.mimeType || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/i.test(meta.fileName);
}

export function attachmentIsText(meta: AttachmentMeta): boolean {
  return (meta.mimeType || '').startsWith('text/') || /\.(txt|md|csv|json|log)$/i.test(meta.fileName);
}

export function driveCategoryForItem(item: VaultItem, folders: Folder[]): string {
  const attachments = item.attachments || [];
  if (attachments.length > 0 && attachments.every(attachmentIsImage)) {
    return 'Images';
  }
  if (attachments.length > 0 && attachments.every(attachmentIsText)) {
    return 'Notes';
  }

  const folderId = item.folderIds?.[0];
  if (folderId) {
    const folder = folders.find((f) => f.id === folderId);
    if (folder?.name?.trim()) return sanitizeDriveName(folder.name);
  }
  return TYPE_DRIVE_FOLDERS[item.type] || 'Other';
}

export function itemEncryptOnDrive(item: VaultItem): boolean {
  return item.encryptOnDrive !== false;
}

export function defaultEncryptOnDriveForType(typeId: string): boolean {
  return typeId !== 'document' && typeId !== 'custom';
}

export function driveStorageMode(item: VaultItem): DriveStorageMode {
  return itemEncryptOnDrive(item) ? 'Encrypted' : 'Plain';
}

export function driveItemFileName(item: VaultItem, encrypted: boolean): string {
  const base = sanitizeDriveName(item.title || item.id).slice(0, 80) || 'item';
  return encrypted ? `${base}-${item.id}.enc` : `${base}.json`;
}

export function sanitizeDriveName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'item';
}
