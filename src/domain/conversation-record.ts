/**
 * One archived item's compaction mark: the turn it took effect and how many turns the item was
 * recalled over. Declared here so `archived-output.ts` and the record's own types share one home.
 */
export interface Mark {
	turn: number;
	recalledTurns: number;
}
