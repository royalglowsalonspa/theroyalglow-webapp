/************************************************************
 * Module Name  : branch/status
 * Scope        : Business Logic — branch lifecycle
 *
 * Description  : A branch opens (opens_soon → operational), can close for a
 *                while and reopen (operational ↔ temporarily_closed), and can
 *                be shut down from any of those once nothing is open there
 *                (R1.10, checked by `shutDownBranch`). Shutdown is permanent,
 *                as the enum documents: a shut-down branch is never reopened,
 *                only deleted. An operational branch doesn't go back to
 *                opens_soon. Migration 0046 refuses any other move in the
 *                database.
 ************************************************************/
import type { BranchStatusValue } from '@rgss/types'
import { canTransition, type TransitionTable } from '../state/transitions'

export const BRANCH_STATUS_TRANSITIONS: TransitionTable<BranchStatusValue> = {
  opens_soon: ['operational', 'temporarily_closed', 'shutdown'],
  operational: ['temporarily_closed', 'shutdown'],
  temporarily_closed: ['operational', 'shutdown'],
  shutdown: [],
}

export function isBranchTransitionAllowed(from: BranchStatusValue, to: BranchStatusValue): boolean {
  return canTransition(BRANCH_STATUS_TRANSITIONS, from, to)
}

/** The 409 message for a status the branch can't move to. */
export function branchTransitionRefusal(
  branchName: string,
  from: BranchStatusValue,
  to: BranchStatusValue,
): string {
  if (from === 'shutdown') {
    return `${branchName} is shut down permanently and can't be reopened.`
  }
  return `${branchName} can't move from ${from.replace('_', ' ')} to ${to.replace('_', ' ')}.`
}
