import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { openSelection, verifyRun } from "./receive-builds.mjs";
import { seal as runSeal, workflow } from "./seal-builds.mjs";

const seal = (input, request) =>
  runSeal(input, request, {
    repository: "ttokutake/basketball-news",
    expected: null,
  });

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 3072,
});
const sha = "c".repeat(40),
  id = 1234,
  tag = "a".repeat(32);
const env = {
  GITHUB_SHA: sha,
  GITHUB_RUN_ID: String(id),
  RECIPIENT: publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url"),
  CLOUDFLARE_ACCOUNT_ID: "b".repeat(32),
  CLOUDFLARE_BUILDS_READ_TOKEN: "synthetic-secret",
};
const expected = {
  branch_includes: ["main"],
  branch_excludes: [],
  path_includes: ["*"],
  path_excludes: [],
  root_directory: "/",
  build_command: "fixture command",
  deploy_command: "fixture deploy",
  build_caching_enabled: false,
};
function mock(change = () => {}) {
  const worker = { id: "basketball-news", tag };
  const trigger = {
    ...expected,
    extra: "unrelated",
    external_script_id: tag,
    repo_connection: {
      provider_type: "github",
      provider_account_name: "ttokutake",
      repo_name: "basketball-news",
    },
  };
  const results = [[worker], [trigger]];
  change(results);
  const calls = [];
  return {
    calls,
    request: (url, options) => {
      calls.push([url, options.method, options.redirect]);
      return Response.json({
        success: true,
        errors: [],
        result: results.shift(),
      });
    },
  };
}
test("only the nine selected values round-trip in the original run", async () => {
  const { calls, request } = mock();
  const bytes = await seal(env, request);
  assert.deepEqual(
    calls,
    ["workers/scripts", `builds/workers/${tag}/triggers`].map((path) => [
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/${path}`,
      "GET",
      "error",
    ]),
  );
  assert.deepEqual(JSON.parse(openSelection(bytes, privateKey, sha, id)), {
    tag,
    expected,
  });
  for (const value of [
    tag,
    env.CLOUDFLARE_BUILDS_READ_TOKEN,
    expected.build_command,
    "unrelated",
  ])
    assert.equal(bytes.includes(value), false);
  assert.throws(() => openSelection(bytes, privateKey, sha, id + 1));
  assert.throws(() => openSelection(bytes, privateKey, "other", id));
  bytes[400] ^= 1;
  assert.throws(() => openSelection(bytes, privateKey, sha, id));
});
test("registered baseline blocks private export before GET", async () => {
  const { request, calls } = mock();
  await assert.rejects(runSeal(env, request));
  assert.equal(calls.length, 0);
});
test("failed validation produces no envelope", async () => {
  const { request, calls } = mock();
  await assert.rejects(seal({ ...env, RECIPIENT: "invalid" }, request));
  assert.equal(calls.length, 0);
  for (const change of [
    (r) => r[0].push(r[0][0]),
    (r) => r[1].push(r[1][0]),
    (r) => {
      r[1][0].repo_connection.repo_name = "other";
    },
    (r) => {
      delete r[1][0].path_includes;
    },
    (r) => {
      r[1][0].build_command = env.CLOUDFLARE_BUILDS_READ_TOKEN;
    },
  ])
    await assert.rejects(seal(env, mock(change).request));
});
test("only the original fresh owner dispatch can be received", () => {
  const run = {
    id,
    repository: { id: 1488747351 },
    head_repository: { id: 1488747351 },
    head_sha: sha,
    head_branch: "main",
    path: workflow,
    event: "workflow_dispatch",
    actor: { id: 8026028 },
    triggering_actor: { id: 8026028 },
    run_attempt: 1,
    conclusion: "success",
    created_at: new Date().toISOString(),
  };
  verifyRun(run, sha, id);
  for (const change of [
    { actor: { id: 1 } },
    { head_sha: "other" },
    { run_attempt: 2 },
    { event: "pull_request" },
    { created_at: "2000-01-01" },
    { conclusion: "failure" },
  ])
    assert.throws(() => verifyRun({ ...run, ...change }, sha, id));
});
