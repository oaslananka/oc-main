import http from "node:http";
import { loadConfig } from "./config.mjs";
import { parseCommand } from "./command.mjs";
import { issueSolvePrompt } from "./issue-solve.mjs";
import { readMaintenanceCampaignState } from "./campaign-state.mjs";
import { openTaskStore } from "./task-store.mjs";
import { extractCompletedCheckEvent, observeCampaignForPull, observeCampaignsForHead } from "./check-events.mjs";
import { serveDashboard } from "./dashboard.mjs";
import { evaluateAutomaticMaintenanceWakeup } from "./campaign-auto.mjs";
import { createSignedJob, wrapSignedJob } from "./dispatch.mjs";
import { createKeyedSerialExecutor } from "./keyed-lock.mjs";
import { controllerRouteKey } from "./controller-route.mjs";
import {
  abortMaintenanceCampaignDispatch,
  beginMaintenanceCampaignDispatch,
  createOrReuseMaintenanceCampaign,
  dispatchRepositoryEvent,
} from "./github.mjs";
import {
  extractCampaignStatusTrigger,
  extractIssueCommentTrigger,
  extractPullRequestTrigger,
  verifyWebhookSignature,
} from "./webhook.mjs";

const config = loadConfig();
const taskStore = openTaskStore(process.env.OC_STATE_DB || ":memory:");
const routeSerial = createKeyedSerialExecutor();

function isDuplicate(id) { return taskStore.seen(id); }
function rememberDelivery(id) { taskStore.remember(id); }
function recordTask(task) {
  try { taskStore.record(task); }
  catch (error) { console.error("Task projection failed", error.message); }
}

let draining = false;
let reconciling = false;
async function drainCheckEvents() {
  if (draining) return;
  draining = true;
  try {
    for (let n = 0; n < 4; n++) {
      const event = taskStore.next();
      if (!event) break;
      try {
        await routeSerial.run(controllerRouteKey({repository:event.repository,maintenance:true}),
          () => observeCampaignsForHead({config,event,store:taskStore}));
        taskStore.complete(event);
      } catch (error) {
        console.warn("Check event reconciliation failed:", error.message);
        taskStore.retry(event);
      }
    }
  } finally { draining = false; }
}
async function reconcileTasks() {
  if (reconciling) return;
  reconciling = true;
  try {
    for (const task of taskStore.unsettled(6)) {
      try {
        await routeSerial.run(controllerRouteKey({repository:task.repository,maintenance:true}),
          () => observeCampaignForPull({config,repository:task.repository,pullNumber:task.pull,store:taskStore}));
      } catch (error) { console.warn("Task reconciliation failed:", error.message); }
    }
  } finally { reconciling = false; }
}
setInterval(() => void drainCheckEvents().catch(console.error), 2000).unref();
setInterval(() => void reconcileTasks().catch(console.error), 60000).unref();

