import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {serveDashboard} from "../src/dashboard.mjs";
import {openTaskStore} from "../src/task-store.mjs";
test("dashboard is opt-in, authenticated, and exposes only actual projection",async()=>{
  const store=openTaskStore();
  store.record({repository:"test/repo",pull:2,issue:1,mode:"solve",phase:"dispatching",head:"a".repeat(40),iteration:1});
  const server=http.createServer((req,res)=>{if(!serveDashboard(req,res,{store,token:req.url.includes("disabled")?null:"test-token"})){res.writeHead(404);res.end()}});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+server.address().port;
  const headers={authorization:"Basic "+Buffer.from("operator:test-token").toString("base64")};
  try{
    assert.equal((await fetch(origin+"/dashboard")).status,401);
    assert.equal((await fetch(origin+"/dashboard?disabled")).status,404);
    assert.equal((await fetch(origin+"/dashboard/api/tasks",{method:"POST",headers})).status,405);
    const r=await fetch(origin+"/dashboard/api/tasks",{headers});assert.equal(r.status,200);assert.equal(r.headers.get("cache-control"),"no-store");
    const data=await r.json();assert.equal(data.tasks[0].repository,"test/repo");assert.equal(data.tasks[0].phase,"dispatching");
    const page=await fetch(origin+"/dashboard",{headers});assert.equal(page.status,200);assert.match(await page.text(),/Engineering operations/);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));store.close()}
});
