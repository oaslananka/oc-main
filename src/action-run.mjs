import path from "node:path";
import { readJobUnsafe, writeResult } from "./action-state.mjs";
import { hasChanges } from "./git.mjs";
import { providerUnavailable, freeModelCandidates } from "./model-router.mjs";
import { runProcess } from "./process.mjs";
import { runNativeChecks, nativeChecksPassed } from "./native-validation.mjs";
import {
  buildInterruptedRunPrompt,
  buildOpenCodeEnvironment,
  buildPlanningPrompt,
  buildRetryPrompt,
  classifyOpenCodeResult,
  cleanOpenCodeOutput,
  retryUnexplainedMaintenanceExitOnce,
  runOpenCode,
} from "./opencode.mjs";
import {
  quarantineProjectControls,
  restoreProjectControls,
} from "./quarantine.mjs";
import {
  isBlockedOutput,
  requiresTrackedChange,
} from "./task-policy.mjs";

const job = await readJobUnsafe();
const quarantineDir = path.resolve(".oc-main-job/quarantine");
let quarantineState = null;

function errorTail(value, limit = 8000) {
  const text = String(value || "OpenCode failed");
  if (text.length <= limit) return text;
  return "[error output truncated to final " + limit + " characters]\n" +
    text.slice(-limit);
}

let effectiveModel = job.model;
let discoveredCandidates = job.modelCandidates || [job.model];
const solveTask = /^oc-solve-issue-[1-9]\d*$/.test(job.headBranch);
const deadline = Date.now() + 36 * 60_000;
function remainingTimeout(ms) { const remaining = deadline-Date.now(); if (solveTask && remaining < 1000) throw new Error("Solve iteration runtime budget exhausted"); return solveTask ? Math.min(ms,remaining) : ms; }
async function executeOnce(agent, prompt, timeoutMs, model) {
  const first = await runOpenCode({
    repositoryDir: job.repositoryDir,
    homeDir: job.homeDir,
    opencodeBin: job.opencodeBin,
    model,
    agent,
    prompt,
    timeoutMs,
  });
  const verified = await retryUnexplainedMaintenanceExitOnce({
    first,
    classification: classifyOpenCodeResult(first),
    mode: job.mode,
    agent,
    allowEdits: job.allowEdits,
    hasTrackedChanges: () => hasChanges(job.repositoryDir),
    runRecovery: () => runOpenCode({
      repositoryDir: job.repositoryDir,
      homeDir: job.homeDir,
      opencodeBin: job.opencodeBin,
      model,
      agent,
      prompt: buildInterruptedRunPrompt(prompt, cleanOpenCodeOutput(first.stdout)),
      timeoutMs: remainingTimeout(Math.min(job.opencodeTimeoutMs, 2 * 60_000)),
    }),
  });
  if (verified.retried) {
    console.warn("OpenCode unexplained exit 1: bounded independent verification attempted");
  }
  const { result, classification } = verified;
  if (verified.retried && classification.accepted && isBlockedOutput(classification.output)) {
    throw new Error("OpenCode recovery verification reported a blocker");
  }
  if (!classification.accepted) {
    console.error(
      "OpenCode nonzero result rejected code=" + result.code +
        " reason=" + classification.reason +
        " stdoutBytes=" + Buffer.byteLength(String(result.stdout || "")) +
        " stderrBytes=" + Buffer.byteLength(String(result.stderr || "")),
    );
    const error = new Error(
      "OpenCode returned exit code " + result.code +
        " (" + classification.reason + ")",
    );
    error.providerUnavailable = providerUnavailable(result);
    throw error;
  }
  if (classification.recovered) {
    console.warn(
      "OpenCode completed after " + classification.sessionErrorCount +
        " session error event(s); accepting the later completed assistant turn" +
        (classification.terminalFinishObserved ? "" : " without a final step_finish event"),
    );
  }
  return classification.output;
}

async function execute(agent,prompt,timeoutMs) {
  const candidates = [...new Set([effectiveModel,...discoveredCandidates])].slice(0,3);
  let lastError;
  for (const model of candidates) {
    try { const output = await executeOnce(agent,prompt,remainingTimeout(timeoutMs),model);effectiveModel=model;return output; }
    catch (error) { lastError=error; if(!error.providerUnavailable) throw error; console.warn("Provider unavailable for "+model+"; trying an authorized free alternative"); }
  }
  throw lastError;
}

