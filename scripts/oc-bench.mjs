// Opt-in, real free-model worker benchmark. Never uses a live target repository or credentials.
import {mkdtemp, mkdir, writeFile, readFile, cp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {runProcess} from "../src/process.mjs";
import {buildOpenCodeEnvironment} from "../src/opencode.mjs";

const controlRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const model=process.env.OC_BENCH_MODEL || "opencode/nemotron-3.5-lightning-free";
if (!/^opencode\/[a-z0-9._-]+-free$/i.test(model)) throw new Error("Only a named free OpenCode model is accepted by this benchmark");
const root=await mkdtemp(path.join(os.tmpdir(),"oc-bench-"));
const repositoryDir=path.join(root,".oc-main-job/repo");
const homeDir=path.join(root,".oc-main-job/home");
const started=Date.now();
const env=buildOpenCodeEnvironment(homeDir);
const run=(command,args,cwd=repositoryDir,options={})=>runProcess(command,args,{cwd,env,...options});
try{
  await mkdir(repositoryDir,{recursive:true});
  await mkdir(path.join(homeDir,".config"),{recursive:true});
  await cp(path.join(controlRoot,"runtime/opencode"),path.join(homeDir,".config/opencode"),{recursive:true});
  await writeFile(path.join(repositoryDir,"package.json"),JSON.stringify({type:"module",scripts:{test:"node --test"}}));
  await writeFile(path.join(repositoryDir,"paginate.mjs"),"export const paginate=(items,page,size)=>items.slice(page*size,(page+1)*size);\n");
  const originalTests='import test from "node:test"; import assert from "node:assert/strict"; import {paginate} from "./paginate.mjs"; test("one-based first page",()=>assert.deepEqual(paginate([1,2,3,4],1,2),[1,2])); test("second page",()=>assert.deepEqual(paginate([1,2,3,4],2,2),[3,4]));\n';
  await writeFile(path.join(repositoryDir,"paginate.test.mjs"),originalTests);
  await run("git",["init","-q"]);await run("git",["add","."]);
  // Disposable synthetic fixture, never pushed or used as project Git history.
  await run("git",["-c","user.name=OC Bench fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture"]);
  const before=await run("npm",["test"],repositoryDir,{rejectOnNonZero:false});
  if(before.code===0)throw Error("Benchmark fixture must fail before repair");
  await writeFile(path.join(root,".oc-main-job/job.json"),JSON.stringify({job:{repository:"fixture/pagination",pullNumber:1,model,agent:"build",mode:"maintenance",risk:"high",allowEdits:true,headBranch:"oc-solve-issue-1",repositoryDir,homeDir,opencodeBin:process.env.OPENCODE_BIN||"opencode",opencodeTimeoutMs:120000,prompt:"Fix the off-by-one bug in paginate.mjs. Page numbering starts at 1. Existing tests must pass and must not be weakened. Run npm test. Keep the fix narrow."}}));
  const worker=await run(process.execPath,[path.join(controlRoot,"src/action-run.mjs")],root,{timeoutMs:360000,rejectOnNonZero:false,maxOutputBytes:1000000});
  const result=JSON.parse(await readFile(path.join(root,".oc-main-job/result.json"),"utf8"));
  const after=await run("npm",["test"],repositoryDir,{rejectOnNonZero:false});
  const testsPreserved=(await readFile(path.join(repositoryDir,"paginate.test.mjs"),"utf8"))===originalTests;
  const pass=worker.code===0&&result.runStatus==="success"&&result.acceptanceVerified===true&&after.code===0&&testsPreserved;
  console.log(JSON.stringify({fixture:"pagination-off-by-one",model:result.effectiveModel||model,passed:pass,beforeFailed:before.code!==0,afterPassed:after.code===0,testsPreserved,workerStatus:result.runStatus,elapsedMs:Date.now()-started}));
  if(!pass){console.error(String(result.error||result.output||worker.stderr).slice(-1200));process.exitCode=1}
}finally{await rm(root,{recursive:true,force:true})}
