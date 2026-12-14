import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { audit } from "./audit.mjs";

const uuid = "00000000-0000-4000-8000-000000000000";
const fixture = {
  confirmed_dedicated_worker_and_policy: true,
  account_id: "a".repeat(32),
  application_id: uuid,
  policy_id: uuid,
  google_idp_id: uuid,
  app_name: "fixture",
  policy_name: "fixture",
  worker_id: "fixture",
  email: "test@example.invalid",
  session_duration: "12h",
  auto_redirect: false,
  precedence: 1,
};
const clean = {
  operation: "plan",
  import: 2,
  add: 0,
  change: 0,
  remove: 0,
  action_invocation: 0,
};
for (const [name, changes] of Object.entries({
  match: {},
  add: { add: 1 },
  update: { change: 1 },
  destroy: { remove: 1 },
  missing: { import: 1 },
  actions: { action_invocation: 1 },
})) {
  test(name, () => {
    const calls = [];
    let dir;
    const ok = audit(fixture, "fixture", (bin, args, { env, cwd }) => {
      assert.equal(bin, "terraform");
      calls.push(args[0]);
      dir = cwd;
      assert.equal(
        env.CLOUDFLARE_API_TOKEN,
        args[0] === "init" ? undefined : "fixture",
      );
      assert.ok(existsSync(joinConfig(cwd)));
      return {
        status: 0,
        stdout: JSON.stringify({
          type: "change_summary",
          changes: { ...clean, ...changes },
        }),
      };
    });
    assert.equal(ok, name === "match");
    assert.deepEqual(calls, ["init", "plan"]);
    assert.equal(existsSync(dir), false);
  });
}
function joinConfig(cwd) {
  return `${cwd}/main.tf`;
}
test("unconfirmed, extra or broad inputs stop before init", () => {
  for (const change of [
    { confirmed_dedicated_worker_and_policy: false },
    { email: "*@example.invalid" },
    { idp_secret: "invalid" },
    { policy_id: null },
  ]) {
    assert.equal(
      audit({ ...fixture, ...change }, "fixture", assert.fail),
      false,
    );
  }
});
test("CLI rejects invalid input without printing it", () => {
  const result = spawnSync(process.execPath, ["audit.mjs"], {
    cwd: import.meta.dirname,
    input: "private-fixture",
    env: {},
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "STOP: unverified configuration or drift\n");
});
