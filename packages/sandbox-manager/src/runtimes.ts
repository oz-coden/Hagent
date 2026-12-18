import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {dirname} from "node:path";
import {protocolFiles,type Language} from "@hagent/sandbox";
import {workerPath,workerModules} from "@hagent/sandbox-quickjs";

// All entry points and dependency mounts are chosen here, never by guest input.
export function runtimeFiles(language:Language){
  if(language==="javascript" || language==="typescript")
    return {worker:workerPath(),modules:[...workerModules(),...protocolFiles()],index:true};
  if(language!=="lua")throw Error("Unsupported runtime");
  const require=createRequire(import.meta.url);
  const deps=[{name:"fengari/src",root:dirname(require.resolve("fengari"))}];
  return {worker:fileURLToPath(new URL("./lua-worker.js",import.meta.url)),
    modules:[...deps,...protocolFiles()],index:false};
}
