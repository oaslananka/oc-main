import { readFile, lstat } from "node:fs/promises";
import path from "node:path";
import { runProcess } from "./process.mjs";
import { buildOpenCodeEnvironment } from "./opencode.mjs";

export async function detectNativeChecks(repositoryDir) {
  const regular=async name=>{try{return (await lstat(path.join(repositoryDir,name))).isFile()}catch{return false}};
  if (await regular("package.json")) {
    try {
      const pkg=JSON.parse(await readFile(path.join(repositoryDir,"package.json"),"utf8"));
      const manager = await regular("pnpm-lock.yaml") ? "pnpm" : await regular("yarn.lock") ? "yarn" : "npm";
      const scripts = pkg.scripts || {};
      return ["test","check"].filter(name=>typeof scripts[name]==="string" && scripts[name].trim() && !/no test specified/i.test(scripts[name])).map(name=>({command:manager,args:["run",name]}));
    } catch { return []; }
  }
  if (await regular("go.mod")) return [{command:"go",args:["test","./..."]}];
  if (await regular("Cargo.toml")) return [{command:"cargo",args:["test"]}];
  // Other stacks are evaluated by the QA agent and target CI. Do not guess environment setup.
  return [];
}
export async function runNativeChecks({repositoryDir,homeDir,timeoutMs=180000,run=runProcess}) {
  const checks=await detectNativeChecks(repositoryDir);
  const results=[];
  for(const check of checks){
    try {
      const r=await run(check.command,check.args,{cwd:repositoryDir,env:buildOpenCodeEnvironment(homeDir),timeoutMs,maxOutputBytes:500000,rejectOnNonZero:false});
      results.push({command:[check.command,...check.args].join(" "),status:r.code===0?"passed":"failed",output:(r.stdout+"\n"+r.stderr).slice(-4000)});
    }catch(e){results.push({command:[check.command,...check.args].join(" "),status:"failed",output:String(e.message).slice(-1000)})}
  }
  return results;
}
export function nativeChecksPassed(results){return results.every(r=>r.status==="passed")}
