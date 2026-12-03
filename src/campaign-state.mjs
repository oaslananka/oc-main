import crypto from "node:crypto";

const CAMPAIGN_STATE_PREFIX = "<!-- oc-main-maintenance-campaign-state:";
const CAMPAIGN_STATE_PATTERN =
  /<!-- oc-main-maintenance-campaign-state:([A-Za-z0-9_-]+):([0-9a-f]{64}) -->/g;
const CAMPAIGN_LEASE_SECONDS = 45 * 60;
const MAX_AUTO_TASK_PROMPT = 4_000;
const AUTO_MODEL_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error("Invalid maintenance campaign " + label);
  }
  return number;
}

function nullablePositiveInteger(value, label) {
  if (value === null || value === undefined) return null;
  return positiveInteger(value, label);
}

function boundedIteration(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0 || number > 8) {
    throw new Error("Invalid maintenance campaign iteration");
  }
  return number;
}

function commitSha(value) {
  const sha = String(value || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("Invalid maintenance campaign commit SHA");
  }
  return sha;
}

function normalizedAutoTask(value) {
  if (value === null || value === undefined) return null;
  const prompt = String(value);
  if (!prompt.trim() || prompt.length > MAX_AUTO_TASK_PROMPT) {
    throw new Error("Invalid maintenance campaign automatic task prompt");
  }
  return prompt;
}

function normalizedAutoModel(value) {
  if (value === null || value === undefined) return null;
  const model = String(value);
  if (!AUTO_MODEL_PATTERN.test(model)) {
    throw new Error("Invalid maintenance campaign automatic model");
  }
  return model;
}

function normalizedState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Maintenance campaign state is missing");
  }
  const version = Number(value.version);
  if (version !== 1 && version !== 2 && version !== 3) {
    throw new Error("Unsupported maintenance campaign state version");
  }
  const state = {
    version,
    source_issue: positiveInteger(value.source_issue, "source issue"),
    source_comment_id: positiveInteger(
      value.source_comment_id,
      "source comment ID",
    ),
    campaign_pr: positiveInteger(value.campaign_pr, "pull request"),
    expected_head: commitSha(value.expected_head),
    iteration: boundedIteration(value.iteration),
    terminal: value.terminal === true,
    in_flight: value.in_flight === true,
    active_comment_id: nullablePositiveInteger(
      value.active_comment_id,
      "active comment ID",
    ),
    last_comment_id: nullablePositiveInteger(
      value.last_comment_id,
      "last comment ID",
    ),
    started_at: nullablePositiveInteger(value.started_at, "start time"),
    auto_task_prompt:
      version >= 2 ? normalizedAutoTask(value.auto_task_prompt) : null,
    auto_model:
      version >= 2 ? normalizedAutoModel(value.auto_model) : null,
  };
  if (version === 3) {
    if (!state.auto_task_prompt || !state.auto_model) throw new Error("Solve state requires original task and model");
    if (!["pending", "verified", "incomplete", "failed"].includes(value.acceptance)) throw new Error("Invalid solve acceptance");
    state.acceptance = value.acceptance;
    state.auto_model_fallback = value.auto_model_fallback === true;
  }
  if (
    version >= 2 &&
    ((state.auto_task_prompt === null) !== (state.auto_model === null))
  ) {
    throw new Error("Maintenance campaign automatic task metadata is incomplete");
  }
  if (state.in_flight) {
    if (
      state.iteration === 0 ||
      state.terminal ||
      !state.active_comment_id ||
      !state.started_at
    ) {
      throw new Error("In-flight maintenance campaign state is incomplete");
    }
  } else if (state.active_comment_id || state.started_at) {
    throw new Error("Idle maintenance campaign state contains active fields");
  }
  return state;
}

function stateMaterial(state) {
  const value = normalizedState(state);
  const material = [
    value.version,
    value.source_issue,
    value.source_comment_id,
    value.campaign_pr,
    value.expected_head,
    value.iteration,
    value.terminal,
    value.in_flight,
    value.active_comment_id,
    value.last_comment_id,
    value.started_at,
  ];
  if (value.version >= 2) {
    material.push(value.auto_task_prompt, value.auto_model);
  }
  if (value.version === 3) material.push(value.acceptance, value.auto_model_fallback);
  return JSON.stringify(material);
}

function stateSignature(state, secret) {
  const key = String(secret || "");
  if (!key) throw new Error("Maintenance campaign state secret is missing");
  return crypto
    .createHmac("sha256", key)
    .update(stateMaterial(state))
    .digest("hex");
}

