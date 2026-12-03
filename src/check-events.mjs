import { readMaintenanceCampaignState } from "./campaign-state.mjs";
import { observeMaintenanceCampaignCurrentHead } from "./campaign-observer.mjs";
import { classifyMaintenanceCampaignReviewReadiness } from "./campaign-review-readiness.mjs";
import {
  createRepositoryInstallationToken, listOpenPullRequests, getPullRequest,
  MAINTENANCE_READ_TOKEN_PERMISSIONS, FINALIZER_COMMENT_TOKEN_PERMISSIONS,
} from "./github.mjs";

export function extractCompletedCheckEvent(eventName, payload) {
  const key = {check_run:"check_run", check_suite:"check_suite", workflow_run:"workflow_run"}[eventName];
  if (!key || payload?.action !== "completed") return null;
  const head = payload[key]?.head_sha;
  const repository = payload.repository?.full_name;
  if (!/^[0-9a-f]{40}$/.test(head || "") || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository || "")) return null;
  return {repository,head};
}

function projection(pr,state,phase,head=state.expected_head) {
  return {repository:pr.base?.repo?.full_name, pull:pr.number, issue:state.source_issue,
    mode:pr.head?.ref?.startsWith("oc-solve-issue-") ? "solve":"maintenance",
    model:state.auto_model, phase, head, iteration:state.iteration};
}

export async function observeCampaignForPull({
  config,repository,pullNumber,expectedEventHead=null,store,
  tokenImpl=createRepositoryInstallationToken, getPullImpl=getPullRequest,
  observeImpl=observeMaintenanceCampaignCurrentHead, readToken=null,
}) {
  readToken ||= await tokenImpl(config,repository,MAINTENANCE_READ_TOKEN_PERMISSIONS);
  const pr = await getPullImpl(repository,pullNumber,readToken);
  if (expectedEventHead && pr.head?.sha !== expectedEventHead) return "stale-event";
  const state = readMaintenanceCampaignState(pr.body,config.workerDispatchSecret);
  if (!state || state.campaign_pr !== pr.number) return "not-a-campaign";
  const record = (phase,head) => store?.record({...projection(pr,state,phase,head),repository});
  if (pr.state !== "open") { record("closed"); return "closed"; }
  if (state.terminal) { record("terminal"); return "terminal"; }
  if (state.in_flight || state.iteration === 0) { record("dispatching"); return "in-flight"; }
  if (state.expected_head !== pr.head?.sha) { record("attention"); return "stale-campaign"; }
  const statusToken = await tokenImpl(config,repository,FINALIZER_COMMENT_TOKEN_PERMISSIONS);
  const result = await observeImpl({repository,pullNumber,state,readToken,statusToken,
    campaignStateSecret:config.workerDispatchSecret,attempts:1,delayMs:0});
  let phase = result?.decision?.statusPhase;
  if (result?.decision?.reason === "required-checks-missing") phase = "waiting-checks";
  if (phase === "owner-review" && result.evidence) {
    const readiness = classifyMaintenanceCampaignReviewReadiness({
      state,currentHead:result.currentHead,maxIterations:result.evidence.policy.campaign.max_iterations,
      evidence:result.evidence,
    });
    if (readiness.ownerReviewReady) phase="owner-review-ready";
  }
  if (phase) record(phase,result.currentHead);
  return phase || "superseded";
}

export async function observeCampaignsForHead({
  config,event,store,tokenImpl=createRepositoryInstallationToken,
  listImpl=listOpenPullRequests, observePullImpl=observeCampaignForPull,
}) {
  const readToken=await tokenImpl(config,event.repository,MAINTENANCE_READ_TOKEN_PERMISSIONS);
  const pulls=await listImpl(event.repository,readToken);
  let matched=0;
  for (const pr of pulls) {
    if (pr.head?.sha !== event.head || !pr.body?.includes("oc-main-maintenance-campaign-state:")) continue;
    matched++;
    await observePullImpl({config,repository:event.repository,pullNumber:pr.number,
      expectedEventHead:event.head,store,readToken,tokenImpl});
  }
  return matched;
}
