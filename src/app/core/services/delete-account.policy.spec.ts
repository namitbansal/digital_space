import { describe, expect, it } from 'vitest';
import { wipedLastAccountCopy } from './delete-account.policy';

describe('wipedLastAccountCopy', () => {
  it('removes the username when a Drive-only account deletes Drive', () => {
    expect(
      wipedLastAccountCopy({ hasLocal: false, hasDrive: true, localDeleted: false, driveDeleted: true }),
    ).toBe(true);
  });

  it('removes the username when a local-only account deletes local data', () => {
    expect(
      wipedLastAccountCopy({ hasLocal: true, hasDrive: false, localDeleted: true, driveDeleted: false }),
    ).toBe(true);
  });

  it('keeps the username when a hybrid account deletes only one side', () => {
    expect(
      wipedLastAccountCopy({ hasLocal: true, hasDrive: true, localDeleted: true, driveDeleted: false }),
    ).toBe(false);
    expect(
      wipedLastAccountCopy({ hasLocal: true, hasDrive: true, localDeleted: false, driveDeleted: true }),
    ).toBe(false);
  });

  it('removes the username when both copies of a hybrid account are deleted', () => {
    expect(
      wipedLastAccountCopy({ hasLocal: true, hasDrive: true, localDeleted: true, driveDeleted: true }),
    ).toBe(true);
  });
});
