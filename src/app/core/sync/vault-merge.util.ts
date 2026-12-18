import { AttachmentMeta, AuditEntry, Folder, Profile, VaultData, VaultItem, VaultSyncAccount } from '../models/vault.models';

function time(iso?: string | null): number {
  const n = Date.parse(iso || '');
  return Number.isFinite(n) ? n : 0;
}

function newerRecord<T extends { updatedAt?: string }>(a: T, b: T): T {
  return time(a.updatedAt) >= time(b.updatedAt) ? a : b;
}

function unionById<T extends { id: string; updatedAt?: string }>(left: T[] = [], right: T[] = []): T[] {
  const map = new Map<string, T>();
  for (const row of left) map.set(row.id, row);
  for (const row of right) {
    const prev = map.get(row.id);
    map.set(row.id, prev ? newerRecord(prev, row) : row);
  }
  return [...map.values()];
}

function mergeAttachments(left: AttachmentMeta[] = [], right: AttachmentMeta[] = []): AttachmentMeta[] {
  const map = new Map<string, AttachmentMeta>();
  for (const file of left) map.set(file.id, file);
  for (const file of right) if (!map.has(file.id)) map.set(file.id, file);
  return [...map.values()];
}

function copyItem(item: VaultItem, attachments: AttachmentMeta[]): VaultItem {
  return {
    ...item,
    tags: [...(item.tags || [])],
    folderIds: [...(item.folderIds || [])],
    fields: { ...(item.fields || {}) },
    customFields: [...(item.customFields || [])],
    attachments,
  };
}

function mergeItem(left: VaultItem, right: VaultItem): VaultItem {
  const winner = newerRecord(left, right);
  const other = winner === left ? right : left;
  return copyItem(winner, mergeAttachments(winner.attachments, other.attachments));
}

function mergeItems(left: VaultItem[] = [], right: VaultItem[] = []): VaultItem[] {
  const map = new Map<string, VaultItem>();
  for (const item of left) map.set(item.id, copyItem(item, [...(item.attachments || [])]));
  for (const item of right) {
    const prev = map.get(item.id);
    map.set(item.id, prev ? mergeItem(prev, item) : copyItem(item, [...(item.attachments || [])]));
  }
  return [...map.values()];
}

function mergeAudits(left: AuditEntry[] = [], right: AuditEntry[] = []): AuditEntry[] {
  const map = new Map<string, AuditEntry>();
  for (const entry of [...left, ...right]) map.set(entry.id, entry);
  return [...map.values()].sort((a, b) => time(b.at) - time(a.at)).slice(0, 5000);
}

function deletedAtByItem(audits: AuditEntry[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const entry of audits) {
    if (entry.action !== 'item.delete') continue;
    const id = String(entry.meta?.['itemId'] || '');
    if (!id) continue;
    const at = time(entry.at);
    if (at >= (map.get(id) ?? 0)) map.set(id, at);
  }
  return map;
}

function mergeSync(left?: VaultSyncAccount, right?: VaultSyncAccount): VaultSyncAccount | undefined {
  if (!left && !right) return undefined;
  const primary = time(left?.lastSyncedAt) >= time(right?.lastSyncedAt) ? left : right;
  const other = primary === left ? right : left;
  const text = (key: keyof VaultSyncAccount): string | undefined => {
    const preferred = primary?.[key];
    if (typeof preferred === 'string' && preferred.trim()) return preferred;
    const fallback = other?.[key];
    return typeof fallback === 'string' ? fallback : undefined;
  };
  return {
    ...other,
    ...primary,
    googleClientId: text('googleClientId'),
    googleIdentityEmail: text('googleIdentityEmail'),
    googleIdentityId: text('googleIdentityId'),
    googleAccountEmail: text('googleAccountEmail'),
    googleAccountId: text('googleAccountId'),
    driveFolderId: text('driveFolderId'),
    lastSyncedAt: time(left?.lastSyncedAt) >= time(right?.lastSyncedAt) ? left?.lastSyncedAt : right?.lastSyncedAt,
  };
}

/** Keep every item, photo, and family member that still exists on either device. */
export function mergeVaultData(local: VaultData, remote: VaultData): VaultData {
  const audits = mergeAudits(local.auditLog, remote.auditLog);
  const deleted = deletedAtByItem(audits);
  const items = mergeItems(local.items, remote.items).filter((item) => {
    const removedAt = deleted.get(item.id);
    return removedAt == null || time(item.updatedAt) > removedAt;
  });
  const profiles = unionById<Profile>(local.profiles, remote.profiles).map((profile) => ({ ...profile }));
  const folders = unionById<Folder>(local.folders, remote.folders).map((folder) => ({ ...folder }));
  const profileIds = new Set(profiles.map((profile) => profile.id));
  let activeProfileId = profileIds.has(local.activeProfileId) ? local.activeProfileId : remote.activeProfileId;
  if (!profileIds.has(activeProfileId) && profiles[0]) activeProfileId = profiles[0].id;
  const newerMeta = time(local.meta?.updatedAt) >= time(remote.meta?.updatedAt) ? local.meta : remote.meta;
  const tags = [...new Set([...(local.tags || []), ...(remote.tags || [])])];

  return {
    ...local,
    meta: {
      ...newerMeta,
      name: newerMeta?.name || local.meta?.name || remote.meta?.name,
      username: local.meta?.username || remote.meta?.username,
      createdAt: local.meta?.createdAt || remote.meta?.createdAt,
      updatedAt: newerMeta?.updatedAt || local.meta?.updatedAt || remote.meta?.updatedAt,
      revision: Math.max(local.meta?.revision || 0, remote.meta?.revision || 0),
    },
    profiles,
    activeProfileId,
    folders,
    collections: (local.collections?.length || 0) >= (remote.collections?.length || 0) ? local.collections : remote.collections,
    items,
    tags,
    auditLog: audits,
    hiddenBuiltinCategoryIds: [
      ...new Set([...(local.hiddenBuiltinCategoryIds || []), ...(remote.hiddenBuiltinCategoryIds || [])]),
    ],
    sync: mergeSync(local.sync, remote.sync),
  };
}

/** Catalog fingerprint used to see whether items actually changed. */
export function vaultCatalogSignature(vault: VaultData): string {
  const items = [...(vault.items || [])]
    .map((item) =>
      [item.id, item.updatedAt, item.title, item.profileId, ...(item.attachments || []).map((file) => file.id)].join('|'),
    )
    .sort();
  const folders = [...(vault.folders || [])]
    .map((folder) => [folder.id, folder.updatedAt || '', folder.name, folder.profileId].join('|'))
    .sort();
  const profiles = [...(vault.profiles || [])]
    .map((profile) => [profile.id, profile.updatedAt || '', profile.name].join('|'))
    .sort();
  const hidden = [...(vault.hiddenBuiltinCategoryIds || [])].sort();
  return JSON.stringify({ items, folders, profiles, hidden });
}
