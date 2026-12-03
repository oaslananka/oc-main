import test from "node:test";
import assert from "node:assert/strict";
import {freeModelCandidates,providerUnavailable} from "../src/model-router.mjs";
test("automatic fallback is bounded, free and allowlisted; explicit model is preserved",()=>{
  const selected="opencode/a-free",allowed=new Set([selected,"opencode/b-free","other/paid","opencode/c-free","opencode/d-free"]);
  assert.deepEqual(freeModelCandidates(selected,allowed,true),[selected,"opencode/b-free","opencode/c-free"]);
  assert.deepEqual(freeModelCandidates(selected,allowed,true,["opencode/c-free","opencode/not-allowed-free"]),["opencode/c-free"]);
  assert.deepEqual(freeModelCandidates("other/paid",allowed,false),["other/paid"]);
});
test("provider failures are distinct from normal task/test failures",()=>{
  assert.equal(providerUnavailable({code:1,stdout:'{"type":"error","error":{"message":"429 rate limit"}}'}),true);
  assert.equal(providerUnavailable({code:1,stdout:'{"type":"text","part":{"text":"unit test quota assertion failed"}}'}),false);
  assert.equal(providerUnavailable({code:0,stderr:"rate limit"}),false);
});
