import assert from "node:assert/strict";
import { sum } from "./dist/sum.mjs";
assert.equal(sum([]), 0);
assert.equal(sum([3, 4]), 7);
console.log("all checks passed");