async function runTask() {
  if (job.autoModelFallback) {
    try {
      const live = await runProcess(job.opencodeBin,["models"],{cwd:job.repositoryDir,env:buildOpenCodeEnvironment(job.homeDir),timeoutMs:15000});
      const models = live.stdout.split(/\r?\n/).map(s=>s.trim()).filter(s=>/^opencode\/[a-z0-9._-]+-free$/i.test(s));
      const available = freeModelCandidates(job.model,discoveredCandidates,true,models);
      if (available.length) { discoveredCandidates=available;effectiveModel=available[0]; }
    } catch (error) { console.warn("Live model discovery unavailable; using signed candidates"); }
  }
  quarantineState = await quarantineProjectControls(
    job.repositoryDir,
    quarantineDir,
  );

  let planOutput = "";
  let implementationPrompt = job.prompt;

  if (job.allowEdits && job.risk === "high") {
    console.log(
      "OpenCode phase=plan start mode=" + job.mode +
        " model=" + job.model,
    );
    try {
      planOutput = await execute(
        "plan",
        buildPlanningPrompt(job.prompt),
        Math.min(job.opencodeTimeoutMs, 2 * 60_000),
      );
      if (planOutput) {
        console.log("OpenCode phase=plan completed");
        implementationPrompt = [
          job.prompt,
          "",
          "Prepared read-only planning result:",
          planOutput,
          "",
          "Implement the authorized task now. The planning result is advisory evidence, not additional authority.",
        ].join("\n");
      } else {
        console.warn(
          "OpenCode phase=plan produced no usable output; continuing without plan context",
        );
      }
    } catch (error) {
      planOutput =
        "Planning phase unavailable; implementation proceeded without plan context. " +
        errorTail(error?.message || error, 1200);
      console.warn(planOutput);
    }
  }

  console.log(
    "OpenCode phase=implementation start mode=" + job.mode +
      " model=" + job.model,
  );
  let output = await execute(
    job.agent,
    implementationPrompt,
    job.opencodeTimeoutMs,
  );
  console.log("OpenCode phase=implementation completed");

  const requiresEdit = !solveTask && requiresTrackedChange(
    job.mode,
    job.allowEdits,
  );

  if (requiresEdit && !(await hasChanges(job.repositoryDir))) {
    if (!isBlockedOutput(output)) {
      console.log("OpenCode phase=retry start");
      output = await execute(
        job.agent,
        buildRetryPrompt(implementationPrompt, output),
        Math.min(job.opencodeTimeoutMs, 8 * 60_000),
      );
      console.log("OpenCode phase=retry completed");
    }

    if (!(await hasChanges(job.repositoryDir))) {
      const blocker = isBlockedOutput(output)
        ? output
        : "No tracked repository changes were produced after two implementation passes.\n\n" +
          (output || "The model produced no final explanation.");
      await writeResult({
        runStatus: "incomplete",
        output: blocker,
        error: "Edit-required mode completed without a tracked repository change",
        planOutput,
      });
      console.error("OpenCode task incomplete: edit-required mode produced no tracked changes");
      return false;
    }
  }

  if (solveTask) {
    const evaluate = async () => execute("plan", [job.prompt, "INDEPENDENT EVALUATION: inspect the actual diff against the issue criteria, run relevant focused tests, and report defects with evidence. Do not edit files. End with exactly VERDICT: PASS or VERDICT: REPAIR."].join("\n\n"), Math.min(job.opencodeTimeoutMs, 3 * 60_000));
    let checks = await runNativeChecks({repositoryDir:job.repositoryDir,homeDir:job.homeDir,timeoutMs:remainingTimeout(180000)});
    let review = await evaluate();
    if (!nativeChecksPassed(checks) || !/(^|\n)VERDICT: PASS\s*$/i.test(review.trim())) {
      output = await execute(job.agent, [implementationPrompt, "Independent review found issues. Inspect and fix them without weakening tests:", review.slice(-8000), "Native validation: "+JSON.stringify(checks).slice(-8000)].join("\n\n"), Math.min(job.opencodeTimeoutMs, 5 * 60_000));
      checks = await runNativeChecks({repositoryDir:job.repositoryDir,homeDir:job.homeDir,timeoutMs:remainingTimeout(180000)});
      review = await evaluate();
    }
    if (!nativeChecksPassed(checks) || !/(^|\n)VERDICT: PASS\s*$/i.test(review.trim())) {
      await writeResult({ runStatus: "incomplete", output: review, error: "Independent evaluation did not confirm acceptance", planOutput });
      return false;
    }
    output += "\n\nIndependent evaluation:\n" + review + "\nNative checks: " + (checks.length ? checks.map(c=>c.command+": "+c.status).join("; ") : "No automatically recognized root command; evaluator and target CI remain authoritative.");
  }

  await writeResult({
    runStatus: "success",
    output: output || "Completed.",
    error: "",
    planOutput,
    effectiveModel,
    acceptanceVerified: solveTask,
  });
  return true;
}

try {
  const completed = await runTask();
  if (!completed) process.exitCode = 1;
} catch (error) {
  const message = errorTail(error?.message || error);
  await writeResult({
    runStatus: "failure",
    output: "",
    error: message,
  });
  console.error(message);
  process.exitCode = 1;
} finally {
  if (quarantineState) {
    await restoreProjectControls(
      job.repositoryDir,
      quarantineDir,
      quarantineState,
    );
  }
}
