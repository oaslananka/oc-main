import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  readJobUnsafe,
  readResult,
  readVerifiedJob,
  writeJob,
} from "../src/action-state.mjs";

const SECRET = "test-secret";

const JOB = {
  mode: "fix",
  repository: "oaslananka/oc-main",
  pullRequest: 42,
};

async function withTempDir(run) {
  const previousCwd = process.cwd();
  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "oc-main-action-state-"),
  );

  process.chdir(tempDir);
  try {
    return await run(tempDir);
  } finally {
    process.chdir(previousCwd);
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

test("round trips a signed job through disk", async () => {
  await withTempDir(async () => {
    await writeJob(JOB, SECRET);

    assert.deepEqual(await readJobUnsafe(), JOB);
    assert.deepEqual(await readVerifiedJob(SECRET), JOB);
  });
});

test("rejects a job that was modified after signing", async () => {
  await withTempDir(async () => {
    await writeJob(JOB, SECRET);

    const jobFile = path.join(".oc-main-job", "job.json");
    const record = JSON.parse(await fs.readFile(jobFile, "utf8"));
    record.job = { ...record.job, mode: "release" };
    await fs.writeFile(jobFile, JSON.stringify(record, null, 2));

    await assert.rejects(
      readVerifiedJob(SECRET),
      /Prepared worker state signature is invalid/,
    );
  });
});

test("rejects mismatched verification input", async () => {
  await withTempDir(async () => {
    await writeJob(JOB, SECRET);

    await assert.rejects(
      readVerifiedJob("different-secret"),
      /Prepared worker state signature is invalid/,
    );
  });
});

test("returns the failure result when result.json is missing", async () => {
  await withTempDir(async () => {
    assert.deepEqual(await readResult(), {
      runStatus: "failure",
      output: "",
      error: "OpenCode step ended without producing a result",
    });
  });
});
