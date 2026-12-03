import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {detectNativeChecks,runNativeChecks,nativeChecksPassed} from "../src/native-validation.mjs";
test("native validation executes discovered repo commands and retains evidence",async()=>{
  const root=fileURLToPath(new URL("./fixtures/native-validation/",import.meta.url));
    const checks=await detectNativeChecks(root);
    assert.deepEqual(checks,[{command:"npm",args:["run","test"]},{command:"npm",args:["run","check"]}]);
    const outcomes=await runNativeChecks({repositoryDir:root,homeDir:root,run:async(command,args,options)=>{assert.equal(options.env.DOPPLER_TOKEN,undefined);return {code:args[1]==="test"?0:1,stdout:"test result",stderr:""}}});
    assert.equal(outcomes[0].status,"passed");assert.equal(outcomes[1].status,"failed");assert.equal(nativeChecksPassed(outcomes),false);
});
