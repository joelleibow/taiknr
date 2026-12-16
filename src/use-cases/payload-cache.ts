import type { RecallBlockState } from "../domain/request-facts.js";

/**
 * The four facts the payload edit needs and hands on, declared pi-free so the use cases and the
 * handlers share one shape (design §5.2).
 */

/** Where the last committed request's carrier sat: its message index, the block before recall's block, and recall's block. */
export interface CarrierRecord {
	index: number;
	fingerprint: string;
	block: string;
}

/** What the finished payload does with recall's block: an entry read through, and the block's own charge. */
export interface AppliedPlacement {
	carrierRead: string | null;
	block: RecallBlockState;
}

/** Revocation resets all five cells. */
export function resetPayloadCache(state: PayloadCacheState): void {
	state.recallBlock = null;
	state.carrier = null;
	state.nextCarrier = null;
	state.applied = null;
	state.responsePlacement = null;
}

/** The per-session cell the payload handler, the commit handler, recall's handler and the registrar share. */
export interface PayloadCacheState {
	/** Cell (a): the exact block text this request carries, cleared at every `context_with_system`. */
	recallBlock: string | null;
	/** Record (b), the committed one. */
	carrier: CarrierRecord | null;
	/** The next record the last payload call computed. */
	nextCarrier: CarrierRecord | null;
	applied: AppliedPlacement | null;
	/** The placement of the request the latest assistant response answered, copied at every `message_end`. */
	responsePlacement: AppliedPlacement | null;
}
