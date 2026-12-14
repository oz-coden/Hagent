import { run, type Options, type Result } from "@hargeness/core";

export interface Terminal {
  output?(text: string): void;
  progress?(text: string): void;
}

// Do not let model output issue terminal control sequences.
function plain(text: string) {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** One CLI invocation. The host owns argument parsing and exit codes. */
export async function cli(
  prompt: string,
  options: Options,
  terminal: Terminal = {},
): Promise<Result> {
  const {
    output = (text) => process.stdout.write(text),
    progress = (text) => process.stderr.write(text),
  } = terminal;
  const interrupt = new AbortController();
  const cancel = () => interrupt.abort();
  const signal = options.signal
    ? AbortSignal.any([interrupt.signal, options.signal])
    : interrupt.signal;
  let newline = false;
  process.on("SIGINT", cancel);
  try {
    const result = await run(prompt, {
      ...options,
      signal,
      onEvent(event) {
        options.onEvent?.(event);
        if (event.type === "text") {
          output(plain(event.delta));
          newline = !event.delta.endsWith("\n");
        }
        if (event.type === "tool-start") {
          if (newline) {
            output("\n");
            newline = false;
          }
          progress("[tool] " + plain(event.call.name) + "\n");
        }
      },
    });
    if (newline) output("\n");
    if (result.status !== "completed")
      progress(
        plain("[" + result.status + "] " + (result.error?.message ?? "")) +
          "\n",
      );
    return result;
  } finally {
    process.off("SIGINT", cancel);
  }
}
