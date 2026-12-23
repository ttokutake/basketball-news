import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  pushBaseline,
  check as run,
  validDeclaration,
} from "./check-workers-builds.mjs";
import { verifyWorker, workerIdentity } from "./inspect-workers-builds.mjs";
import declaration from "./workers-builds.json" with { type: "json" };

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
    previews_enabled: false,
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

test("push baseline only accepts the current path and exact checkout", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "builds-layout-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--no-gpg-sign",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  const baseline = (before, after) =>
    pushBaseline({ BUILDS_BEFORE_SHA: before, GITHUB_SHA: after }, cwd);
  git("init", "-q", "--template=");
  const old = join(cwd, "workers-builds.json");
  const current = join(cwd, "infra/workers-builds/workers-builds.json");
  writeFileSync(old, JSON.stringify(config));
  const original = commit();
  mkdirSync(join(cwd, "infra/workers-builds"), { recursive: true });
  renameSync(old, current);
  const moved = commit();
  assert.throws(() => baseline(original, moved));

  const edited = structuredClone(config);
  edited.expected.root_directory = "/edited";
  writeFileSync(current, JSON.stringify(edited));
  const changed = commit();
  assert.deepEqual(baseline(moved, changed), config);
  assert.throws(() => baseline(original, changed));
  assert.throws(() => baseline(original, moved)); // stale HEAD

  writeFileSync(old, JSON.stringify(config));
  writeFileSync(current, "invalid");
  const malformed = commit();
  assert.deepEqual(baseline(changed, malformed), edited);
  writeFileSync(current, JSON.stringify(config));
  assert.throws(() => baseline(malformed, commit()));
});

