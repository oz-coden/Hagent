import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

// Compatibility exports for existing worker hosts.
export { defaults, workerLimits, encode, frames, validateRequest, diagnostic, type Frame, type WorkerLimits } from "@hagent/sandbox";
export function workerPath() {
  return fileURLToPath(new URL("./worker.js", import.meta.url));
}
/** Mount only the compiled worker and its runtime distributions. */
export function workerModules() {
  const modules = [
    "quickjs-emscripten-core",
    "@jitl/quickjs-ffi-types",
    "@jitl/quickjs-wasmfile-release-sync",
  ].map((name) => ({
    name,
    root: dirname(dirname(fileURLToPath(import.meta.resolve(name)))),
  }));
  return [...modules, ...protocolFiles()];
}
import { protocolFiles } from "@hagent/sandbox";
