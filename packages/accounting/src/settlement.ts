/** Decisions for hosts with an existing transactional ledger. Never write
 * a second ledger. All inputs must be read inside the host's write lock. */
export type ReservationState = "reserved" | "submitted" | "uncertain" |
  "confirmed" | "reconciled" | "adjusted" | "released";

export function validAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function reservationBlock<K>(
  estimate: number, budgets: readonly { key: K; used: number; limit?: number }[],
): K | undefined {
  if (!validAmount(estimate)) throw RangeError("Invalid reservation");
  for (const {key, used, limit} of budgets) {
    if (!validAmount(used) || (limit !== undefined && !validAmount(limit)))
      throw RangeError("Invalid budget");
    if (limit !== undefined && used + estimate > limit) return key;
  }
  return undefined;
}

export function outstanding(state: ReservationState) {
  return state === "reserved" || state === "submitted" || state === "uncertain";
}

export function recoverReservation(state: ReservationState) {
  if (state === "reserved") return "released";
  if (state === "submitted") return "uncertain";
  return undefined;
}

export function settlement(input: {
  state: ReservationState;
  cost: unknown;
  identified: boolean;
  rejected: boolean;
  duplicateOf?: ReservationState;
}) {
  if (input.state !== "reserved" && input.state !== "submitted") return;
  const cost = validAmount(input.cost) ? input.cost : undefined;
  if (input.duplicateOf !== undefined) {
    if (!input.identified) throw Error("Duplicate requires a provider identity");
    return {state: "released", duplicate: true,
      canonicalCost: outstanding(input.duplicateOf) ? cost : undefined} as const;
  }
  if (cost !== undefined) return {state: "confirmed", cost} as const;
  if (!input.identified && input.rejected) return {state: "released", duplicate: false} as const;
  return {state: "uncertain"} as const;
}

export function reconcileReservation(state: ReservationState, cost: number | null) {
  if (cost !== null && !validAmount(cost)) throw RangeError("Invalid reconciled cost");
  return state === "uncertain" && cost !== null ? {state: "reconciled", cost} as const : undefined;
}

export type RequestPhase = "rejected" | "started" | "completed" | "failed";

/** Reserve for each attempt, including retries. The adapter records the actual
 * outcome; an exception alone does not prove a request was never dispatched. */
export async function meteredRequest<D extends { signal: AbortSignal; round: number }, I, R extends object, T>(
  adapter: (request: D & {onDispatch(): void; onMetadata(id: string): void; record(row: R): void}) => Promise<T>,
  details: D,
  meter: {
    beforeRequest(details: D): I | Promise<I>;
    onDispatch?(id: I): void;
    onMetadata?(id: I, generation: string): void;
    onRequest(row: R & {round: number; attempt: number; reservation: I}): void;
  },
  {attempt = 0, emit = () => {}}: {
    attempt?: number; emit?: (phase: RequestPhase, error?: unknown) => void;
  } = {},
) {
  const {signal, round} = details;
  signal.throwIfAborted();
  let reservation: I;
  try {
    reservation = await meter.beforeRequest(details);
  } catch (error) {
    emit("rejected", error);
    throw error;
  }
  try {
    emit("started");
    const value = await adapter({...details,
      onDispatch: () => meter.onDispatch?.(reservation),
      onMetadata: id => meter.onMetadata?.(reservation, id),
      record: row => meter.onRequest({...row, round, attempt, reservation}),
    });
    signal.throwIfAborted();
    emit("completed");
    return value;
  } catch (error) {
    emit("failed", error);
    throw error;
  }
}
