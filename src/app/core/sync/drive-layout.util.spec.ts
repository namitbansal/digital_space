import { describe, expect, it } from 'vitest';
import {
  appCategoryLabelForItem,
  appProfileLabelForItem,
  describeAppDriveItemPath,
  describeDriveLayout,
} from './drive-layout.util';
import { Folder, Profile, VaultItem } from '../models/vault.models';

function item(partial: Partial<VaultItem> & Pick<VaultItem, 'id' | 'type' | 'title'>): VaultItem {
  return {
    profileId: 'p1',
    folderIds: [],
    fields: {},
    attachments: [],
    createdAt: '',
    updatedAt: '',
    ...partial,
  };
}

describe('describeDriveLayout', () => {
  it('includes username subfolder when provided', () => {
    expect(describeDriveLayout('Personal Vault', 'MyUser')).toBe('Personal Vault / myuser');
  });

  it('returns app folder only without username', () => {
    expect(describeDriveLayout('Personal Vault')).toBe('Personal Vault');
  });
});

describe('app-aligned Drive paths', () => {
  const profiles: Profile[] = [
    { id: 'p1', name: 'Me', relationship: 'self', createdAt: '' },
    { id: 'p2', name: 'Spouse', relationship: 'spouse', createdAt: '' },
  ];
  const folders: Folder[] = [
    { id: 'f-lic', name: 'LIC', profileId: 'p1', createdAt: '' },
    { id: 'f-all', name: 'Insurance', profileId: '', createdAt: '' },
  ];

  it('uses item type label for built-in categories (same as app home)', () => {
    const bank = item({ id: '1', type: 'bankAccount', title: 'SBI' });
    expect(appCategoryLabelForItem(bank, folders)).toBe('Bank account');
  });

  it('uses custom folder name when item is in a folder', () => {
    const lic = item({ id: '2', type: 'document', title: 'Policy', folderIds: ['f-lic'] });
    expect(appCategoryLabelForItem(lic, folders)).toBe('LIC');
  });

  it('labels a removed built-in category as None', () => {
    const bank = item({ id: '1b', type: 'bankAccount', title: 'SBI' });
    expect(appCategoryLabelForItem(bank, folders, ['bankAccount'])).toBe('None');
  });

  it('uses None for custom-type items without a folder', () => {
    const misc = item({ id: '3', type: 'custom', title: 'Misc' });
    expect(appCategoryLabelForItem(misc, folders)).toBe('None');
  });

  it('uses a shared family category on any profile', () => {
    const spouseDoc = item({
      id: '4',
      type: 'document',
      title: 'Policy',
      profileId: 'p2',
      folderIds: ['f-all'],
    });
    expect(appCategoryLabelForItem(spouseDoc, folders)).toBe('Insurance');
  });

  it('builds Library / profile / category / mode path', () => {
    const lic = item({ id: '2', type: 'document', title: 'Policy', folderIds: ['f-lic'] });
    expect(describeAppDriveItemPath(lic, folders, profiles, true)).toBe(
      'Library / Me / LIC / Encrypted',
    );
    expect(appProfileLabelForItem({ ...lic, profileId: 'p2' }, profiles)).toBe('Spouse');
  });
});
