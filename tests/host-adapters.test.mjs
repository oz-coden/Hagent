import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { reservationBlock, recoverReservation, settlement, reconcileReservation, meteredRequest } from "@hagent/accounting";
import { retryRequest, runCandidates } from "@hagent/fallback";
import { discordIntake, discordNotification, discordImageFilter } from "@hagent/interface-discord";
import { visibleRows, rankMemories } from "@hagent/memory";
import { immediate } from "@hagent/storage-sqlite";
import { settingsConsole } from "@hagent/config";

test("reservations distinguish missing, free, duplicate and interrupted charges", () => {
  assert.equal(reservationBlock(1,[{key:"x",limit:1,used:0},{key:"y",limit:0,used:0}]),"y");
  assert.throws(()=>reservationBlock(NaN,[]));
  assert.equal(recoverReservation("reserved"),"released");
  assert.equal(recoverReservation("submitted"),"uncertain");
  const base={state:"submitted",cost:null,identified:true,rejected:true};
  assert.equal(settlement(base).state,"uncertain");
  assert.equal(settlement({...base,identified:false}).state,"released");
  assert.equal(settlement({...base,cost:0}).state,"confirmed");
  assert.equal(settlement({...base,cost:3,duplicateOf:"uncertain"}).canonicalCost,3);
  assert.equal(settlement({...base,cost:3,duplicateOf:"confirmed"}).canonicalCost,undefined);
  assert.equal(settlement({...base,state:"released"}),undefined);
  assert.equal(reconcileReservation("uncertain",null),undefined);
  assert.equal(reconcileReservation("uncertain",0).cost,0);
  assert.equal(reconcileReservation("adjusted",9),undefined);
});

test("each retry has its own dispatch record and a refused reservation stops retries",async()=>{
  const signal=new AbortController().signal, records=[];
  let count=0;
  const run=()=>retryRequest({signal,retries:3,delay:()=>0,run:(attempt,stop)=>
    meteredRequest(async request=>{
      request.record({attempt:100});
      throw Error("transport");
    },{signal,round:1},{beforeRequest(){if (++count===3) throw Error("budget");return count;},
      onRequest:r=>records.push([r.attempt,r.reservation])},{attempt,emit:phase=>{if(phase==="rejected")stop();}})});
  await assert.rejects(run(),/budget/);
  assert.deepEqual(records,[[0,1],[1,2]]);
  const events=[];
  const value=await runCandidates(["a","a"],signal,{
    run(model,index){if(!index)throw Error("failed");return model;},
    reason:()=>"failed",next:()=>true,switching:(a,b)=>events.push([a,b]),
  });
  assert.equal(value,"a");
  assert.deepEqual(events,[["a","a"]]);
  await assert.rejects(runCandidates(["a","b"],signal,{
    run(model){throw Error(model);},next:()=>false,reason:()=>"stop",
  }),/^Error: a$/);
});

test("cancellation wins over late retry results", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled");
  const attempts = [];
  await assert.rejects(retryRequest({
    signal: controller.signal, retries: 2, delay: () => 0,
    async run(attempt) {
      attempts.push(attempt);
      controller.abort(reason);
      return "late";
    },
  }), error => error === reason);
  assert.deepEqual(attempts, [0]);
});

test("candidate switching can cancel before the next dispatch", async () => {
  const reason = new Error("cancelled");
  const next = new AbortController();
  const tried = [];
  await assert.rejects(runCandidates(["a", "b"], next.signal, {
    run(model) { tried.push(model); throw Error("failed"); },
    switching: () => next.abort(reason),
    reason: () => "failed", next: () => true,
  }), error => error === reason);
  assert.deepEqual(tried, ["a"]);
});

test("discord intake orders a channel and recovers after failure",async()=>{
  const events=[], ingest=discordIntake((_,id)=>events.push(id));
  const wait=Promise.withResolvers();
  const a=ingest("a",async()=>{await wait.promise;throw Error("x");},"first");
  const b=ingest("a",()=>{events.push("second");},"2");
  await ingest("b",()=>{events.push("other");},"3");
  wait.resolve(); await Promise.all([a,b]);
  assert.deepEqual(events,["other","first","second"]);
  assert.deepEqual(discordNotification("id","x").allowedMentions,{parse:[],users:[]});
  const accepts=discordImageFilter({maxBytes:3,types:["image/png"],origins:["https://cdn.example"]});
  const file={url:"https://cdn.example/attachments/a",contentType:"image/png",size:3};
  assert.ok(accepts(file));
  assert.ok(!accepts({...file,url:"https://cdn.example@evil.example/attachments/a"}));
  assert.ok(!accepts({...file,size:4}));
});

test("memory filters before ranking and rejects duplicate ids",()=>{
  const rows=[{id:"a",text:"ok",scope:"this"},{id:"b",text:"secret",scope:"other"}];
  const policy={scope:"this"};
  const view=visibleRows(rows,policy,r=>r);
  assert.deepEqual(view,[rows[0]]);
  assert.throws(()=>visibleRows([rows[0],rows[0]],policy,r=>r));
  assert.equal(rankMemories(view,{query:"ok",terms:s=>[s,s],text:r=>r.text,
    weight:()=>1,compare:()=>0,limit:1})[0].score,1);
});

test("SQLite writes stay atomic on the supplied connection",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE t(n)");
  assert.throws(()=>immediate(db,()=>{db.exec("INSERT INTO t VALUES(1)");throw Error("failed");}));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM t").get().n,0);
  assert.throws(()=>immediate(db,()=>Promise.resolve()),/synchronous/);
  assert.throws(()=>immediate(db,async()=>{
    db.exec("INSERT INTO t VALUES(2)");
    throw Error("late storage failure");
  }),/synchronous/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM t").get().n,0);
  assert.equal(db.isTransaction,false);
});

test("settings console restricts keys, origin, revision and credentials",async t=>{
  let saved;
  const server=await settingsConsole({keys:["visible"],read:()=>({revision:1,values:{secret:"private"}}),
    write:patch=>{saved=patch;return {revision:2};}});
  t.after(()=>server.close());
  const {origin,hash}=new URL(server.url),url=origin+"/settings";
  const headers={authorization:"Bearer "+hash.slice(1),origin,"content-type":"application/json"};
  const post=(changes,revision=1,from=origin)=>fetch(url,{headers:{...headers,origin:from},method:"POST",body:JSON.stringify({revision,changes})});
  assert.equal((await fetch(url)).status,401);
  assert.doesNotMatch(await (await fetch(url,{headers})).text(),/secret|private/);
  assert.equal((await post({secret:"x"})).status,422);
  assert.equal((await post({},1,"https://other.example")).status,403);
  assert.equal((await post({},0)).status,409);
  assert.equal(saved,undefined);
  assert.equal((await post({visible:null})).status,200);
  assert.equal(saved.changes.visible,null);
});
