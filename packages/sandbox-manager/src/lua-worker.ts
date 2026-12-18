// One process per evaluation. Only the manager selects this entry point.
import { createRequire } from "node:module";
import { encode, frames, validateRequest, workerLimits, type WorkerLimits, type Frame } from "@hagent/sandbox/protocol";

function evaluate(frame: Frame, limits:WorkerLimits) {
  const {code,program} = validateRequest(frame,limits);
  if (program || frame.language !== "lua") throw Error("Unexpected language");
  // The aggregate lualib imports debug and host I/O even if never opened.
  const require=createRequire(import.meta.url);
  const lua=require("fengari/src/lua.js"),aux=require("fengari/src/lauxlib.js");
  const {to_luastring:str}=require("fengari/src/fengaricore.js");
  const {luaopen_base}=require("fengari/src/lbaselib.js");
  const {luaopen_math}=require("fengari/src/lmathlib.js");
  const {luaopen_utf8}=require("fengari/src/lutf8lib.js");
  const L = aux.luaL_newstate();
  const logs:string[]=[];
  let bytes=2, expired=false, overflow=false;
  const deadline=performance.now()+limits.cpuMs;
  const fail=(code:string)=>({ok:false,code});
  try {
    for (const [name,open] of [["_G",luaopen_base],["math",luaopen_math],["utf8",luaopen_utf8]]) {
      aux.luaL_requiref(L,str(name),open,1);
      lua.lua_pop(L,1);
    }
    for (const key of ["load","loadfile","dofile","collectgarbage","pcall","xpcall"]) {
      lua.lua_pushnil(L);
      lua.lua_setglobal(L,str(key));
    }
    function display(index:number) {
      if (lua.lua_type(L,index)===lua.LUA_TSTRING || lua.lua_type(L,index)===lua.LUA_TNUMBER)
        return String(lua.lua_tojsstring(L,index));
      if (lua.lua_isboolean(L,index)) return String(lua.lua_toboolean(L,index));
      if (lua.lua_isnil(L,index)) return "nil";
      return "[value]";
    }
    lua.lua_pushjsfunction(L,()=>{
      let line="";
      for(let i=1;i<=lua.lua_gettop(L);i++){
        line+=(i>1?"\t":"")+display(i);
        if(line.length>limits.logBytes){overflow=true;return aux.luaL_error(L,str("output"));}
      }
      bytes+=Buffer.byteLength(JSON.stringify(line))+(logs.length?1:0);
      if(bytes>limits.logBytes){overflow=true;return aux.luaL_error(L,str("output"));}
      logs.push(line);
      return 0;
    });
    lua.lua_setglobal(L,str("print"));
    lua.lua_sethook(L,()=>{
      if(performance.now()>=deadline){expired=true;aux.luaL_error(L,str("timeout"));}
    },lua.LUA_MASKCOUNT,1000);
    const src=str(code);
    if(aux.luaL_loadbufferx(L,src,src.length,str("@guest.lua"),str("t"))!==lua.LUA_OK)
      return { ...fail("SYNTAX_ERROR"),kind:"LuaError" };
    const status=lua.lua_pcall(L,0,1,0);
    if(expired || performance.now()>=deadline)return fail("TIMEOUT");
    if(overflow)return fail("OUTPUT_LIMIT");
    if(status!==lua.LUA_OK) {
      const at=/^guest\.lua:(\d+):/.exec(lua.lua_tojsstring(L,-1)??"");
      return {...fail("RUNTIME_ERROR"),kind:"LuaError",...(at&&{line:Number(at[1])})};
    }
    const result=display(-1);
    if(Buffer.byteLength(JSON.stringify(result))>limits.outputBytes)return fail("OUTPUT_LIMIT");
    return {ok:true,result,stdout:logs};
  } finally {lua.lua_close(L);}
}
if(import.meta.main){
  const limits=workerLimits(JSON.parse(process.argv[2]??"{}"));
  try {
    const first=await frames(process.stdin,limits.frameBytes).next();
    if(first.done)throw Error("No input");
    process.stdout.write(encode(evaluate(first.value,limits),limits.frameBytes));
  } catch {
    process.stdout.write('{"ok":false}\n');
  } finally {process.stdin.destroy();}
}
