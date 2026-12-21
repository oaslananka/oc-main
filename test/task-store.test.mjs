import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {openTaskStore} from "../src/task-store.mjs";
const repo="test/project",head="a".repeat(40);
test("task store survives restart with deduplication, queue and projection",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"oc-state-test-"));
  const file=path.join(dir,"state.sqlite");
  let store;
  try {
    store=openTaskStore(file);store.remember("delivery-1");
    store.record({repository:repo,pull:3,issue:2,mode:"solve",phase:"dispatching",head,iteration:1});
    store.enqueue({repository:repo,head},0);store.close();
    store=openTaskStore(file);assert.equal(store.seen("delivery-1"),true);
    assert.equal(store.snapshot().tasks[0].phase,"dispatching");
    const first=store.next();assert.equal(first.head,head);
    store.enqueue({repository:repo,head},0);store.complete(first);
    const later=store.next();assert.ok(later);assert.notEqual(first.generation,later.generation);
    store.complete(later);assert.equal(store.next(),null);
    store.record({repository:repo,pull:3,issue:2,mode:"solve",phase:"owner-review-ready",head,iteration:2});
    assert.equal(store.snapshot().tasks[0].iteration,2);assert.equal(store.unsettled().length,0);
  }finally{store?.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test("queue rejects malformed identities",()=>{const store=openTaskStore();try{assert.throws(()=>store.enqueue({repository:"bad",head},0));assert.throws(()=>store.enqueue({repository:repo,head:"bad"},0))}finally{store.close()}});