function signaturesEqual(expected, provided) {
  const left = Buffer.from(String(expected || ""));
  const right = Buffer.from(String(provided || ""));
  return (
    left.length === right.length &&
    crypto.timingSafeEqual(left, right)
  );
}

function encodedState(state) {
  return Buffer.from(JSON.stringify(normalizedState(state)), "utf8").toString(
    "base64url",
  );
}

function decodedState(encoded) {
  if (!encoded || encoded.length > 12_000) {
    throw new Error("Invalid maintenance campaign state payload");
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid maintenance campaign state payload");
  }
  return normalizedState(parsed);
}

function markerMatches(body) {
  const text = String(body || "");
  const matches = [...text.matchAll(CAMPAIGN_STATE_PATTERN)];
  if (text.includes(CAMPAIGN_STATE_PREFIX) && matches.length === 0) {
    throw new Error("Malformed maintenance campaign state marker");
  }
  if (matches.length > 1) {
    throw new Error("Multiple maintenance campaign state markers are not allowed");
  }
  return matches;
}

export function isMaintenanceCampaignBranchName(value) {
  return /^(?:oc-maintenance-issue-[1-9]\d*-comment-[1-9]\d*(?:-retry)?|oc-solve-issue-[1-9]\d*)$/.test(
    String(value || ""),
  );
}

export function createInitialMaintenanceCampaignState({
  issueNumber,
  commentId,
  pullNumber,
  headSha,
  taskPrompt = null,
  model = null,
  solve = false,
  modelFallback = false,
}) {
  const prompt =
    taskPrompt === null || taskPrompt === undefined
      ? null
      : String(taskPrompt);
  const autoEligible =
    Boolean(prompt?.trim()) &&
    prompt.length <= MAX_AUTO_TASK_PROMPT &&
    model !== null &&
    model !== undefined &&
    AUTO_MODEL_PATTERN.test(String(model));
  return normalizedState({
    version: solve && autoEligible ? 3 : autoEligible ? 2 : 1,
    ...(solve && autoEligible ? { acceptance: "pending", auto_model_fallback: modelFallback } : {}),
    source_issue: issueNumber,
    source_comment_id: commentId,
    campaign_pr: pullNumber,
    expected_head: headSha,
    iteration: 0,
    terminal: false,
    in_flight: false,
    active_comment_id: null,
    last_comment_id: null,
    started_at: null,
    auto_task_prompt: autoEligible ? prompt : null,
    auto_model: autoEligible ? String(model) : null,
  });
}

export function maintenanceCampaignStateMarker(state, secret) {
  const normalized = normalizedState(state);
  return (
    CAMPAIGN_STATE_PREFIX +
    encodedState(normalized) +
    ":" +
    stateSignature(normalized, secret) +
    " -->"
  );
}

export function readMaintenanceCampaignState(body, secret) {
  const matches = markerMatches(body);
  if (matches.length === 0) return null;
  const state = decodedState(matches[0][1]);
  const provided = matches[0][2];
  const expected = stateSignature(state, secret);
  if (!signaturesEqual(expected, provided)) {
    throw new Error("Maintenance campaign state signature is invalid");
  }
  return state;
}

export function writeMaintenanceCampaignState(body, state, secret) {
  const text = String(body || "");
  const matches = markerMatches(text);
  if (matches.length === 1) {
    const current = decodedState(matches[0][1]);
    const expected = stateSignature(current, secret);
    if (!signaturesEqual(expected, matches[0][2])) {
      throw new Error("Maintenance campaign state signature is invalid");
    }
    return text.replace(
      matches[0][0],
      maintenanceCampaignStateMarker(state, secret),
    );
  }
  return (
    text.trimEnd() +
    (text.trim() ? "\n\n" : "") +
    maintenanceCampaignStateMarker(state, secret)
  );
}

