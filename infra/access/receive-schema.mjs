import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { openReceipt } from "./schema-receipt.mjs";

const repo = "ttokutake/basketball-news";
const api = `repos/${repo}`;
const route = `${api}/actions/workflows/access-plan.yml`;
const version = "X-GitHub-Api-Version: 2026-03-10";
function check(ok) {
  if (!ok) throw new Error();
}

function gh(args, json) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    input: json,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 60000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
}

function get(path) {
  return JSON.parse(
    gh(["api", "--hostname", "github.com", path, "-H", version]),
  );
}

async function receive(sha) {
  check(process.stdout.isTTY && /^[a-f0-9]{40}$/.test(sha));
  const user = get("user");
  check(user.login === "ttokutake" && user.id === 8026028);
  const branch = get(`${api}/branches/main`);
  check(branch.protected === true && branch.commit.sha === sha);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 3072,
  });
  const recipient = publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  const dispatched = JSON.parse(
    gh(
      [
        "api",
        "--hostname",
        "github.com",
        "-X",
        "POST",
        `${route}/dispatches`,
        "-H",
        version,
        "--input",
        "-",
      ],
      JSON.stringify({ ref: "main", inputs: { recipient, revision: sha } }),
    ),
  );
  check(
    Number.isSafeInteger(dispatched.workflow_run_id) &&
      dispatched.workflow_run_id > 0,
  );
  const runId = String(dispatched.workflow_run_id);
  console.log(`Waiting for schema receipt (Actions run ${runId}).`);
  const deadline = Date.now() + 300000;
  const path = `${api}/actions/runs/${runId}`;
  const expectedWorkflow = get(route);
  let run;
  while (Date.now() < deadline) {
    run = get(path);
    check(
      run.id === Number(runId) &&
        run.workflow_id === expectedWorkflow.id &&
        run.event === "workflow_dispatch" &&
        run.run_attempt === 1 &&
        run.head_branch === "main" &&
        run.head_sha === sha &&
        run.actor?.id === 8026028 &&
        run.triggering_actor?.id === 8026028 &&
        run.repository?.id === 1488747351 &&
        run.head_repository?.id === 1488747351,
    );
    if (run.status === "completed") break;
    await wait(10000);
  }
  check(
    run?.status === "completed" &&
      run.conclusion === "success" &&
      get(`${api}/branches/main`).commit.sha === sha,
  );
  const artifacts = get(`${path}/artifacts`);
  check(
    artifacts.total_count === 1 &&
      artifacts.artifacts.length === 1 &&
      artifacts.artifacts[0].name === "access-schema-sealed" &&
      artifacts.artifacts[0].expired === false &&
      Number.isSafeInteger(artifacts.artifacts[0].size_in_bytes) &&
      artifacts.artifacts[0].size_in_bytes > 0 &&
      artifacts.artifacts[0].size_in_bytes < 4096,
  );
  const temp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(temp, "access-schema-sealed-"));
  const file = join(dir, "access-schema.sealed");
  try {
    gh([
      "run",
      "download",
      runId,
      "--repo",
      `github.com/${repo}`,
      "--name",
      "access-schema-sealed",
      "--dir",
      dir,
    ]);
    check(
      readdirSync(dir).length === 1 &&
        lstatSync(file).isFile() &&
        lstatSync(file).size === 2460,
    );
    const report = openReceipt(privateKey, sha, runId, readFileSync(file));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    // Only the verified encrypted artifact may exist in our own temp folder.
    // Do not recursively delete a changed path, symlink or unexpected content.
    check(
      realpathSync(dir) === dir &&
        dirname(dir) === temp &&
        basename(dir).startsWith("access-schema-sealed-"),
    );
    if (readdirSync(dir).length) rmSync(file, { force: true });
    rmdirSync(dir);
  }
}

if (import.meta.main) {
  try {
    await receive(process.argv[2]);
  } catch {
    console.error("STOP: no trusted schema receipt");
    process.exitCode = 1;
  }
}
