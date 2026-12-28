import {appendFile, readFile} from "node:fs/promises";

const packageName = "extension-package";
const jobs = new Map([
  ["Lint, tests, and package", "Run npm run verify:package"],
  ["Chromium (ubuntu-latest)", "Run browser tests"],
  ["Chromium (windows-latest)", "Run browser tests"],
]);

function passed(item) {
  return item.status === "completed" && item.conclusion === "success";
}

// The artifact API digest covers GitHub's outer archive. Bind the tested ZIP itself to the main artifact name.
export async function planPackage({event, ref, repository, sha, digest}, get) {
  const full = {name: packageName};
  if (event !== "push" || !/^[0-9a-f]{64}$/.test(digest)) return full;
  const name = `${packageName}-${digest}`;
  if (ref === "refs/heads/main") return {name};
  if (!ref?.startsWith("refs/tags/v") || !/^[0-9a-f]{40}$/.test(sha)) return full;

  try {
    const runs = await get(`workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=1`);
    const [run] = runs.workflow_runs;
    if (runs.total_count !== 1 || runs.workflow_runs.length !== 1 || !Number.isSafeInteger(run.id) || run.id <= 0 ||
        !passed(run) || run.run_attempt !== 1 || !Number.isSafeInteger(run.repository.id) ||
        run.path !== ".github/workflows/ci.yml" || run.event !== "push" || run.head_branch !== "main" ||
        run.head_sha !== sha || run.repository.full_name !== repository || run.head_repository.full_name !== repository) return full;

    const checks = await get(`runs/${run.id}/jobs`);
    if (checks.total_count !== jobs.size || checks.jobs.length !== jobs.size) return full;
    for (const [jobName, stepName] of jobs) {
      const job = checks.jobs.find((item) => item.name === jobName);
      if (!job || !passed(job) || job.run_id !== run.id || job.run_attempt !== 1 || job.head_sha !== sha ||
          !job.steps.some((step) => step.name === stepName && passed(step))) return full;
    }

    const files = await get(`runs/${run.id}/artifacts`);
    const [file] = files.artifacts;
    if (files.total_count !== 1 || files.artifacts.length !== 1 || file.name !== name || file.expired !== false ||
        !(Date.parse(file.expires_at) > Date.now()) || !Number.isSafeInteger(file.size_in_bytes) ||
        file.size_in_bytes <= 0 || !/^sha256:[0-9a-f]{64}$/.test(file.digest) ||
        file.workflow_run.repository_id !== run.repository.id || file.workflow_run.head_repository_id !== run.repository.id ||
        file.workflow_run.id !== run.id || file.workflow_run.head_sha !== sha || file.workflow_run.head_branch !== "main") return full;
    return {name: packageName, checkedBy: run.id};
  } catch {
    // Missing metadata, rate limits and network errors all require a fresh browser run.
    return full;
  }
}

if (process.argv[1] === import.meta.filename) {
  const {GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_REPOSITORY: repository, GITHUB_SHA: sha} = process.env;
  const [digest] = (await readFile("dist/SHA256SUMS.txt", "utf8")).split(" ");
  const plan = await planPackage({event, ref, repository, sha, digest}, async (path) => {
    const response = await fetch(`${process.env.GITHUB_API_URL}/repos/${repository}/actions/${path}`, {
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Cannot verify main CI.");
    return response.json();
  });
  await appendFile(process.env.GITHUB_OUTPUT, `artifact=${plan.name}\n`);
  if (plan.checkedBy) {
    const url = `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${plan.checkedBy}`;
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `Using [main browser tests](${url}) for ZIP SHA-256 \`${digest}\`.\n`);
    await appendFile(process.env.GITHUB_OUTPUT, "reuse=true\n");
  }
}
