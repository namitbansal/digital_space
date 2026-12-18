export type UnlockFailureCode = 'WRONG_PASSWORD' | 'OFFLINE_NO_LOCAL_VAULT' | 'NO_LOCAL_VAULT';

/**
 * What unlock should do when the local vault did not open.
 * A wrong password never clears the local envelope — the caller keeps it.
 */
export function unlockFailureCode(input: {
  hasLocalEnvelope: boolean;
  localPasswordMatches: boolean;
  offline: boolean;
}): UnlockFailureCode | null {
  if (input.hasLocalEnvelope && input.localPasswordMatches) return null;
  if (input.hasLocalEnvelope) return 'WRONG_PASSWORD';
  if (input.offline) return 'OFFLINE_NO_LOCAL_VAULT';
  return 'NO_LOCAL_VAULT';
}
