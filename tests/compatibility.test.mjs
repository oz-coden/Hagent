import test from "node:test";
import assert from "node:assert/strict";
import { matrix } from "../scripts/compatibility.mjs";
const core = "@hagent/core",
  http = "@hagent/provider-http",
  model = "@hagent/model";
test("select latest stable compatible adapter through nested ranges", () => {
  const rows = matrix({
    [core]: [{ version: "0.1.1" }, { version: "0.2.1" }, { version: "0.3.0" }],
    [http]: [
      { version: "0.1.0", dependencies: { [core]: "0.1.1" } },
      { version: "0.2.0", peerDependencies: { [core]: "^0.2.0" } },
    ],
    [model]: [
      { version: "0.4.0", dependencies: { [http]: "^0.2.0" } },
      { version: "0.3.0", dependencies: { [http]: "^0.1.0" } },
      { version: "1.0.0-alpha" },
    ],
  });
  assert.deepEqual(
    rows.map((r) => r.packages.find((p) => p.name === model).match?.version),
    [undefined, "0.4.0", "0.3.0"],
  );
  assert.ok(!rows.some((r) => r.checked));
});
test("missing and cyclic dependencies cannot claim compatibility", () => {
  const [row] = matrix({
    [core]: [{ version: "0.1.0" }],
    [http]: [{ version: "0.1.0", dependencies: { [http]: "*" } }],
    [model]: [{ version: "0.1.0", dependencies: { "@hagent/missing": "*" } }],
  });
  assert.ok(row.packages.every((p) => !p.match));
});
