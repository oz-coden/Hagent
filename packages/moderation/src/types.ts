export interface Classification {
  flagged: boolean;
  categories: Readonly<Record<string, boolean>>;
  scores: Readonly<Record<string, number>>;
}

export type Stage = "input" | "output";
export interface Context {
  stage: Stage;
  signal: AbortSignal;
}

export type Classifier = (
  text: string,
  context: Context,
) => Promise<Classification>;

export type Decision = "allow" | "block" | "review";
export type Policy = (
  result: Classification,
  context: Context,
) => Decision | Promise<Decision>;

export type Failure = "block" | "review" | "unavailable" | "unsupported";

/** Safe to report without disclosing prompts, scores or upstream errors. */
export class ModerationError extends Error {
  override name = "ModerationError";
  constructor(
    readonly stage: Stage,
    readonly reason: Failure,
    readonly status?: number,
  ) {
    super("Moderation " + stage + ": " + reason);
  }
}
