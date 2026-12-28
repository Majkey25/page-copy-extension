import assert from "node:assert/strict";
import test from "node:test";
import {planPackage} from "../scripts/ci-package.js";

const tag = {event: "push", ref: "refs/tags/v1.2.6", attempt: 1, repository: "owner/repo", sha: "1".repeat(40), digest: "a".repeat(64)};
const full = {name: "extension-package"};
const mainName = `extension-package-${tag.digest}`;
const passed = {status: "completed", conclusion: "success"};
const run = {
  ...passed, id: 5, run_attempt: 1, head_sha: tag.sha, head_branch: "main", event: "push", path: ".github/workflows/ci.yml",
  repository: {id: 42, full_name: tag.repository}, head_repository: {full_name: tag.repository},
};
const jobs = ["Lint, tests, and package", "Chromium (ubuntu-latest)", "Chromium (windows-latest)"].map((name, i) => ({
  ...passed, name, run_id: 5, run_attempt: 1, head_sha: tag.sha,
  steps: (i === 0 ? ["Verify package", "Upload package"] :
    ["Install Chromium", "Download package", "Unpack package", "Run browser tests"]).map((name) => ({...passed, name})),
}));
const file = {
  name: mainName, size_in_bytes: 4096, digest: `sha256:${"f".repeat(64)}`,
  expired: false, expires_at: new Date(Date.now() + 86400000).toISOString(),
  workflow_run: {id: 5, head_sha: tag.sha, head_branch: "main", repository_id: 42, head_repository_id: 42},
};

function replay(data) {
  const responses = {
    [`workflows/ci.yml/runs?event=push&branch=main&head_sha=${tag.sha}&per_page=1`]: {total_count: 1, workflow_runs: [data.run]},
    "runs/5/jobs": {total_count: 3, jobs: data.jobs},
    "runs/5/artifacts": {total_count: data.files.length, artifacts: data.files},
  };
  return planPackage(tag, (path) => responses[path]);
}

test("only main pushes stamp a package and only release tags look up browser results", async () => {
  let calls = 0;
  const get = () => { calls++; };
  assert.deepEqual(await planPackage({...tag, ref: "refs/heads/main"}, get), {name: mainName});
  for (const event of ["pull_request", "workflow_dispatch", "workflow_call"]) {
    assert.deepEqual(await planPackage({...tag, event}, get), full);
  }
  for (const ref of ["refs/heads/v1.2.6", "refs/tags/v1.2.6-rc.1", "refs/tags/release"]) {
    assert.deepEqual(await planPackage({...tag, ref}, get), full);
  }
  assert.deepEqual(await planPackage({...tag, attempt: 2}, get), full);
  assert.equal(calls, 0);
});

test("each required main step must appear exactly once and succeed", async () => {
  for (const [index, job] of jobs.entries()) {
    for (const [position, step] of job.steps.entries()) {
      for (const replacement of [[], [{...step, conclusion: "skipped"}], [step, step]]) {
        const data = {run, files: [file], jobs: structuredClone(jobs)};
        data.jobs[index].steps.splice(position, 1, ...replacement);
        assert.deepEqual(await replay(data), full, job.name + " / " + step.name);
      }
    }
  }
});

test("only a complete main run for the same ZIP can replace release browser tests", async () => {
  const original = {run, jobs, files: [file]};
  assert.deepEqual(await replay(original), {...full, checkedBy: 5});
  for (const change of [
    (x) => x.run.event = "workflow_dispatch",
    (x) => x.run.event = "pull_request",
    (x) => x.run.head_repository.full_name = "fork/repo",
    (x) => x.run.head_branch = "feature",
    (x) => x.run.head_sha = "2".repeat(40),
    (x) => x.run.path = ".github/workflows/release.yml",
    (x) => x.run.run_attempt++,
    (x) => x.run.status = "in_progress",
    (x) => x.run.conclusion = "failure",
    (x) => x.jobs.pop(),
    (x) => x.jobs[0].conclusion = "skipped",
    (x) => x.jobs[2].name = x.jobs[1].name,
    (x) => x.jobs[2].run_id++,
    (x) => x.files.push(file),
    (x) => x.files[0].name = "extension-package",
    (x) => x.files[0].name = `extension-package-${"b".repeat(64)}`,
    (x) => x.files[0].expired = true,
    (x) => x.files[0].expires_at = "2020-01-01T00:00:00Z",
    (x) => x.files[0].workflow_run.id++,
    (x) => x.files[0].workflow_run.head_repository_id++,
    (x) => x.files[0].size_in_bytes = 0,
    (x) => x.files[0].digest = null,
  ]) {
    const data = structuredClone(original);
    change(data);
    assert.deepEqual(await replay(data), full, change.toString());
  }
  assert.deepEqual(await planPackage(tag, () => { throw new Error("rate limited"); }), full);
  assert.deepEqual(await planPackage(tag, () => ({})), full);
});
