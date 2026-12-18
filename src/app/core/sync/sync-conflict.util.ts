/** Drive copy wins when its updatedAt is later, or the revision is higher on a tie. */
export function remoteVaultIsNewer(
  localUpdatedAt: string,
  localRevision: number,
  remoteUpdatedAt: string,
  remoteRevision: number,
): boolean {
  const localTs = Date.parse(localUpdatedAt) || 0;
  const remoteTs = Date.parse(remoteUpdatedAt) || 0;
  if (remoteTs !== localTs) return remoteTs > localTs;
  return remoteRevision > localRevision;
}
