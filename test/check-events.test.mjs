import test from "node:test";
import assert from "node:assert/strict";
import {extractCompletedCheckEvent,observeCampaignsForHead} from "../src/check-events.mjs";
const repo="test/project",head="a".repeat(40);
test("completed checks produce exact repository/head; requested/running/malformed do not",()=>{
  for(const kind of ["check_run","check_suite","workflow_run"]){
    const payload={action:"completed",repository:{full_name:repo},[kind]:{head_sha:head}};
    assert.deepEqual(extractCompletedCheckEvent(kind,payload),{repository:repo,head});
    assert.equal(extractCompletedCheckEvent(kind,{...payload,action:"requested"}),null);
  }
  assert.equal(extractCompletedCheckEvent("check_run",{action:"completed",repository:{full_name:repo},check_run:{head_sha:"bad"}}),null);
});
test("event only observes campaign PRs with matching exact head",async()=>{
  const observed=[];
  const matched=await observeCampaignsForHead({config:{},event:{repository:repo,head},
    tokenImpl:async()=>"token",listImpl:async()=>[
      {number:1,head:{sha:head},body:"oc-main-maintenance-campaign-state:"},
      {number:2,head:{sha:"b".repeat(40)},body:"oc-main-maintenance-campaign-state:"},
      {number:3,head:{sha:head},body:"ordinary PR"},
    ],observePullImpl:async x=>observed.push(x.pullNumber)});
  assert.equal(matched,1);assert.deepEqual(observed,[1]);
});
