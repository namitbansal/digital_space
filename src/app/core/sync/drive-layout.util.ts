import { getItemType, listItemTypes } from '../items/item-registry';
import { AttachmentMeta, Folder, Profile, VaultItem } from '../models/vault.models';

/** Top-level Drive folder name (matches APP_NAME). */
export const DRIVE_LIBRARY_FOLDER = 'Library';

export const DRIVE_MODE_ENCRYPTED = 'Encrypted';
export const DRIVE_MODE_PLAIN = 'Plain';
export const DRIVE_ITEM_FILES_FOLDER = 'files';

/** Built-in category types shown on the home screen (excludes custom). */
const DEFAULT_TYPE_IDS = new Set(
  listItemTypes().filter((t) => t.id !== 'custom').map((t) => t.id),
);

/** Human-readable Drive folder path — for UI only. */
export function describeDriveLayout(appName: string, username?: string): string {
  const user = username?.trim().toLowerCase();
  return user ? `${appName} / ${user}` : appName;
}

/**
 * Drive browse path mirrors the app: Library / {profile} / {category} / {Encrypted|Plain}.
 * Local data lives in vault.enc + IndexedDB attachments (same items/profiles/categories).
 */
export function describeAppDriveItemPath(
  item: VaultItem,
  folders: Folder[],
  profiles: Profile[],
  encrypted: boolean,
  hiddenBuiltinIds: readonly string[] = [],
): string {
  const profile = appProfileLabelForItem(item, profiles);
  const category = appCategoryLabelForItem(item, folders, hiddenBuiltinIds);
  const mode = encrypted ? DRIVE_MODE_ENCRYPTED : DRIVE_MODE_PLAIN;
  return `${DRIVE_LIBRARY_FOLDER} / ${profile} / ${category} / ${mode}`;
}

export function attachmentIsImage(meta: AttachmentMeta): boolean {
  return (meta.mimeType || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/i.test(meta.fileName);
}

export function attachmentIsText(meta: AttachmentMeta): boolean {
  return (meta.mimeType || '').startsWith('text/') || /\.(txt|md|csv|json|log)$/i.test(meta.fileName);
}

/** Profile name as shown in the app top bar. */
export function appProfileLabelForItem(item: VaultItem, profiles: Profile[]): string {
  const profile = profiles.find((p) => p.id === item.profileId);
  return sanitizeDriveName(profile?.name || 'Me');
}

/**
 * Category label matching the app home screen (built-in type, custom folder, or None).
 * Same rules as shell `buildCharts` / `isUncategorizedItem`.
 */
export function appCategoryLabelForItem(
  item: VaultItem,
  folders: Folder[],
  hiddenBuiltinIds: readonly string[] = [],
): string {
  const folderIds = item.folderIds || [];
  if (folderIds.length > 0) {
    const profileFolders = folders.filter((f) => !f.profileId || f.profileId === item.profileId);
    const folder =
      profileFolders.find((f) => f.id === folderIds[0]) || folders.find((f) => f.id === folderIds[0]);
    if (folder?.name?.trim()) {
      return sanitizeDriveName(folder.name);
    }
    return 'None';
  }
  if (hiddenBuiltinIds.includes(item.type)) return 'None';
  if (DEFAULT_TYPE_IDS.has(item.type)) {
    return sanitizeDriveName(getItemType(item.type).label);
  }
  return 'None';
}

/** @deprecated Use {@link appCategoryLabelForItem} — kept for callers during migration. */
export function driveCategoryForItem(item: VaultItem, folders: Folder[]): string {
  return appCategoryLabelForItem(item, folders);
}

export function itemEncryptOnDrive(item: VaultItem): boolean {
  return item.encryptOnDrive !== false;
}

export function defaultEncryptOnDriveForType(typeId: string): boolean {
  return typeId !== 'document' && typeId !== 'custom';
}

export type DriveStorageMode = typeof DRIVE_MODE_ENCRYPTED | typeof DRIVE_MODE_PLAIN;

export function driveStorageMode(item: VaultItem): DriveStorageMode {
  return itemEncryptOnDrive(item) ? DRIVE_MODE_ENCRYPTED : DRIVE_MODE_PLAIN;
}

export function driveItemFileName(item: VaultItem, encrypted: boolean): string {
  const base = sanitizeDriveName(item.title || item.id).slice(0, 80) || 'item';
  return encrypted ? `${base}-${item.id}.enc` : `${base}.json`;
}

export function sanitizeDriveName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'item';
}
