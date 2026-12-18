import { describe, expect, it } from 'vitest';
import { VaultData, VaultItem } from '../models/vault.models';
import { mergeVaultData } from './vault-merge.util';

function item(partial: Partial<VaultItem> & Pick<VaultItem, 'id' | 'title' | 'updatedAt'>): VaultItem {
  return {
    type: 'note',
    profileId: 'me',
    folderIds: [],
    fields: {},
    customFields: [],
    attachments: [],
    createdAt: partial.updatedAt,
    ...partial,
  };
}

function vault(items: VaultItem[], extra: Partial<VaultData> = {}): VaultData {
  return {
    meta: {
      name: 'Personal Vault',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      revision: 1,
      ...(extra.meta || {}),
    },
    profiles: extra.profiles || [{ id: 'me', name: 'Me', relationship: 'self', createdAt: '2026-01-01T00:00:00.000Z' }],
    activeProfileId: extra.activeProfileId || 'me',
    folders: extra.folders || [],
    collections: [],
    items,
    tags: [],
    auditLog: extra.auditLog || [],
    hiddenBuiltinCategoryIds: extra.hiddenBuiltinCategoryIds,
    sync: extra.sync,
  };
}

describe('mergeVaultData', () => {
  it('keeps an item that exists only on the phone', () => {
    const local = vault([item({ id: 'a', title: 'Passport', updatedAt: '2026-05-01T00:00:00.000Z' })]);
    const remote = vault([
      item({ id: 'a', title: 'Passport', updatedAt: '2026-05-01T00:00:00.000Z' }),
      item({ id: 'b', title: 'Insurance photo', updatedAt: '2026-05-02T00:00:00.000Z' }),
    ]);

    const merged = mergeVaultData(local, remote);
    expect(merged.items.map((row) => row.id).sort()).toEqual(['a', 'b']);
  });

  it('keeps a photo that was added on the older copy of the same item', () => {
    const photo = { id: 'att-1', fileName: 'scan.jpg', mimeType: 'image/jpeg', size: 10 };
    const local = vault([
      item({ id: 'a', title: 'Passport', updatedAt: '2026-05-03T00:00:00.000Z', attachments: [] }),
    ]);
    const remote = vault([
      item({ id: 'a', title: 'Passport', updatedAt: '2026-05-02T00:00:00.000Z', attachments: [photo] }),
    ]);

    const merged = mergeVaultData(local, remote);
    expect(merged.items[0].attachments.map((file) => file.id)).toEqual(['att-1']);
    expect(merged.items[0].title).toBe('Passport');
  });

  it('does not bring back an item deleted on the newer device', () => {
    const local = vault([item({ id: 'a', title: 'Old note', updatedAt: '2026-05-01T00:00:00.000Z' })]);
    const remote = vault([], {
      auditLog: [
        {
          id: 'aud-1',
          at: '2026-05-04T00:00:00.000Z',
          action: 'item.delete',
          summary: 'Deleted',
          meta: { itemId: 'a' },
        },
      ],
    });

    expect(mergeVaultData(local, remote).items).toEqual([]);
  });

  it('keeps a built-in category removed on either device', () => {
    const local = vault([], { hiddenBuiltinCategoryIds: ['password'] });
    const remote = vault([], { hiddenBuiltinCategoryIds: ['bankAccount'] });
    expect(mergeVaultData(local, remote).hiddenBuiltinCategoryIds?.sort()).toEqual(['bankAccount', 'password']);
  });
});
