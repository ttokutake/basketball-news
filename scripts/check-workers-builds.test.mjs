import assert from "node:assert/strict";
import test from "node:test";
import declaration from "../workers-builds.json" with { type: "json" };
import { check as run, validDeclaration } from "./check-workers-builds.mjs";

const config = {
  repository: "ttokutake/basketball-news",
  expected: {
    branch_includes: ["fixture"],
    branch_excludes: [],
    path_includes: ["fixture/**"],
    path_excludes: [],
    root_directory: "/fixture",
    build_caching_enabled: false,
    build_command: "fixture-build",
    deploy_command: "fixture-deploy",
  },
};
const check = (env, request, apply, baseline) =>
  run(env, request, apply, baseline, config);

test("validate checked-in declaration and reject unconfigured targets without IO", async () => {
  assert.ok(validDeclaration(declaration));
  let calls = 0;
  for (const target of [
    { ...config, expected: null },
    { ...config, repository: "other" },
    { ...config, expected: { ...config.expected, extra: true } },
  ]) {
    for (const apply of [true, false]) {
      assert.equal(
        (await run(env, () => calls++, apply, undefined, target)).code,
        2,
      );
    }
  }
  assert.equal(calls, 0);
});

const tag = "a".repeat(32);
const env = {
  CLOUDFLARE_ACCOUNT_ID: "b".repeat(32),
  CLOUDFLARE_WORKER_TAG: tag,
  CLOUDFLARE_API_TOKEN: "fixture",
};
function fixture() {
  return {
    success: true,
    result: [
      {
        ...structuredClone(config.expected),
        external_script_id: tag,
        trigger_name: tag,
        repo_connection: {
          provider_type: "github",
          provider_account_name: "ttokutake",
          repo_name: "basketball-news",
        },
      },
    ],
  };
}

test("uses a scoped read and compares eight fields", async () => {
  const result = await check(env, (url, options) => {
    assert.equal(
      new URL(url).pathname,
      `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/builds/workers/${tag}/triggers`,
    );
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json(fixture());
  });
  assert.deepEqual(result, { code: 0, message: "match: 8 fields" });
});

test("only field names appear in drift output", async () => {
  const payload = fixture();
  Object.assign(payload.result[0], {
    branch_includes: ["release"],
    deploy_command: "private fixture",
  });
  assert.deepEqual(await check(env, () => Response.json(payload)), {
    code: 1,
    message: "drift: branch_includes, deploy_command",
  });
});

for (const [name, change] of Object.entries({
  owner: (p) => {
    p.result[0].repo_connection.provider_account_name = "other";
  },
  repository: (p) => {
    p.result[0].repo_connection.repo_name = "other";
  },
  tag: (p) => {
    p.result[0].external_script_id = "other";
  },
  trigger: (p) => {
    p.result[0].trigger_name = "other";
  },
  deleted: (p) => {
    p.result[0].deleted_on = "today";
  },
  ambiguous: (p) => {
    p.result.push(p.result[0]);
  },
  type: (p) => {
    p.result[0].build_caching_enabled = 1;
  },
  missing: (p) => {
    delete p.result[0].path_excludes;
  },
  pagination: (p) => {
    p.result_info = { total_pages: 2 };
  },
  partial: (p) => {
    p.result_info = { total_count: 2 };
  },
  failed: (p) => {
    p.success = false;
  },
})) {
  test(`indeterminate: ${name}`, async () => {
    const payload = fixture();
    change(payload);
    assert.equal((await check(env, () => Response.json(payload))).code, 2);
  });
}

for (const [name, request] of Object.entries({
  redirect: () => new Response(null, { status: 302 }),
  transport: () => {
    throw new Error("private fixture");
  },
  timeout: () => {
    throw new DOMException("private fixture", "TimeoutError");
  },
  forbidden: () => new Response("private fixture", { status: 403 }),
  malformed: () => new Response("private fixture"),
})) {
  test(name, async () =>
    assert.deepEqual(await check(env, request), {
      code: 2,
      message:
        "indeterminate: " +
        {
          redirect: "HTTP 302",
          forbidden: "HTTP 403",
          timeout: "timeout",
          transport: "request or response error",
          malformed: "invalid JSON",
        }[name],
    }),
  );
}

for (const mode of [
  "patch",
  "noop",
  "disabled",
  "bad-id",
  "denied",
  "unconfirmed",
  "unrelated",
  "third",
  "invalid-baseline",
  "initial",
  "restore",
]) {
  test(`apply: ${mode}`, async () => {
    const payload = fixture();
    const id = "12345678-1234-1234-1234-123456789abc";
    payload.result[0].trigger_uuid = mode === "bad-id" ? "../other" : id;
    if (mode !== "noop") payload.result[0].root_directory = "/old";
    const baseline = structuredClone(config);
    baseline.expected.root_directory = "/old";
    if (mode === "unrelated") payload.result[0].deploy_command = "other";
    if (mode === "third") payload.result[0].root_directory = "/third";
    if (mode === "invalid-baseline") delete baseline.expected.path_includes;
    if (mode === "restore") {
      baseline.expected.path_excludes = ["unused.txt"];
      payload.result[0].path_excludes = ["unused.txt"];
      payload.result[0].root_directory = config.expected.root_directory;
    }
    if (mode === "initial") baseline.expected = null;
    const methods = [];
    const result = await check(
      {
        ...env,
        BUILDS_EVENT_NAME: mode === "disabled" ? "workflow_dispatch" : "push",
        BUILDS_REF_PROTECTED: "true",
        BUILDS_JOB: "apply",
        BUILDS_REF: "refs/heads/main",
        BUILDS_WORKFLOW_REF:
          "ttokutake/basketball-news/.github/workflows/builds-apply.yml@refs/heads/main",
      },
      async (url, options) => {
        methods.push(options.method ?? "GET");
        if (options.method !== "PATCH") return Response.json(payload);
        assert.equal(
          url,
          `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/builds/triggers/${id}`,
        );
        assert.deepEqual(
          JSON.parse(options.body),
          mode === "restore"
            ? { path_excludes: config.expected.path_excludes }
            : {
                root_directory: config.expected.root_directory,
              },
        );
        assert.equal(options.redirect, "error");
        if (mode === "denied") return new Response(null, { status: 403 });
        if (mode === "restore")
          payload.result[0].path_excludes = config.expected.path_excludes;
        if (mode === "patch")
          payload.result[0].root_directory = config.expected.root_directory;
        return Response.json({ success: true });
      },
      true,
      () => baseline,
    );
    const expected = {
      unrelated: [2, "GET"],
      third: [2, "GET"],
      initial: [2, ""],
      "invalid-baseline": [2, ""],
      restore: [0, "GET PATCH GET"],
      patch: [0, "GET PATCH GET"],
      noop: [0, "GET"],
      disabled: [2, ""],
      "bad-id": [2, "GET"],
      denied: [2, "GET PATCH"],
      unconfirmed: [1, "GET PATCH GET"],
    };
    assert.deepEqual([result.code, methods.join(" ")], expected[mode]);
  });
}
