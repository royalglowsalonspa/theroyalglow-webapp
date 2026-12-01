/************************************************************
 * Module Name  : state/transitions
 * Scope        : Business Logic — lifecycle state machines
 *
 * Description  : The shape every lifecycle table in this package uses: for each
 *                state, the states it may move to. The tables are the single
 *                source of truth for a status column's moves. Routes check
 *                them before writing, writes compare-and-set on the state they
 *                read, and migration 0046 enforces the same pairs in the
 *                database (the parity test keeps both in step).
 *
 * Responsibilities :
 * - canTransition(table, from, to): is the move allowed?
 * - transitionPairs(table): every allowed (from, to) pair, for parity checks
 *
 * Notes        : A state that maps to an empty list is terminal. A move to the
 *                same state is never a transition (callers skip the check).
 ************************************************************/

/** For each state, the states it may move to. Terminal states map to []. */
export type TransitionTable<S extends string> = Readonly<Record<S, readonly S[]>>

export function canTransition<S extends string>(
  table: TransitionTable<S>,
  from: S,
  to: S,
): boolean {
  return table[from].includes(to)
}

/** Every allowed move as a `[from, to]` pair, in table order. */
export function transitionPairs<S extends string>(table: TransitionTable<S>): Array<[S, S]> {
  return (Object.keys(table) as S[]).flatMap((from) => table[from].map((to): [S, S] => [from, to]))
}
