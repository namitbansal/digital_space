import { UserRegistryRecord } from '../models/user-registry.models';

export type VaultLoginErrorCode =
  | 'USERNAME_INVALID'
  | 'WRONG_PASSWORD'
  | 'AUTH_FAILED'
  | 'NO_LOCAL_VAULT'
  | 'NO_REMOTE_VAULT'
  | 'NO_CLIENT_ID'
  | 'OFFLINE_NO_LOCAL_VAULT'
  | 'OFFLINE_DRIVE_REQUIRED'
  | 'GOOGLE_ACCOUNT_MISMATCH';

export type VaultLoginError = Error & {
  code: VaultLoginErrorCode;
  profile?: UserRegistryRecord;
};

export function vaultLoginError(
  code: VaultLoginErrorCode,
  message?: string,
  extra?: { profile?: UserRegistryRecord },
): VaultLoginError {
  const err = new Error(message || code) as VaultLoginError;
  err.code = code;
  if (extra?.profile) err.profile = extra.profile;
  return err;
}

/** User-facing unlock error messages — shared by unlock screen. */
export function unlockErrorMessage(code: string | undefined, appName: string): string {
  switch (code) {
    case 'WRONG_PASSWORD':
    case 'AUTH_FAILED':
      return `Master password did not unlock your vault backup. Use the same password you set when creating the vault (it may differ from the recovery API password).`;
    case 'USERNAME_INVALID':
      return 'Username is invalid. Use lowercase letters, numbers, and underscore.';
    case 'NO_REMOTE_VAULT':
      return 'No backup found on Google Drive for this account. Sign in on a device where your vault is synced, then try again.';
    case 'NO_CLIENT_ID':
      return 'Google sign-in is not configured. Add public/config/google-oauth.json and try again.';
    case 'OFFLINE_NO_LOCAL_VAULT':
      return `You're offline and this device has no saved vault for this account. Connect to the internet to load from Google Drive, or unlock on a device where your vault is already saved locally.`;
    case 'OFFLINE_DRIVE_REQUIRED':
      return `You're offline. Google Drive sign-in needs internet. Unlock with an account that already has a vault saved on this device.`;
    case 'GOOGLE_ACCOUNT_MISMATCH':
      return `That Google account is not linked to this vault. Choose the account where you see "Personal Vault" in Google Drive.`;
    default:
      return `We couldn't unlock ${appName}. Check your username and master password.`;
  }
}
