# Isolated language workers

The sandbox client and wire contract live in `@hagent/sandbox` and its dependency-free `hagent-worker` export condition. The manager checks language policy before admission, selects a fixed worker and mounts its runtime files. JavaScript remains the default. Programs only accept JavaScript. The QuickJS package re-exports protocol helpers for existing hosts.

Enable optional languages explicitly on the manager and restrict tool exposure independently in the host.

```js
import { serveSandbox } from "@hagent/sandbox-manager";
import { sandboxClient, execute } from "@hagent/sandbox";
const service = await serveSandbox(socketPath, { extraLanguages: ["typescript", "lua"] });
try {
  await execute(sandboxClient(socketPath, "typescript"), "const x: number = 6; x*x");
  await execute(sandboxClient(socketPath, "lua"), "print(42); return 7");
} finally {
  await service.close();
}
```

TypeScript uses Node's strip-only transform in the isolated process before QuickJS evaluation. Type checking, modules, enums and TSX are unsupported. JavaScript and TypeScript share the QuickJS heap cap.

The experimental Lua worker uses Fengari (Lua 5.3 semantics with 32-bit integers). It opens a restricted base, math and utf8. Use print and one scalar return value. Table literals work, but the table and string libraries, package loading, protected calls, file access, debug and OS libraries are unavailable. Only text chunks are accepted. Lua uses instruction hooks and the worker's OS memory and runtime limits. The QuickJS heap setting does not limit Lua. A hard OS kill may produce a generic failure.

Diagnostics allow only known categories, exception kinds and bounded source positions. Guest-supplied text and stacks are excluded. A location can be absent or inaccurate. Treat diagnostics as hints. Upgrade the three packages together and restart the manager. Test each enabled language under the deployment's actual systemd, namespace and cgroup policies before exposing it.
