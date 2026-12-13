import {writeFileSync,readFileSync} from "node:fs";
writeFileSync("bundle.mjs", "// generated\n"+readFileSync("sum.mjs","utf8"));
const {sum}=await import("./bundle.mjs");
if(sum([])!==0) throw Error("invalid build");
console.log("bundle built");
