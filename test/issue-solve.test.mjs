import test from "node:test";
import assert from "node:assert/strict";
import {parseCommand} from "../src/command.mjs";
import {issueSolvePrompt} from "../src/issue-solve.mjs";
import {createInitialMaintenanceCampaignState,beginMaintenanceCampaignIteration,completeMaintenanceCampaignIteration,maintenanceCampaignStateMarker,readMaintenanceCampaignState,isMaintenanceCampaignBranchName,beginAutomaticMaintenanceCampaignIteration} from "../src/campaign-state.mjs";
import {decideMaintenanceCampaignContinuation} from "../src/campaign-scheduler.mjs";
import {classifyMaintenanceCampaignReviewReadiness} from "../src/campaign-review-readiness.mjs";
const model="opencode/nemotron-3.5-lightning-free";
const cfg={allowedModels:new Set([model]),defaultModel:model};
const head="a".repeat(40),next="b".repeat(40);
test("solve command authorizes issue campaign and honors explicit model pin",()=>{
  const auto=parseCommand("/oc solve",cfg);
  assert.equal(auto.mode,"maintenance");assert.equal(auto.solve,true);assert.equal(auto.modelFallback,true);
  assert.equal(parseCommand("/opencode solve model="+model+" fix it",cfg).modelFallback,false);
  assert.throws(()=>parseCommand("/oc solve",{defaultModel:"other/paid",allowedModels:new Set(["other/paid"])}),/No allowlisted free model/);
});
test("issue prompt preserves bounded task context",()=>{
  const prompt=issueSolvePrompt({issueNumber:5,issueTitle:"Fix pagination",issueBody:"x".repeat(20000)},"Keep API compatible");
  assert.match(prompt,/Issue #5: Fix pagination/);assert.match(prompt,/Keep API compatible/);
  assert.ok(prompt.length<=4000);assert.match(prompt,/truncated/);
  assert.equal(isMaintenanceCampaignBranchName("oc-solve-issue-5"),true);
});
test("solve state persists and never marks failed acceptance as review ready",()=>{
  const initial=createInitialMaintenanceCampaignState({issueNumber:5,commentId:1,pullNumber:6,headSha:head,taskPrompt:"fix",model,solve:true,modelFallback:true});
  assert.equal(initial.version,3);
  assert.deepEqual(readMaintenanceCampaignState(maintenanceCampaignStateMarker(initial,"secret"),"secret"),initial);
  const active=beginMaintenanceCampaignIteration(initial,{commentId:1,currentHead:head,maxIterations:4,nowSeconds:123}).state;
  const failed=completeMaintenanceCampaignIteration(active,{commentId:1,iteration:1,expectedHead:head,newHead:head,outcome:"failed"});
  const decision=decideMaintenanceCampaignContinuation({state:failed,currentHead:head,maxIterations:4});
  assert.equal(decision.reason,"issue-acceptance-not-verified");assert.equal(decision.dispatchEligible,true);
  assert.equal(decideMaintenanceCampaignContinuation({state:failed,currentHead:next,maxIterations:4}).dispatchEligible,false);
  assert.equal(decideMaintenanceCampaignContinuation({state:failed,currentHead:head,maxIterations:1}).dispatchEligible,false);
  assert.equal(classifyMaintenanceCampaignReviewReadiness({state:failed,currentHead:head,maxIterations:1}).ownerReviewReady,false);
  const retry=beginAutomaticMaintenanceCampaignIteration(failed,{triggerCommentId:2,currentHead:head,expectedIteration:1,maxIterations:4,nowSeconds:124});
  assert.equal(retry.action,"dispatch");
  const passed=completeMaintenanceCampaignIteration(retry.state,{commentId:2,iteration:2,expectedHead:head,newHead:next,outcome:"verified"});
  assert.equal(passed.acceptance,"verified");assert.equal(passed.expected_head,next);
  assert.equal(decideMaintenanceCampaignContinuation({state:passed,currentHead:next,maxIterations:4}).reason,"evidence-missing");
});