export function beginMaintenanceCampaignIteration(
  state,
  { commentId, currentHead, maxIterations, nowSeconds },
) {
  const current = normalizedState(state);
  const triggerComment = positiveInteger(commentId, "trigger comment ID");
  const head = commitSha(currentHead);
  const maximum = Number(maxIterations);
  const startedAt = positiveInteger(nowSeconds, "start time");
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 8) {
    throw new Error("Invalid maintenance campaign max iterations");
  }

  if (current.terminal) {
    return { action: "terminal", state: current };
  }
  if (current.expected_head !== head) {
    return { action: "stale", state: current };
  }
  if (current.last_comment_id === triggerComment) {
    return { action: "duplicate", state: current };
  }

  let available = current;
  if (current.in_flight) {
    const leaseAge = startedAt - current.started_at;
    if (leaseAge <= CAMPAIGN_LEASE_SECONDS) {
      return { action: "busy", state: current };
    }
    available = normalizedState({
      ...current,
      iteration: current.iteration - 1,
      in_flight: false,
      active_comment_id: null,
      started_at: null,
    });
  }

  if (available.iteration >= maximum) {
    return {
      action: "limit",
      state: normalizedState({ ...available, terminal: true }),
    };
  }

  return {
    action: "dispatch",
    state: normalizedState({
      ...available,
      iteration: available.iteration + 1,
      in_flight: true,
      active_comment_id: triggerComment,
      started_at: startedAt,
    }),
  };
}

export function beginAutomaticMaintenanceCampaignIteration(
  state,
  {
    triggerCommentId,
    currentHead,
    expectedIteration,
    maxIterations,
    nowSeconds,
  },
) {
  const current = normalizedState(state);
  const triggerComment = positiveInteger(
    triggerCommentId,
    "automatic trigger comment ID",
  );
  const head = commitSha(currentHead);
  const expected = boundedIteration(expectedIteration);
  const maximum = Number(maxIterations);
  const startedAt = positiveInteger(nowSeconds, "start time");
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 8) {
    throw new Error("Invalid maintenance campaign max iterations");
  }

  if (current.version < 2 || !current.auto_task_prompt || !current.auto_model) {
    return { action: "legacy", state: current };
  }
  if (current.terminal) {
    return { action: "terminal", state: current };
  }
  if (current.in_flight) {
    return { action: "busy", state: current };
  }
  if (current.expected_head !== head) {
    return { action: "stale", state: current };
  }
  if (current.iteration !== expected) {
    return { action: "superseded", state: current };
  }
  if (current.iteration >= maximum) {
    return {
      action: "limit",
      state: normalizedState({ ...current, terminal: true }),
    };
  }

  return {
    action: "dispatch",
    state: normalizedState({
      ...current,
      iteration: current.iteration + 1,
      in_flight: true,
      active_comment_id: triggerComment,
      started_at: startedAt,
    }),
  };
}

function assertActiveIteration(
  state,
  { commentId, iteration, expectedHead },
) {
  const current = normalizedState(state);
  const triggerComment = positiveInteger(commentId, "trigger comment ID");
  const expectedIteration = boundedIteration(iteration);
  const head = commitSha(expectedHead);
  if (
    current.terminal ||
    !current.in_flight ||
    current.active_comment_id !== triggerComment ||
    current.iteration !== expectedIteration ||
    current.expected_head !== head
  ) {
    throw new Error("Maintenance campaign iteration state is stale");
  }
  return current;
}

export function assertActiveMaintenanceCampaignJob(
  state,
  { pullNumber, commentId, headSha, campaignIteration = null },
) {
  const current = normalizedState(state);
  if (current.campaign_pr !== positiveInteger(pullNumber, "pull request")) {
    throw new Error("Maintenance campaign pull request identity is invalid");
  }
  if (
    current.terminal ||
    !current.in_flight ||
    current.active_comment_id !==
      positiveInteger(commentId, "trigger comment ID") ||
    current.expected_head !== commitSha(headSha) ||
    (campaignIteration !== null &&
      current.iteration !== boundedIteration(campaignIteration))
  ) {
    throw new Error("Maintenance campaign job state is stale");
  }
  return current;
}

export function abortMaintenanceCampaignIteration(
  state,
  { commentId, iteration, expectedHead },
) {
  const current = assertActiveIteration(state, {
    commentId,
    iteration,
    expectedHead,
  });
  return normalizedState({
    ...current,
    iteration: current.iteration - 1,
    in_flight: false,
    active_comment_id: null,
    started_at: null,
  });
}

export function completeMaintenanceCampaignIteration(
  state,
  {
    commentId,
    iteration,
    expectedHead,
    newHead,
    terminal = false,
    outcome = "incomplete",
  },
) {
  const current = assertActiveIteration(state, {
    commentId,
    iteration,
    expectedHead,
  });
  return normalizedState({
    ...current,
    expected_head: commitSha(newHead),
    ...(current.version === 3 ? { acceptance: outcome } : {}),
    terminal: current.terminal || terminal === true,
    in_flight: false,
    active_comment_id: null,
    last_comment_id: positiveInteger(commentId, "trigger comment ID"),
    started_at: null,
  });
}
