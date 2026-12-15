// Run only on the owner's private workstation. No private key is persisted.
import { execFileSync } from "node:child_process";
import {
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  privateDecrypt,
} from "node:crypto";
import { mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { context, repo, workflow } from "./seal-candidate.mjs";

const requireValid = (condition) => {
  if (!condition) throw new Error();
};
export function openSelection(bytes, key, sha, id) {
  // RSA-3072 wrapped key (384), nonce (12), ciphertext and GCM tag (16).
  const secret = privateDecrypt(
    { key, oaepHash: "sha256" },
    bytes.subarray(0, 384),
  );
  const decipher = createDecipheriv(
    "aes-256-gcm",
    secret,
    bytes.subarray(384, 396),
  );
  decipher.setAAD(context(sha, id));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([
    decipher.update(bytes.subarray(396, -16)),
    decipher.final(),
  ]);
}

function execute(command, args, input) {
  return execFileSync(command, args, {
    input,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 30000,
    maxBuffer: 1024 * 1024,
  });
}
function api(path, body) {
  return JSON.parse(
    execute(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "-H",
        "X-GitHub-Api-Version: 2026-03-10",
        path,
        ...(body ? ["--input", "-"] : []),
      ],
      body && JSON.stringify(body),
    ),
  );
}

export function verifyRun(run, sha, id) {
  requireValid(
    run.id === id &&
      run.repository.id === 1488747351 &&
      run.head_repository.id === 1488747351 &&
      run.head_sha === sha &&
      run.head_branch === "main" &&
      run.path === workflow &&
      run.event === "workflow_dispatch" &&
      run.actor.id === 8026028 &&
      run.triggering_actor.id === 8026028 &&
      run.run_attempt === 1 &&
      run.conclusion === "success" &&
      Math.abs(Date.now() - Date.parse(run.created_at)) < 10 * 60 * 1000,
  );
}

async function receive(sha) {
  const base = `repos/${repo}`;
  requireValid(
    !process.env.CI &&
      !process.env.GITHUB_ACTIONS &&
      /^[a-f0-9]{40}$/.test(sha) &&
      api("user").id === 8026028,
  );
  requireValid(execute("git", ["rev-parse", "HEAD"]).toString().trim() === sha);
  execute("git", [
    "diff",
    "--exit-code",
    sha,
    "--",
    "infra/access",
    ".github/workflows/access-read.yml",
  ]);
  const branch = api(`${base}/branches/main`);
  requireValid(branch.protected && branch.commit.sha === sha);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 3072,
  });
  const recipient = publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  const { workflow_run_id: id } = api(
    `${base}/actions/workflows/access-read.yml/dispatches`,
    {
      ref: "main",
      inputs: { mode: "candidate", reviewed: true, revision: sha, recipient },
    },
  );
  requireValid(Number.isSafeInteger(id) && id > 0);
  console.log(`https://github.com/${repo}/actions/runs/${id}`);
  const path = `${base}/actions/runs/${id}`;
  const deadline = Date.now() + 8 * 60 * 1000;
  while (true) {
    await wait(5000);
    requireValid(Date.now() < deadline);
    const run = api(path);
    if (run.status !== "completed") continue;
    verifyRun(run, sha, id);
    break;
  }
  const list = api(`${path}/artifacts`);
  const [artifact] = list.artifacts;
  requireValid(
    list.total_count === 1 &&
      artifact.name === "access-sealed" &&
      artifact.expired === false &&
      artifact.workflow_run?.id === id &&
      artifact.workflow_run.head_sha === sha &&
      Number.isSafeInteger(artifact.id),
  );
  const zip = execute("gh", [
    "api",
    "--hostname",
    "github.com",
    `${base}/actions/artifacts/${artifact.id}/zip`,
  ]);
  requireValid(
    artifact.digest ===
      `sha256:${createHash("sha256").update(zip).digest("hex")}`,
  );
  const folder = mkdtempSync(join(homedir(), "basketball-access-review-"));
  const archive = join(folder, "sealed.zip");
  writeFileSync(archive, zip, { flag: "wx", mode: 0o600 });
  const bytes =
    process.platform === "win32"
      ? execute("tar", ["-xOf", archive, "access.sealed"])
      : execute("unzip", ["-p", archive, "access.sealed"]);
  unlinkSync(archive);
  const selected = openSelection(bytes, privateKey, sha, id);
  writeFileSync(join(folder, "review.json"), selected, {
    flag: "wx",
    mode: 0o600,
  });
  console.log("Private review saved in", folder);
}
if (import.meta.main) {
  try {
    requireValid(
      process.argv.length === 4 && process.argv[3] === "--reviewed-scope",
    );
    await receive(process.argv[2]);
  } catch {
    console.error("STOP: private read failed. Check the run before any retry.");
    process.exitCode = 1;
  }
}