const tag = "a".repeat(32);
const env = {
  CLOUDFLARE_ACCOUNT_ID: "b".repeat(32),
  CLOUDFLARE_WORKER_TAG: tag,
  CLOUDFLARE_API_TOKEN: "fixture",
};
const legacy = structuredClone(config);
delete legacy.expected.previews_enabled;
const workerUrl = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/builds/workers/${tag}`;
function fixture() {
  return {
    success: true,
    result: [
      {
        ...structuredClone(legacy.expected),
        trigger_uuid: "12345678-1234-1234-1234-123456789abc",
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

test("uses a scoped read and compares nine fields", async () => {
  const result = await check(env, (url, options) => {
    if (url === workerUrl) return Response.json(workerSettings(false));
    assert.equal(
      new URL(url).pathname,
      `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/builds/workers/${tag}/triggers`,
    );
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json(fixture());
  });
  assert.deepEqual(result, {
    code: 0,
    message: "match: 9 fields; previews_enabled=false",
  });
});

test("only field names appear in drift output", async () => {
  const payload = fixture();
  Object.assign(payload.result[0], {
    branch_includes: ["release"],
    deploy_command: "private fixture",
  });
  assert.deepEqual(
    await check(env, (url) =>
      Response.json(url === workerUrl ? workerSettings(false) : payload),
    ),
    {
      code: 1,
      message: "drift: branch_includes, deploy_command",
    },
  );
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
    assert.equal(
      (
        await check(env, (url) =>
          Response.json(url === workerUrl ? workerSettings(false) : payload),
        )
      ).code,
      2,
    );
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
        if (url === workerUrl && options.method === "GET")
          return Response.json(workerSettings(false));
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
      unrelated: [2, "GET GET"],
      third: [2, "GET GET"],
      initial: [2, ""],
      "invalid-baseline": [2, ""],
      restore: [0, "GET GET PATCH GET GET"],
      patch: [0, "GET GET PATCH GET GET"],
      noop: [0, "GET GET"],
      disabled: [2, ""],
      "bad-id": [2, "GET"],
      denied: [2, "GET GET PATCH"],
      unconfirmed: [1, "GET GET PATCH GET GET"],
    };
    assert.deepEqual([result.code, methods.join(" ")], expected[mode]);
  });
}

const readEnv = {
  CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_BUILDS_READ_TOKEN: "read-only",
};
function workerList() {
  return {
    success: true,
    errors: [],
    result: [
      { id: "basketball-news-preview", tag: "d".repeat(32) },
      { id: "basketball-news", tag },
    ],
  };
}

test("invalid Worker lists never reach Builds", async () => {
  for (const mutate of [
    (p) => {
      p.result = [];
    },
    (p) => {
      p.result.push({ ...p.result[1], tag: "f".repeat(32) });
    },
    (p) => {
      p.result[1].id = "basketball-news-preview";
    },
    (p) => {
      p.result[1].tag = "../private";
    },
    (p) => {
      p.result[0].tag = tag;
    },
    (p) => {
      delete p.result[0].id;
    },
    (p) => {
      p.result_info = { page: 1, total_pages: 2 };
    },
    (p) => {
      p.result_info = { total_count: 2000, count: 2 };
    },
    (p) => {
      p.result_info = { page: 2, total_count: 2 };
    },
    (p) => {
      p.result_info = { count: 1, total_pages: 1 };
    },
    (p) => {
      p.result_info = { per_page: 1, total_pages: 1 };
    },
    (p) => {
      p.result_info = {};
    },
    (p) => {
      p.errors = ["private"];
    },
    (p) => {
      p.success = false;
    },
  ]) {
    const p = workerList();
    mutate(p);
    assert.equal(
      await verifyWorker(readEnv, () => Response.json(p)),
      undefined,
    );
  }
});
test("Worker verification fails closed on missing credentials or HTTP denial", async () => {
  assert.equal(await verifyWorker({}, () => assert.fail()), undefined);
  assert.equal(
    await verifyWorker(readEnv, () => new Response("private", { status: 403 })),
    undefined,
  );
});

test("mask only a unique identity from a complete scoped GET", async () => {
  const row = { id: "basketball-news", tag };
  for (const [rows, wanted] of [
    [[row], tag],
    [[], undefined],
    [[row, row], undefined],
    [[{ ...row, id: "other" }], undefined],
  ]) {
    assert.equal(
      await verifyWorker(readEnv, (url, opts) => {
        assert.equal(opts.method, "GET");
        assert.equal(opts.redirect, "error");
        assert.ok(url.endsWith("/workers/scripts"));
        return Response.json({ success: true, errors: [], result: rows });
      }),
      wanted,
    );
  }
});

test("only a protected main plan can forward the exact unmasked Worker tag", async () => {
  const plan = {
    ...readEnv,
    GITHUB_ACTIONS: "true",
    GITHUB_ENV: "/fixture",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_JOB: "plan",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_REPOSITORY: "ttokutake/basketball-news",
    CLOUDFLARE_WORKER_TAG: tag,
  };
  const request = () => Response.json(workerList());
  for (const event of ["push", "workflow_dispatch"]) {
    assert.deepEqual(
      await workerIdentity(
        "--verify-plan-worker",
        { ...plan, GITHUB_EVENT_NAME: event },
        request,
      ),
      { tag, masked: false },
    );
  }
  for (const override of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_JOB: "check" },
    { GITHUB_REF: "refs/heads/topic" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REPOSITORY: "other/basketball-news" },
    { GITHUB_ENV: "" },
  ]) {
    assert.equal(
      await workerIdentity(
        "--verify-plan-worker",
        { ...plan, ...override },
        () => assert.fail("untrusted context must not call the API"),
      ),
      undefined,
    );
  }
  for (const configured of ["", tag.toUpperCase(), "c".repeat(32)]) {
    assert.equal(
      await workerIdentity(
        "--verify-plan-worker",
        { ...plan, CLOUDFLARE_WORKER_TAG: configured },
        request,
      ),
      undefined,
    );
  }
  assert.deepEqual(
    await workerIdentity(
      "--mask-worker",
      { ...readEnv, GITHUB_ACTIONS: "true", GITHUB_ENV: "/fixture" },
      request,
    ),
    { tag, masked: true },
  );
});

for (const [name, live, code] of [
  ["base stays valid while a proposal is pending", {}, 0],
  [
    "a web change declared by the PR is allowed",
    { root_directory: "/proposal" },
    0,
  ],
  [
    "a different web value is undeclared drift",
    { root_directory: "/other" },
    1,
  ],
  [
    "an unrelated web change still fails",
    { deploy_command: "private fixture" },
    1,
  ],
]) {
  test(`proposal: ${name}`, async () => {
    const proposal = structuredClone(config);
    proposal.expected.root_directory = "/proposal";
    const payload = fixture();
    Object.assign(payload.result[0], live);
    const result = await run(
      env,
      (url, options) => {
        assert.equal(options.method ?? "GET", "GET");
        return Response.json(
          url === workerUrl ? workerSettings(false) : payload,
        );
      },
      false,
      undefined,
      config,
      proposal,
    );
    assert.equal(result.code, code);
    assert.ok(!result.message.includes("private fixture"));
  });
}

test("invalid proposals and attempts to combine proposal and apply make no requests", async () => {
  for (const [apply, proposal] of [
    [false, null],
    [false, { ...config, expected: null }],
    [true, config],
  ]) {
    let reads = 0;
    const result = await run(
      env,
      () => reads++,
      apply,
      undefined,
      config,
      proposal,
    );
    assert.equal(result.code, 2);
    assert.equal(reads, 0);
  }
});

function workerSettings(enabled) {
  return {
    success: true,
    result: {
      script_tag: tag,
      git_repository: fixture().result[0].repo_connection,
      previews_enabled: enabled,
      production_settings: { environment_variables: { value: "private" } },
    },
  };
}

for (const [label, value] of Object.entries({
  disabled: false,
  enabled: true,
  missing: undefined,
  invalid: "false",
  forbidden: 403,
  wrongRepo: false,
  wrongTag: false,
  failed: false,
  stale: false,
  combined: false,
})) {
  test(`register previews read-only: ${label}`, async () => {
    const candidate = structuredClone(config);
    const payload = fixture();
    const settings = workerSettings(value);
    if (label === "wrongRepo")
      settings.result.git_repository.repo_name = "other";
    if (label === "wrongTag") settings.result.script_tag = "c".repeat(32);
    if (label === "failed") settings.errors = [{ message: "private" }];
    if (label === "stale") payload.result[0].build_command = "private";
    if (label === "combined") candidate.expected.build_command = "private";
    const calls = [];
    const result = await run(
      env,
      (url, options) => {
        calls.push([url, options.method, options.redirect]);
        if (url.endsWith("/triggers")) return Response.json(payload);
        if (value === 403) return new Response("private", { status: 403 });
        return Response.json(settings);
      },
      false,
      () => legacy,
      candidate,
      undefined,
      { plan: true },
    );
    assert.equal(result.code, label === "disabled" ? 0 : 2);
    assert.doesNotMatch(result.message, /private|fixture/);
    assert.equal(result.update, undefined);
    assert.ok(
      calls.every(
        ([, method, redirect]) => method === "GET" && redirect === "error",
      ),
    );
    if (label === "disabled") {
      assert.equal(calls.length, 2);
      assert.equal(
        calls[1][0],
        `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/builds/workers/${tag}`,
      );
    }
  });
}

const enabledConfig = structuredClone(config);
enabledConfig.expected.previews_enabled = true;
test("PR accepts only declared preview values and rejects removal", async () => {
  const read = (url) =>
    Response.json(url === workerUrl ? workerSettings(false) : fixture());
  for (const [main, candidate, code] of [
    [config, enabledConfig, 0],
    [enabledConfig, config, 0],
    [enabledConfig, enabledConfig, 1],
    [config, legacy, 2],
  ]) {
    const result = await run(env, read, false, undefined, main, candidate);
    assert.equal(result.code, code);
    if (code === 1) assert.match(result.message, /drift: previews_enabled/);
    assert.doesNotMatch(result.message, /private/);
  }
});

for (const mode of [
  "disable",
  "enable",
  "both",
  "unverified",
  "denied",
  "unexpected",
  "legacy",
  "noop",
  "partial",
  "ambiguous",
  "unchanged-field-drift",
]) {
  test(`apply preview settings: ${mode}`, async () => {
    const target = mode === "enable" ? enabledConfig : config;
    const baseline = structuredClone(
      mode === "enable" ? config : enabledConfig,
    );
    if (mode === "unchanged-field-drift")
      baseline.expected.previews_enabled = false;
    const triggers = fixture();
    const settings = workerSettings(mode !== "enable" && mode !== "noop");
    const both = mode === "both" || mode === "partial";
    if (both) baseline.expected.build_caching_enabled = true;
    if (both || mode === "unexpected")
      triggers.result[0].build_caching_enabled = true;
    const id = triggers.result[0].trigger_uuid;
    const context = {
      ...env,
      BUILDS_EVENT_NAME: "push",
      BUILDS_REF_PROTECTED: "true",
      BUILDS_JOB: "apply",
      BUILDS_REF: "refs/heads/main",
      BUILDS_WORKFLOW_REF:
        "ttokutake/basketball-news/.github/workflows/builds-apply.yml@refs/heads/main",
    };
    const writes = [];
    const request = (url, options) => {
      if (options.method === "GET")
        return Response.json(url === workerUrl ? settings : triggers);
      writes.push([url, options.method, JSON.parse(options.body)]);
      if (mode === "denied") return new Response("private", { status: 403 });
      if (mode === "ambiguous")
        return Response.json({
          success: true,
          errors: [{ message: "private" }],
        });
      if (mode !== "unverified" && mode !== "partial")
        Object.assign(
          url === workerUrl ? settings.result : triggers.result[0],
          JSON.parse(options.body),
        );
      return Response.json({ success: true });
    };
    const before = () => (mode === "legacy" ? legacy : baseline);
    const plan = await run(env, request, false, before, target, undefined, {
      plan: true,
    });
    assert.deepEqual(writes, []);
    const refused = ["unexpected", "legacy", "unchanged-field-drift"].includes(
      mode,
    );
    assert.equal(plan.code, refused ? 2 : mode === "noop" ? 0 : 1);
    const result = await run(context, request, true, before, target);
    const expected = [];
    if (both)
      expected.push([
        `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/builds/triggers/${id}`,
        "PATCH",
        { build_caching_enabled: false },
      ]);
    if (!refused && mode !== "noop" && mode !== "partial")
      expected.push([
        workerUrl,
        "PATCH",
        { previews_enabled: mode === "enable" },
      ]);
    assert.deepEqual(writes, expected);
    assert.equal(
      result.code,
      refused || mode === "denied" || mode === "ambiguous"
        ? 2
        : mode === "unverified" || mode === "partial"
          ? 1
          : 0,
    );
    assert.doesNotMatch(result.message, /private|fixture/);
  });
}
