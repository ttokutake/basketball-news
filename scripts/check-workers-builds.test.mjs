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

import { inspect, verifyWorker } from "./inspect-workers-builds.mjs";

const initial = { ...config, expected: null };
const readEnv = { ...env, CLOUDFLARE_BUILDS_READ_TOKEN: "read-only" };
function initialResponse() {
  const p = fixture();
  p.errors = [];
  p.result_info = { count: 1, page: 1, total_count: 1, total_pages: 1 };
  p.result[0].trigger_uuid = "00000000-0000-4000-8000-000000000001";
  return p;
}
test("initial read uses only one scoped GET and never reports a baseline match", async () => {
  const calls = [];
  const result = await inspect(
    readEnv,
    (url, options) => {
      calls.push([
        url,
        options.method,
        options.redirect,
        options.headers.Authorization,
        options.body,
      ]);
      return Response.json(initialResponse());
    },
    initial,
  );
  assert.deepEqual(calls, [
    [
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/builds/workers/${tag}/triggers`,
      "GET",
      "error",
      "Bearer read-only",
      undefined,
    ],
  ]);
  assert.deepEqual(result, {
    code: 0,
    message: "GET verified: one target, 8 field types; values not compared",
  });
});
test("no initial GET for wrong declaration, missing dedicated token or invalid scope", async () => {
  let calls = 0;
  for (const [input, target] of [
    [env, initial],
    [readEnv, config],
    [readEnv, { ...initial, repository: "other" }],
    [{ ...readEnv, CLOUDFLARE_ACCOUNT_ID: "other" }, initial],
    [{ ...readEnv, CLOUDFLARE_WORKER_TAG: "invalid" }, initial],
  ]) {
    assert.equal((await inspect(input, () => calls++, target)).code, 2);
  }
  assert.equal(calls, 0);
});
test("initial read stops on ambiguous targets, incomplete data and API errors without echoing values", async () => {
  const responses = [
    () => new Response("private", { status: 403 }),
    () => new Response("private"),
    () => {
      throw new Error("private");
    },
    ...[
      (p) => {
        p.success = false;
      },
      (p) => {
        p.errors.push("private");
      },
      (p) => {
        p.result_info = { page: 1, count: 1, per_page: 1 };
      },
      (p) => {
        p.result_info.total_pages = 2;
      },
      (p) => {
        p.result = [];
      },
      (p) => {
        p.result.push(p.result[0]);
        p.result_info.count = p.result_info.total_count = 2;
      },
      (p) => {
        p.result[0].repo_connection.repo_name = "other";
      },
      (p) => {
        p.result[0].repo_connection.provider_account_name = "other";
      },
      (p) => {
        p.result[0].repo_connection.deleted_on = "today";
      },
      (p) => {
        p.result[0].external_script_id = "other";
      },
      (p) => {
        p.result[0].trigger_name = 123;
      },
      (p) => {
        p.result[0].trigger_uuid = "invalid";
      },
      (p) => {
        p.result[0].deleted_on = "today";
      },
      (p) => {
        p.result[0].build_caching_enabled = "false";
      },
      ...Object.keys(config.expected).map((key) => (p) => {
        delete p.result[0][key];
      }),
    ].map((change) => () => {
      const p = initialResponse();
      change(p);
      return Response.json(p);
    }),
  ];
  for (const reply of responses) {
    let calls = 0;
    const result = await inspect(
      readEnv,
      (_, options) => {
        calls++;
        assert.equal(options.method, "GET");
        return reply();
      },
      initial,
    );
    assert.equal(calls, 1);
    assert.equal(result.code, 2);
    assert.match(
      result.message,
      /^STOP: builds (HTTP 403|network|incomplete|target)$/,
    );
  }
});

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

test("Builds accepts an unpaginated result with optional display metadata", async () => {
  for (const name of [undefined, "Production Deploy"]) {
    const p = initialResponse();
    delete p.result_info;
    delete p.result[0].trigger_uuid;
    p.result[0].trigger_name = name;
    assert.equal(
      (await inspect(readEnv, () => Response.json(p), initial)).code,
      0,
    );
  }
});
test("missing tag resolves in memory before the scoped trigger GET", async () => {
  for (const supplied of ["", undefined]) {
    const calls = [];
    const result = await inspect(
      { ...readEnv, CLOUDFLARE_WORKER_TAG: supplied },
      (url, options) => {
        calls.push([
          url,
          options.method,
          options.redirect,
          options.headers.Authorization,
          options.body,
        ]);
        return Response.json(
          calls.length === 1 ? workerList() : initialResponse(),
        );
      },
      initial,
    );
    assert.deepEqual(
      calls,
      ["workers/scripts", `builds/workers/${tag}/triggers`].map((path) => [
        `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/${path}`,
        "GET",
        "error",
        "Bearer read-only",
        undefined,
      ]),
    );
    assert.deepEqual(result, {
      code: 0,
      message: "GET verified: one target, 8 field types; values not compared",
    });
  }
});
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
    let calls = 0;
    const r = await inspect(
      { ...readEnv, CLOUDFLARE_WORKER_TAG: "" },
      () => {
        calls++;
        return Response.json(p);
      },
      initial,
    );
    assert.equal(calls, 1);
    assert.equal(r.code, 2);
    assert.match(r.message, /^STOP: workers (incomplete|target)$/);
  }
});
test("diagnostics identify stage and failure without response text", async () => {
  for (const stage of ["workers", "builds"]) {
    for (const [reason, reply] of [
      ["HTTP 401", () => new Response("private", { status: 401 })],
      ["HTTP 403", () => new Response("private", { status: 403 })],
      ["HTTP other", () => new Response("private", { status: 429 })],
      ["incomplete", () => new Response("private")],
      [
        "network",
        () => {
          throw new Error("private");
        },
      ],
      [
        "timeout",
        () => {
          throw new DOMException("private", "TimeoutError");
        },
      ],
    ]) {
      let calls = 0;
      const r = await inspect(
        { ...readEnv, CLOUDFLARE_WORKER_TAG: "" },
        () => {
          calls++;
          if (stage === "builds" && calls === 1)
            return Response.json(workerList());
          return reply();
        },
        initial,
      );
      assert.equal(calls, stage === "workers" ? 1 : 2);
      assert.deepEqual(r, { code: 2, message: `STOP: ${stage} ${reason}` });
    }
  }
});
test("resolved tag must match trigger metadata", async () => {
  const trigger = initialResponse();
  trigger.result[0].external_script_id = "c".repeat(32);
  const replies = [workerList(), trigger];
  assert.equal(
    (
      await inspect(
        { ...readEnv, CLOUDFLARE_WORKER_TAG: "" },
        () => Response.json(replies.shift()),
        initial,
      )
    ).code,
    2,
  );
  assert.equal(replies.length, 0);
});

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("private review produces only the allowed declaration, without logging or overwrite", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixture-builds-"));
  const review = join(dir, "review.json");
  const candidate = join(dir, "candidate.json");
  const prepare = (input, success) => {
    writeFileSync(review, JSON.stringify(input));
    const result = spawnSync(
      "pwsh",
      ["-NoProfile", "-File", "scripts/prepare-baseline.ps1", review],
      { encoding: "utf8" },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status === 0, success);
    assert.equal(result.stdout, "");
    assert.ok(
      !result.stderr.includes(tag) && !result.stderr.includes("fixture-build"),
    );
  };
  const expected = {
    ...config.expected,
    build_command: 'fixture-build "日本語" \\path',
  };
  const input = { tag, expected };
  prepare({ ...input, token: "fixture" }, false);
  prepare({ tag, expected: { ...expected, extra: true } }, false);
  prepare({ tag, expected: { ...expected, branch_includes: [1] } }, false);
  prepare({ tag, expected: { ...expected, deploy_command: tag } }, false);
  prepare(input, true);
  prepare({ tag, expected: config.expected }, false);
  const result = JSON.parse(readFileSync(candidate, "utf8"));
  assert.ok(validDeclaration(result));
  assert.deepEqual(result, { ...config, expected });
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
