/** Metadata only. Observers never control admission or execution. */
export interface Measurement {
  kind: string;
  name: string;
  status: "completed" | "failed" | "cancelled";
}
export type Observer = (event: Measurement) => void;
export function notifyMeasurement(
  observer: Observer | undefined,
  event: Measurement,
) {
  if (!observer) return;
  try {
    void Promise.resolve(observer(event)).catch(() => {});
  } catch {
    // A synchronous observer failure must not trigger a retry.
  }
}
