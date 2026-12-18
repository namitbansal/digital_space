/** True when this delete removed the last copy, so the registry username should go too. */
export function wipedLastAccountCopy(input: {
  hasLocal: boolean;
  hasDrive: boolean;
  localDeleted: boolean;
  driveDeleted: boolean;
}): boolean {
  const localRemains = input.hasLocal && !input.localDeleted;
  const driveRemains = input.hasDrive && !input.driveDeleted;
  const deletedSomething = input.localDeleted || input.driveDeleted;
  return deletedSomething && !localRemains && !driveRemains;
}
