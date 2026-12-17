import {createServer} from "node:http";
import {randomBytes, timingSafeEqual} from "node:crypto";
import {once} from "node:events";

export interface EditableSettings {
  revision: number;
  keys: readonly string[];
  values: Record<string, string>;
  inherited?: Record<string, string>;
}
export interface SettingsPatch {
  revision: number;
  changes: Record<string, string | null>;
}

const html = `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hagent 設定</title><link rel="stylesheet" href="/settings.css">
<main><h1>設定</h1><p>上書きを外すと継承に戻ります。秘密情報は入力しないでください。</p>
<p role="status" id="status"></p><div id="fields"></div><button disabled id="save">変更を保存</button></main>
<script src="/settings.js"></script></html>`;
const css = `:root{color-scheme:light dark;font:16px/1.6 system-ui}
main{max-width:44rem;margin:2rem auto;padding:0 1rem}section{margin:1rem 0}
textarea{display:block;width:100%;box-sizing:border-box;min-height:5rem;padding:.6rem;font:inherit}
button{padding:.6rem 1rem;font:inherit}strong{overflow-wrap:anywhere;margin-right:1rem}`;
const js = `'use strict';
const el=name=>document.createElement(name), token=location.hash.slice(1);
history.replaceState(null,'','/');
const save=document.querySelector('#save'), statusText=document.querySelector('#status'), fields=document.querySelector('#fields');
async function api(body){
  const response=await fetch('/settings',{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,
    ...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  if(!response.ok)throw Error(response.status===409?'別の変更があります。最新の設定を読み直してください。':'設定の読み込みまたは保存に失敗しました。');
  return response.json();
}
async function load(){
  const state=await api(), edits=new Map();
  fields.replaceChildren();
  statusText.textContent='保存版 '+state.revision;
  for(const key of state.keys){
    const section=el('section'), title=el('strong'), label=el('label'), check=el('input'), input=el('textarea');
    title.textContent=key;
    check.type='checkbox';check.checked=Object.hasOwn(state.values,key);
    label.append(check,'上書き');
    const inherited=Object.hasOwn(state.inherited||{},key)?state.inherited[key]:'';
    let draft=check.checked?state.values[key]:inherited;
    input.setAttribute('aria-label',key);
    function display(){input.disabled=!check.checked;input.value=check.checked?draft:inherited;}
    function edit(){
      const value=check.checked?draft:null;
      if(value===(Object.hasOwn(state.values,key)?state.values[key]:null))edits.delete(key);
      else edits.set(key,value);
      save.disabled=!edits.size;
    }
    check.onchange=()=>{display();edit();};input.oninput=()=>{draft=input.value;edit();};
    display();section.append(title,label,input);fields.append(section);
  }
  save.onclick=async()=>{
    save.disabled=true;fields.inert=true;
    try{await api({revision:state.revision,changes:Object.fromEntries(edits)});await load();}
    catch(error){statusText.textContent=error.message;save.disabled=false;}
    finally{fields.inert=false;}
  };
}
load().catch(error=>{statusText.textContent=error.message;});`;

type Asset = {data: string | Uint8Array; type: string};
const defaults = new Map<string, Asset>([
  ["/", {data: html, type:"text/html"}],
  ["/settings.css", {data: css, type:"text/css"}],
  ["/settings.js", {data: js, type:"text/javascript"}],
]);

/** Loopback transport. Custom assets are public, trusted and static.
 * Hosts must authorize the projected snapshot and validate every write. */
export async function settingsServer(options: {
  snapshot(): unknown;
  update(body: unknown): {revision: number};
  assets?: ReadonlyMap<string, Asset>;
  port?: number;
  ttl?: number;
  maxBytes?: number;
}) {
  const {port = 0, ttl = 1800000, maxBytes = 262144, assets = defaults} = options;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 2147483647 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 || assets.has("/settings"))
    throw Error("Invalid console options");
  const token = randomBytes(32).toString("hex");
  const auth = Buffer.from("Bearer " + token);
  const server = createServer({requestTimeout:15000, headersTimeout:10000}, async (req, res) => {
    const send = (status: number, data: string | Uint8Array = "", mime = "application/json") => {
      res.writeHead(status, {"Content-Type": mime + "; charset=utf-8", "Cache-Control":"no-store",
        "Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        "Referrer-Policy":"no-referrer", "X-Content-Type-Options":"nosniff", "Cross-Origin-Resource-Policy":"same-origin"});
      res.end(data);
    };
    const host = "127.0.0.1:" + req.socket.localPort;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) return send(403);
    const file = assets.get(req.url ?? "");
    if (req.method === "GET" && file) return send(200, file.data, file.type);
    if (req.url !== "/settings") return send(404);
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== auth.length || !timingSafeEqual(supplied, auth)) return send(401);
    try {
      if (req.method === "POST") {
        if (req.headers.origin !== "http://" + host || req.headers["content-type"] !== "application/json") return send(403);
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          if ((bytes += chunk.length) > maxBytes) return send(413);
          chunks.push(chunk);
        }
        const {revision} = options.update(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        return send(200, JSON.stringify({revision}));
      }
      if (req.method !== "GET") return send(405);
      return send(200, JSON.stringify(options.snapshot()));
    } catch (error) {
      send(error instanceof Error && (error.message === "Stale revision" ||
        ("code" in error && error.code === "EEXIST")) ? 409 : 422);
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const closed = once(server, "close");
  function close() { server.close(); server.closeAllConnections(); return closed; }
  const timer = setTimeout(close, ttl);
  server.once("close", () => clearTimeout(timer));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing address");
  return {url:"http://127.0.0.1:" + address.port + "/#" + token, close, closed};
}

/** Default editor only serializes explicitly editable string fields. */
export function settingsConsole(options: {
  keys: readonly string[];
  read(): Omit<EditableSettings, "keys">;
  write(patch: SettingsPatch): {revision: number};
  port?: number;
  ttl?: number;
}) {
  const keys = new Set(options.keys);
  const project = (row: Record<string, string>) =>
    Object.fromEntries([...keys].filter(k => Object.hasOwn(row,k)).map(k => [k,row[k]]));
  return settingsServer({
    ...options,
    snapshot() {
      const {revision, values, inherited = {}} = options.read();
      return {revision, keys:[...keys], values:project(values), inherited:project(inherited)};
    },
    update(body) {
      if (!body || typeof body !== "object") throw Error("Invalid edit");
      const {revision, changes} = body as SettingsPatch;
      if (!Number.isSafeInteger(revision) || !changes || typeof changes !== "object" || Array.isArray(changes) ||
          Object.entries(changes).some(([k,v]) => !keys.has(k) || (v !== null && typeof v !== "string")))
        throw Error("Invalid edit");
      if (options.read().revision !== revision) throw Error("Stale revision");
      return options.write({revision, changes});
    },
  });
}