async function readBody(request, maxBytes = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Webhook payload too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function respond(response, status, body = "") {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function campaignDispatchBody(reason) {
  if (reason === "busy") return "campaign busy\n";
  if (reason === "stale") return "campaign stale\n";
  if (reason === "duplicate") return "duplicate\n";
  return "campaign closed\n";
}

function acceptedTrigger(eventName, payload) {
  const pullTrigger = extractPullRequestTrigger(eventName, payload);
  const issueTrigger = pullTrigger
    ? null
    : extractIssueCommentTrigger(eventName, payload);
  return {
    pullTrigger,
    issueTrigger,
    trigger: pullTrigger || issueTrigger,
  };
}

function campaignPrompt(command, campaignDispatch, sourceIssue) {
  return {
    ...command,
    prompt:
      `Maintenance campaign originated from issue #${sourceIssue}; ` +
      `trusted iteration ${campaignDispatch.iteration}/${campaignDispatch.maxIterations}. ` +
      command.prompt,
  };
}

async function routeIssueCommand(issueTrigger, command) {
  if (!issueTrigger.issueNumber || command.mode !== "maintenance") {
    return { response: { status: 202, body: "ignored\n" } };
  }

  if (command.solve && issueTrigger.issueState === "closed") {
    return { response: { status: 202, body: "issue closed\n" } };
  }
  if (command.solve) command = { ...command, prompt: issueSolvePrompt(issueTrigger, command.prompt) };
  const campaign = await createOrReuseMaintenanceCampaign(config, {
    repository: issueTrigger.repository,
    issueNumber: issueTrigger.issueNumber,
    commentId: issueTrigger.commentId,
    taskPrompt: command.prompt,
    model: command.model,
    solve: command.solve === true,
    issueTitle: issueTrigger.issueTitle,
    modelFallback: command.modelFallback === true,
  });
  if (!campaign.pullRequest?.number) {
    throw new Error("Maintenance campaign pull request is unavailable");
  }
  if (campaign.terminal || campaign.pullRequest.state !== "open") {
    return { response: { status: 202, body: "campaign closed\n" } };
  }

  let workerTrigger = {
    ...issueTrigger,
    pullNumber: campaign.pullRequest.number,
    triggerKind: "owner-comment",
  };
  const campaignDispatch = await beginMaintenanceCampaignDispatch(config, {
    repository: workerTrigger.repository,
    pullNumber: workerTrigger.pullNumber,
    commentId: workerTrigger.commentId,
    solveTask: command.solve ? command : null,
  });
  if (!campaignDispatch.dispatch) {
    return {
      response: {
        status: 202,
        body: campaignDispatchBody(campaignDispatch.reason),
      },
    };
  }
  workerTrigger = {
    ...workerTrigger,
    campaignIteration: campaignDispatch.iteration,
  };

  return {
    workerTrigger,
    workerCommand: campaignPrompt(
      command,
      campaignDispatch,
      issueTrigger.issueNumber,
    ),
    campaignDispatch,
  };
}

async function routePullCommand(pullTrigger, command) {
  if (!pullTrigger?.pullNumber) {
    throw new Error("Webhook payload is missing pull request metadata");
  }
  if (command.solve) return { response: { status: 202, body: "use solve on an issue\n" } };
  if (command.mode !== "maintenance") {
    return {
      workerTrigger: {
        ...pullTrigger,
        triggerKind: "owner-comment",
      },
      workerCommand: command,
      campaignDispatch: null,
    };
  }

  const campaignDispatch = await beginMaintenanceCampaignDispatch(config, {
    repository: pullTrigger.repository,
    pullNumber: pullTrigger.pullNumber,
    commentId: pullTrigger.commentId,
  });
  if (campaignDispatch.campaign && !campaignDispatch.dispatch) {
    return {
      response: {
        status: 202,
        body: campaignDispatchBody(campaignDispatch.reason),
      },
    };
  }

  return {
    workerTrigger: {
      ...pullTrigger,
      triggerKind: "owner-comment",
      campaignIteration: campaignDispatch.campaign
        ? campaignDispatch.iteration
        : null,
    },
    workerCommand: campaignDispatch.campaign
      ? campaignPrompt(
          command,
          campaignDispatch,
          campaignDispatch.sourceIssue,
        )
      : command,
    campaignDispatch,
  };
}

async function workerRoute(pullTrigger, issueTrigger, command) {
  return issueTrigger
    ? routeIssueCommand(issueTrigger, command)
    : routePullCommand(pullTrigger, command);
}

async function rollbackCampaignDispatch(route) {
  const campaignDispatch = route.campaignDispatch;
  if (!campaignDispatch?.campaign || !campaignDispatch.dispatch) return;
  try {
    await abortMaintenanceCampaignDispatch(config, {
      repository: route.workerTrigger.repository,
      pullNumber: route.workerTrigger.pullNumber,
      commentId: route.workerTrigger.commentId,
      iteration: campaignDispatch.iteration,
      expectedHead: campaignDispatch.expectedHead,
      maxIterations: campaignDispatch.maxIterations,
    });
  } catch (error) {
    console.error("campaign dispatch rollback failed", error);
  }
}

async function dispatchWorkerRoute(route) {
  const job = createSignedJob(
    route.workerTrigger,
    route.workerCommand,
    config.workerDispatchSecret,
  );
  try {
    await dispatchRepositoryEvent(
      config,
      config.controlRepository,
      config.dispatchEventType,
      wrapSignedJob(job),
    );
  } catch (error) {
    await rollbackCampaignDispatch(route);
    throw error;
  }
}

function rememberedResponse(deliveryId, response) {
  rememberDelivery(deliveryId);
  return response;
}

async function handleAutomaticStatusWakeup(trigger) {
  const result = await evaluateAutomaticMaintenanceWakeup({
    config,
    trigger,
  });
  if (result.dispatched) recordTask({repository:trigger.repository,pull:trigger.pullNumber,mode:taskStore.task(trigger.repository,trigger.pullNumber)?.mode || "maintenance",phase:"dispatching",head:result.expectedHead,iteration:result.iteration,model:result.job?.model || null});
  return {
    status: 202,
    body: result.dispatched ? "automation queued\n" : "automation ignored\n",
  };
}

async function handleOcMainWebhook(rawBody, headers) {
  const signature = headers["x-hub-signature-256"];
  if (!verifyWebhookSignature(rawBody, signature, config.githubWebhookSecret)) {
    return { status: 401, body: "invalid signature\n" };
  }

  const deliveryId = headers["x-github-delivery"];
  if (isDuplicate(deliveryId)) {
    return { status: 202, body: "duplicate\n" };
  }

  const eventName = headers["x-github-event"];
  const payload = JSON.parse(rawBody.toString("utf8"));
  const completed = extractCompletedCheckEvent(eventName, payload);
  if (completed) {
    if (!taskStore.hasCampaigns(completed.repository)) return rememberedResponse(deliveryId,{status:202,body:"untracked check ignored\n"});
    if (!taskStore.enqueue(completed)) return {status:503,body:"event queue full\n"};
    return rememberedResponse(deliveryId,{status:202,body:"check event queued\n"});
  }
  if (eventName === "pull_request" && payload.action === "closed") {
    const pr=payload.pull_request;
    const state=readMaintenanceCampaignState(pr?.body,config.workerDispatchSecret);
    if (state && state.campaign_pr===pr.number && payload.repository?.full_name) recordTask({repository:payload.repository.full_name,pull:pr.number,issue:state.source_issue,mode:state.version===3?"solve":"maintenance",phase:"closed",head:state.expected_head,iteration:state.iteration,model:state.auto_model});
    return rememberedResponse(deliveryId,{status:202,body:"PR closure observed\n"});
  }
  const statusTrigger = extractCampaignStatusTrigger(eventName, payload);
  if (statusTrigger) {
    if (!statusTrigger.repository || !statusTrigger.pullNumber) {
      throw new Error("Campaign status webhook is missing repository or PR metadata");
    }
    const result = await routeSerial.run(
      controllerRouteKey({
        repository: statusTrigger.repository,
        maintenance: true,
      }),
      () => handleAutomaticStatusWakeup(statusTrigger),
    );
    return rememberedResponse(deliveryId, result);
  }

  const { pullTrigger, issueTrigger, trigger } = acceptedTrigger(
    eventName,
    payload,
  );
  if (!trigger) {
    return rememberedResponse(deliveryId, {
      status: 202,
      body: "ignored\n",
    });
  }
  if (!config.allowedUserIds.has(trigger.commentUserId)) {
    return rememberedResponse(deliveryId, {
      status: 202,
      body: "ignored\n",
    });
  }

  const command = parseCommand(trigger.commentBody, config);
  if (!command) {
    return rememberedResponse(deliveryId, {
      status: 202,
      body: "ignored\n",
    });
  }
  if (!trigger.repository || !trigger.commentId) {
    throw new Error(
      "Webhook payload is missing required repository or comment metadata",
    );
  }

  const serialKey = controllerRouteKey({
    repository: trigger.repository,
    maintenance: command.mode === "maintenance",
    issueNumber: issueTrigger?.issueNumber ?? null,
    pullNumber: trigger.pullNumber ?? null,
  });
  const result = await routeSerial.run(
    serialKey,
    async () => {
      if (isDuplicate(deliveryId)) return {status:202,body:"duplicate\n"};
      const route = await workerRoute(pullTrigger, issueTrigger, command);
      if (route.response) return route.response;

      await dispatchWorkerRoute(route);
      if (route.campaignDispatch?.campaign) recordTask({repository:route.workerTrigger.repository,pull:route.workerTrigger.pullNumber,issue:route.campaignDispatch.sourceIssue,mode:command.solve ? "solve" : "maintenance",model:route.workerCommand.model,phase:"dispatching",head:route.campaignDispatch.expectedHead,iteration:route.campaignDispatch.iteration});
      rememberDelivery(deliveryId);
      console.log(
        `dispatched ${route.workerTrigger.repository}#${route.workerTrigger.pullNumber} from ${route.workerTrigger.commentUserLogin || route.workerTrigger.commentUserId}`,
      );
      return { status: 202, body: "queued\n" };
    },
  );
  return rememberedResponse(deliveryId, result);
}

function isGitHubWebhookPath(url) {
  return url === config.githubIngressPath || url === config.webhookPath;
}

const server = http.createServer(async (request, response) => {
  if (serveDashboard(request,response,{store:taskStore,token:process.env.DASHBOARD_TOKEN})) return;
  if (request.method === "GET" && request.url === "/healthz") {
    respond(response, 200, "ok\n");
    return;
  }

  if (request.method !== "POST" || !isGitHubWebhookPath(request.url)) {
    respond(response, 404, "not found\n");
    return;
  }

  try {
    const rawBody = await readBody(request);

    // /github is the stable shared GitHub App ingress. Today it routes to the
    // oc-main consumer. Future consumers can be added here without changing
    // the GitHub App webhook URL. The raw body is kept byte-for-byte intact.
    const result = await handleOcMainWebhook(rawBody, request.headers);
    respond(response, result.status, result.body);
  } catch (error) {
    console.error("webhook error", error);
    respond(response, 500, "dispatch failed\n");
  }
});

server.listen(config.port, "0.0.0.0", () => {
  console.log(
    `oc-main listening on :${config.port}; ingress=${config.githubIngressPath}; consumer=${config.webhookPath}`,
  );
});
