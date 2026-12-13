import assert from "node:assert/strict";
import { sum } from "./sum.mjs";
assert.equal(sum([3, 5]), 8);
assert.equal(sum([]), 0);
console.log("sum tests passed");
