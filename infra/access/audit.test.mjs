import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { audit } from "./audit.mjs";
import { diagnose, intent, plan, select } from "./plan.mjs";
import { openReceipt, schemaReceipt } from "./schema-receipt.mjs";
import { lookup, verified } from "./worker.mjs";

const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
function fixture() {
  const expected = {
    application_id: id(1),
    policy_id: id(2),
    google_idp_id: id(3),
    app_name: "demo",
    policy_name: "single",
    worker_id: "demo",
    hostname: "demo.example.org",
    path: "/",
    auto_redirect: true,
    precedence: 1,
    session_duration: "24h",
  };
  const env = {
    ACCESS_REVIEWED: "true",
    ACCESS_ACCOUNT_ID: "a".repeat(32),
    ACCESS_OWNER_EMAIL: "demo@example.org",
    CLOUDFLARE_ACCESS_READ_TOKEN: "fake-only",
  };
  const app = {
    id: id(1),
    name: "demo",
    type: "self_hosted",
    domain: expected.hostname,
    destinations: [{ type: "worker", worker_id: "demo" }],
    allowed_idps: [id(3)],
    auto_redirect_to_identity: true,
    session_duration: "24h",
    policies: [{ id: id(2), precedence: 1 }],
  };
  const policy = {
    id: id(2),
    name: "single",
    decision: "allow",
    reusable: true,
    app_count: 1,
    include: [{ email: { email: env.ACCESS_OWNER_EMAIL } }],
    require: [{ login_method: { id: expected.google_idp_id } }],
    exclude: [],
  };
  const apps = [app];
  const info = { page: 1, total_pages: 1, count: 1, total_count: 1 };
  const calls = [];
  async function run(transform = (x) => x) {
    if (env.ACCESS_MODE !== "scope")
      env.ACCESS_EXPECTED_JSON = JSON.stringify(expected);
    return audit(env, async (url, opts) => {
      calls.push([
        url,
        opts.method,
        opts.redirect,
        opts.headers.Authorization ===
          `Bearer ${env.CLOUDFLARE_ACCESS_READ_TOKEN}`,
      ]);
      const result = [apps, app, policy][calls.length - 1];
      return transform({
        status: 200,
        json: async () => ({
          success: true,
          errors: [],
          result,
          result_info: info,
        }),
      });
    });
  }
  return { expected, env, app, policy, apps, info, calls, run };
}
test("fixed account endpoints, no redirects or writes", async () => {
  const { run, calls, env } = fixture();
  assert.equal(await run(), "MATCH: checked fields only");
  assert.deepEqual(
    calls,
    ["apps?page=1&per_page=50", `apps/${id(1)}`, `policies/${id(2)}`].map(
      (p) => [
        `https://api.cloudflare.com/client/v4/accounts/${env.ACCESS_ACCOUNT_ID}/access/${p}`,
        "GET",
        "error",
        true,
      ],
    ),
  );
});
test("public path must match exactly", async () => {
  const { run, expected, app } = fixture();
  expected.worker_id = null;
  expected.path = "/news";
  app.domain += expected.path;
  app.destinations = [{ type: "public", uri: app.domain }];
  assert.match(await run(), /^MATCH/);
});
for (const [name, mutate] of Object.entries({
  "wrong hostname": (f) => {
    f.app.domain = "other.example.org";
  },
  "missing worker": (f) => {
    delete f.app.destinations;
  },
  "other worker": (f) => {
    f.app.destinations[0].worker_id = "other";
  },
  "wrong path": (f) => {
    f.app.destinations[0].uri = "demo.example.org/other";
  },
  "all IdPs": (f) => {
    f.app.allowed_idps = [];
  },
  "alternate IdP": (f) => {
    f.app.allowed_idps.push(id(4));
  },
  "unexpected policy": (f) => {
    f.app.policies.push({ id: id(4) });
  },
  "binding inconsistent": (f) => {
    f.app.policies[0].decision = "deny";
  },
  precedence: (f) => {
    f.app.policies[0].precedence = 2;
  },
  preflight: (f) => {
    f.app.options_preflight_bypass = true;
  },
  shared: (f) => {
    f.policy.app_count = 2;
  },
  "missing count": (f) => {
    delete f.policy.app_count;
  },
  "non-reusable": (f) => {
    f.policy.reusable = false;
  },
  bypass: (f) => {
    f.policy.decision = "bypass";
  },
  "other email": (f) => {
    f.policy.include[0].email.email = "other@example.org";
  },
  "extra selector": (f) => {
    f.policy.include[0].everyone = {};
  },
  "extra include": (f) => {
    f.policy.include.push({ everyone: {} });
  },
  "missing require": (f) => {
    delete f.policy.require;
  },
  exclude: (f) => {
    f.policy.exclude = [{}];
  },
  "partial inventory": (f) => {
    f.info.total_pages = 2;
  },
  "wildcard overlay": (f) => {
    f.apps.push({
      ...f.app,
      id: id(5),
      policies: [],
      destinations: [{ type: "public", uri: "*.example.org" }],
    });
    f.info.count = f.info.total_count = 2;
  },
  "nested path": (f) => {
    f.apps.push({
      ...f.app,
      id: id(5),
      policies: [],
      destinations: [{ type: "public", uri: "demo.example.org/admin" }],
    });
    f.info.count = f.info.total_count = 2;
  },
})) {
  test(name, async () => {
    const f = fixture();
    mutate(f);
    assert.match(await f.run(), /^STOP:/);
  });
}
test("no requests on unsafe or unconfirmed inputs", async () => {
  for (const change of [
    { ACCESS_REVIEWED: "false" },
    { ACCESS_ACCOUNT_ID: "../" },
    { ACCESS_OWNER_EMAIL: "*@example.org" },
    { CLOUDFLARE_ACCESS_READ_TOKEN: "", CLOUDFLARE_API_TOKEN: "wrong" },
  ]) {
    const f = fixture();
    Object.assign(f.env, change);
    assert.match(await f.run(), /^STOP:/);
    assert.equal(f.calls.length, 0);
  }
});
test("refusals, malformed responses and exceptions never echo data", async () => {
  for (const transform of [
    () => ({ status: 403 }),
    () => ({ status: 429 }),
    () => ({
      status: 200,
      json: async () => ({ success: false, errors: ["private"] }),
    }),
    () => {
      throw new Error("private");
    },
    () => ({ status: 200, json: async () => null }),
  ]) {
    const f = fixture();
    assert.equal(await f.run(transform), "STOP: invalid input or API failure");
    assert.equal(f.calls.length, 1);
  }
});

test("other hosts cannot share the policy under a case variant UUID", async () => {
  const f = fixture();
  f.expected.policy_id = f.policy.id = f.app.policies[0].id = id("a");
  f.apps.push({
    ...f.app,
    id: id(5),
    domain: "other.example.org",
    destinations: [{ type: "public", uri: "other.example.org" }],
    policies: [{ id: f.policy.id.toUpperCase() }],
  });
  f.info.count = f.info.total_count = 2;
  assert.equal(await f.run(), "STOP: scope");
  assert.equal(f.calls.length, 1);
});

test("inconsistent binding and invalid bypass metadata stop comparison", async () => {
  for (const change of [
    (app) => {
      app.policies[0].app_count = 2;
    },
    (app) => {
      app.options_preflight_bypass = null;
    },
  ]) {
    const f = fixture();
    change(f.app);
    assert.equal(await f.run(), "STOP: drift or incomplete fields");
  }
});

function scope() {
  const f = fixture();
  const { hostname, path, app_name } = f.expected;
  f.env.ACCESS_MODE = "scope";
  f.env.ACCESS_SCOPE_JSON = JSON.stringify({ hostname, path, app_name });
  return f;
}
test("scope performs three scoped GETs without the baseline or values in output", async () => {
  const f = scope();
  assert.equal(
    await f.run(),
    "SCOPE OK: 1 app, 1 IdP reference, 1 policy, 1 email; baseline not compared",
  );
  assert.equal(f.env.ACCESS_EXPECTED_JSON, undefined);
  assert.equal(f.calls.length, 3);
  for (const [url, method, redirect, auth] of f.calls) {
    assert.ok(
      url.startsWith(
        "https://api.cloudflare.com/client/v4/accounts/" +
          f.env.ACCESS_ACCOUNT_ID +
          "/access/",
      ),
    );
    assert.deepEqual([method, redirect, auth], ["GET", "error", true]);
  }
});
for (const [label, change] of Object.entries({
  "wrong name": (f) => {
    f.app.name = "other";
  },
  "wrong host": (f) => {
    f.app.domain = "other.example.org";
  },
  "wrong path": (f) => {
    f.app.domain += "/admin";
  },
  "duplicate name": (f) => {
    f.apps.push({
      ...f.app,
      id: id(6),
      domain: "other.example.org",
      policies: [],
      destinations: [{ type: "public", uri: "other.example.org" }],
    });
    f.info.total_count = f.info.count = 2;
  },
  "shared policy": (f) => {
    f.policy.app_count = 2;
  },
  "different email": (f) => {
    f.env.ACCESS_OWNER_EMAIL = "other@example.org";
  },
  "extra condition": (f) => {
    f.policy.require.push({ everyone: {} });
  },
  "additional selector": (f) => {
    f.policy.include[0].everyone = {};
  },
  "no filter": (f) => {
    delete f.policy.exclude;
  },
  bypass: (f) => {
    f.app.options_preflight_bypass = true;
  },
  deny: (f) => {
    f.policy.decision = "deny";
  },
  "unbounded IdPs": (f) => {
    f.app.allowed_idps = [];
  },
  "invalid policy ID": (f) => {
    f.app.policies[0].id = "../bad";
  },
  "missing session": (f) => {
    delete f.app.session_duration;
  },
  "invalid page size": (f) => {
    f.info.per_page = 0;
  },
  "missing page": (f) => {
    f.info.total_pages = 2;
  },
  "other route": (f) => {
    f.apps.push({
      ...f.app,
      id: id(6),
      name: "overlay",
      policies: [],
      destinations: [{ type: "public", uri: "demo.example.org/sub" }],
    });
    f.info.count = f.info.total_count = 2;
  },
})) {
  test(`scope rejects ${label}`, async () => {
    const f = scope();
    change(f);
    assert.match(await f.run(), /^STOP:/);
  });
}
test("no mode fallback or GET for invalid private inputs", async () => {
  for (const change of [
    { ACCESS_MODE: "unknown" },
    { ACCESS_REVIEWED: "false" },
    { ACCESS_SCOPE_JSON: "{}" },
    { CLOUDFLARE_ACCESS_READ_TOKEN: "" },
  ]) {
    const f = scope();
    Object.assign(f.env, change);
    assert.match(await f.run(), /^STOP:/);
    assert.equal(f.calls.length, 0);
  }
  const f = scope();
  f.env.ACCESS_MODE = "compare";
  assert.match(await audit(f.env, () => assert.fail()), /^STOP:/);
});
test("scope reports only fixed stages and stops at the same GET", async () => {
  const cases = [
    [
      "INPUT",
      0,
      (f) => {
        f.env.ACCESS_SCOPE_JSON = "private-invalid";
      },
    ],
    ["API", 1, null, () => ({ status: 403, body: "private" })],
    [
      "API",
      1,
      null,
      () => ({
        status: 200,
        json: () => {
          throw Error("private");
        },
      }),
    ],
    [
      "INVENTORY",
      1,
      (f) => {
        f.info.total_pages = 2;
      },
    ],
    [
      "TARGET",
      1,
      (f) => {
        f.apps.push({ ...f.app, id: id(6) });
        f.info.count = f.info.total_count = 2;
      },
    ],
    [
      "WORKER_HOST",
      1,
      (f) => {
        delete f.app.domain;
      },
    ],
    [
      "POLICY_DECISION",
      3,
      (f) => {
        f.policy.decision = "deny";
      },
    ],
  ];
  for (const [code, count, change, transform] of cases) {
    const f = scope();
    change?.(f);
    assert.equal(await f.run(transform), `STOP: ${code}`);
    assert.equal(f.calls.length, count);
  }
});

test("scope reports fixed final-check reasons without resolved values", async () => {
  const cases = [
    [
      "POLICY_SESSION",
      (f) => {
        delete f.app.session_duration;
      },
    ],
    [
      "POLICY_IDP",
      (f) => {
        f.app.allowed_idps.push(id(4));
      },
    ],
    [
      "POLICY_OPTIONS",
      (f) => {
        f.policy.approval_required = true;
      },
    ],
    [
      "POLICY_REUSE",
      (f) => {
        delete f.policy.app_count;
      },
    ],
    [
      "POLICY_INCLUDE",
      (f) => {
        f.policy.include[0].email.email = "hidden@example.org";
      },
    ],
    [
      "POLICY_FILTERS_REQUIRE_MISSING_EXCLUDE_EMPTY",
      (f) => {
        delete f.policy.require;
      },
    ],
    [
      "POLICY_BINDING_FIELDS",
      (f) => {
        f.app.policies[0].include = [];
      },
    ],
  ];
  for (const [code, change] of cases) {
    const f = scope();
    change(f);
    assert.equal(await f.run(), `STOP: ${code}`);
    assert.equal(f.calls.length, 3);
  }
});

test("scope classifies both filter fields and accepts only the expected rule", async () => {
  const states = {
    MISSING: undefined,
    NULL: null,
    TYPE: { private: "Never printed" },
    NONEMPTY: [{ private: "Never printed" }],
    EMPTY: [],
  };
  for (const [requireShape, requireValue] of Object.entries({
    ...states,
    MATCH: [{ login_method: { id: id(3) } }],
  })) {
    for (const [excludeShape, excludeValue] of Object.entries(states)) {
      const f = scope();
      for (const [key, value] of [
        ["require", requireValue],
        ["exclude", excludeValue],
      ]) {
        if (value === undefined) delete f.policy[key];
        else f.policy[key] = value;
      }
      const result = await f.run();
      if (requireShape === "MATCH" && excludeShape === "EMPTY") {
        assert.match(result, /^SCOPE OK:/);
      } else {
        assert.equal(
          result,
          `STOP: POLICY_FILTERS_REQUIRE_${requireShape}_EXCLUDE_${excludeShape}`,
        );
      }
      assert.equal(f.calls.length, 3);
    }
  }
});

test("both modes reject wrong, repeated, or extra login method selectors", async () => {
  for (const make of [fixture, scope]) {
    for (const rules of [
      [],
      [{ login_method: { id: id(4) } }],
      [{ email: { email: "fixture@example.org" } }],
      [{ login_method: { id: id(3), extra: false } }],
      [{ login_method: { id: id(3) }, everyone: {} }],
      [{ login_method: { id: id(3) } }, { login_method: { id: id(4) } }],
    ]) {
      const f = make();
      f.policy.require = rules;
      assert.match(await f.run(), /^STOP:/);
      assert.equal(f.calls.length, 3);
    }
  }
});

test("an inline login method rule must agree with the reusable policy", async () => {
  const f = scope();
  f.app.policies[0].require = [{ login_method: { id: id(4) } }];
  assert.equal(await f.run(), "STOP: POLICY_BINDING_FIELDS");
});

const runContext = {
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_SHA: "c".repeat(40),
};
const metadata = {
  name: "basketball-news",
  id: "b".repeat(32),
  subdomain: { enabled: true, url: "https://basketball-news.demo.workers.dev" },
};
async function proof(result = metadata, status = 200) {
  const account = "a".repeat(32);
  let called = 0;
  const value = await lookup(
    {
      ...runContext,
      CLOUDFLARE_ACCOUNT_ID: account,
      CLOUDFLARE_BUILDS_READ_TOKEN: "fake",
    },
    async (url, opts) => {
      called++;
      assert.equal(
        url,
        `https://api.cloudflare.com/client/v4/accounts/${account}/workers/workers/basketball-news`,
      );
      assert.equal(opts.method, "GET");
      assert.equal(opts.redirect, "error");
      return { status, json: () => ({ success: true, errors: [], result }) };
    },
  );
  assert.equal(called, 1);
  assert.equal(value.tag, metadata.id);
  assert.match(value.proof, /^[a-f0-9]{64}$/);
  return value.proof;
}
async function bound() {
  const f = fixture();
  delete f.app.domain;
  f.expected.worker_id = f.app.destinations[0].worker_id = metadata.id;
  f.expected.hostname = new URL(metadata.subdomain.url).hostname;
  Object.assign(f.env, runContext, { WORKER_PROOF: await proof() });
  return f;
}
test("worker proof supports both modes without exposing values", async () => {
  const f = await bound();
  assert.equal(await f.run(), "MATCH: checked fields only");
  f.env.ACCESS_MODE = "scope";
  const { hostname, path, app_name } = f.expected;
  f.env.ACCESS_SCOPE_JSON = JSON.stringify({ hostname, path, app_name });
  f.calls.length = 0;
  assert.equal(
    await f.run(),
    "SCOPE OK: 1 app, 1 IdP reference, 1 policy, 1 email; baseline not compared",
  );
  assert.equal(f.calls.length, 3);
});
test("proof is bound to account, Worker, root, hostname, run, SHA and time", async () => {
  const { env, expected } = await bound();
  for (const change of [
    { ACCESS_ACCOUNT_ID: "d".repeat(32) },
    { GITHUB_RUN_ID: "124" },
    { GITHUB_SHA: "e".repeat(40) },
    { WORKER_PROOF: "" },
  ])
    assert.equal(verified({ ...env, ...change }, expected), false);
  for (const change of [
    { worker_id: "e".repeat(32) },
    { hostname: "basketball-news.other.workers.dev" },
    { path: "/sub" },
  ])
    assert.equal(verified(env, { ...expected, ...change }), false);
  assert.equal(
    verified(env, expected, Math.floor(Date.now() / 60000) + 10),
    false,
  );
});
test("explicit conflicts in either response and policy drift still stop", async () => {
  for (const change of [
    (f) => {
      f.apps[0].domain = "other.example.org";
    },
    (f) => {
      f.app.self_hosted_domains = [];
    },
    (f) => {
      f.app.destinations[0].worker_id = "d".repeat(32);
    },
    (f) => {
      f.app.destinations[0].uri = "other.example.org";
    },
    (f) => {
      f.policy.include.push({ everyone: {} });
    },
  ]) {
    const f = await bound();
    f.apps[0] = structuredClone(f.app);
    change(f);
    assert.match(await f.run(), /^STOP:/);
  }
});
test("disabled, unexpected or unavailable Worker cannot issue proof", async () => {
  await assert.rejects(proof(metadata, 403));
  for (const change of [
    { name: "other" },
    { id: "invalid" },
    { subdomain: { ...metadata.subdomain, enabled: false } },
    ...[
      "http://basketball-news.demo.workers.dev",
      "https://basketball-news.demo.workers.dev/x",
      "https://bad.invalid",
    ].map((url) => ({ subdomain: { enabled: true, url } })),
  ])
    await assert.rejects(proof({ ...metadata, ...change }));
});

const base = readFileSync(new URL("./policy.json", import.meta.url), "utf8")
  .replaceAll("\r\n", "\n")
  .replace(/"session_duration": "[^"]+"/, '"session_duration": "preserve"');
test("only the canonical owner-only policy and finite duration verbs parse", () => {
  assert.equal(intent(base), "preserve");
  assert.equal(intent(base.replace("preserve", "12h")), "12h");
  for (const candidate of [
    base.replace("allow", "bypass"),
    base.replace("owner-only", "everyone"),
    base.replace("reviewed-single-worker", "other"),
    base.replace("reviewed-google-idp", "any"),
    base.replace('"exclude": []', '"exclude": [], "exclude": []'),
    base.replace('"preserve"', '"24h", "__proto__": {}'),
    base.replace("preserve", "36h"),
    base.replace("preserve", "24h\\nother"),
    "{}",
    "not json",
    "x".repeat(513),
  ])
    assert.throws(() => intent(candidate));
});

async function candidate(edit = () => {}) {
  const sha = "e".repeat(40);
  const repo = { id: 1488747351, default_branch: "main" };
  const user = { id: 8026028 };
  const env = {
    ...runContext,
    GITHUB_REPOSITORY: "ttokutake/basketball-news",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_ACTOR: "ttokutake",
    GITHUB_ACTOR_ID: "8026028",
    GITHUB_TRIGGERING_ACTOR: "ttokutake",
    GITHUB_EVENT_NAME: "workflow_run",
    GH_TOKEN: "fake",
  };
  const run = {
    event: "pull_request",
    path: ".github/workflows/ci.yml",
    run_attempt: 1,
    conclusion: "success",
    actor: user,
    head_repository: repo,
    head_sha: sha,
    pull_requests: [{ number: 12 }],
  };
  const pr = {
    state: "open",
    number: 12,
    user,
    head: { repo, sha },
    base: { repo, ref: "main", sha: env.GITHUB_SHA },
  };
  const path = "infra/access/policy.json";
  const proposed = base.replace("preserve", "24h");
  const file = {
    type: "file",
    path,
    encoding: "base64",
    size: proposed.length,
    content: Buffer.from(proposed).toString("base64"),
  };
  const main = { sha: env.GITHUB_SHA };
  edit({ env, run, pr, file, main });
  const urls = ["commits/main", "pulls/12", `contents/${path}?ref=${sha}`];
  let i = 0;
  return select(
    env,
    { repository: repo, workflow_run: run },
    base,
    async (url, options) => {
      assert.equal(
        url,
        `https://api.github.com/repos/ttokutake/basketball-news/${urls[i]}`,
      );
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      return { status: 200, json: () => [main, pr, file][i++] };
    },
  );
}

test("read a single SHA-pinned file; manual reads main only", async () => {
  assert.equal(await candidate(), "24h");
  assert.equal(
    await candidate(({ env }) => {
      env.GITHUB_EVENT_NAME = "workflow_dispatch";
    }),
    "preserve",
  );
  assert.equal(
    await candidate(({ file }) => {
      file.size = base.length;
      file.content = Buffer.from(base).toString("base64");
    }),
    "skip",
  );
});

test("reject stale, forged, unrelated, oversized and repeated plans", async () => {
  for (const edit of [
    ({ env }) => {
      env.GITHUB_REF_PROTECTED = "false";
    },
    ({ env }) => {
      env.GITHUB_RUN_ATTEMPT = "2";
    },
    ({ env }) => {
      env.GITHUB_TRIGGERING_ACTOR = "other";
    },
    ({ main }) => {
      main.sha = "0".repeat(40);
    },
    ({ run }) => {
      run.head_repository = { id: 1 };
    },
    ({ run }) => {
      run.run_attempt = 2;
    },
    ({ run }) => {
      run.pull_requests = [];
    },
    ({ run }) => {
      run.conclusion = "failure";
    },
    ({ run }) => {
      run.path = "other";
    },
    ({ run }) => {
      run.head_sha = "../main";
    },
    ({ pr }) => {
      pr.head.sha = "f".repeat(40);
    },
    ({ pr }) => {
      pr.base.ref = "other";
    },
    ({ pr }) => {
      pr.head.repo = { id: 1 };
    },
    ({ pr }) => {
      pr.user = { id: 1 };
    },
    ({ pr }) => {
      pr.state = "closed";
    },
    ({ file }) => {
      file.type = "symlink";
    },
    ({ file }) => {
      file.content += "!";
    },
    ({ file }) => {
      file.content = "a".repeat(900);
    },
    ({ file }) => {
      file.size++;
    },
  ])
    await assert.rejects(candidate(edit));
});

async function preview(
  edit = () => {},
  proposal = "24h",
  current = "preserve",
) {
  const f = await bound();
  f.policy.session_duration = "720h";
  f.env.ACCESS_MODE = "compare";
  f.apps[0] = structuredClone(f.app);
  edit(f);
  f.env.ACCESS_EXPECTED_JSON = JSON.stringify(f.expected);
  const responses = [f.apps, f.app, f.policy];
  const methods = [];
  const result = await plan(
    f.env,
    base.replace("preserve", current),
    proposal,
    async (_, options) => {
      methods.push(options.method);
      const result = responses.shift();
      return {
        status: 200,
        json: () => ({
          success: true,
          errors: [],
          result,
          result_info: f.info,
        }),
      };
    },
  );
  assert.ok(methods.every((m) => m === "GET"));
  assert.ok(
    !result.includes(f.env.ACCESS_OWNER_EMAIL) &&
      !result.includes(f.expected.policy_id),
  );
  if (result.startsWith("PLAN:")) assert.equal(methods.length, 3);
  return result;
}

test("no implicit adoption; plan shortens policy only, never application or grant", async () => {
  assert.equal(await preview(undefined, "preserve"), "PLAN: NO_CHANGE");
  assert.equal(await preview(), "PLAN: SHORTEN_ONLY");
  assert.equal(
    await preview((f) => {
      f.policy.session_duration = "86400s";
    }),
    "PLAN: PIN_ONLY",
  );
  assert.equal(
    await preview((f) => {
      f.policy.session_duration = "12h";
    }),
    "STOP: WIDENING",
  );
  assert.equal(await preview(undefined, "12h", "24h"), "STOP: BASE_DRIFT");
  assert.equal(
    await preview(
      (f) => {
        f.policy.session_duration = "24h";
      },
      "preserve",
      "24h",
    ),
    "STOP: REMOVE_CONTROL",
  );
});

test("incomplete metadata, app drift and cross-target attempts never produce a plan", async () => {
  for (const edit of [
    (f) => {
      delete f.policy.session_duration;
    },
    (f) => {
      f.policy.session_duration = "0m";
    },
    (f) => {
      f.policy.session_duration = "999h";
    },
    (f) => {
      f.policy.mfa_config = {};
    },
    (f) => {
      f.policy.unreviewed = true;
    },
    (f) => {
      f.policy.connection_rules = {};
    },
    (f) => {
      f.policy.app_count = 2;
    },
    (f) => {
      f.policy.include.push({ everyone: {} });
    },
    (f) => {
      f.policy.require = [];
    },
    (f) => {
      f.policy.approval_groups = [{}];
    },
    (f) => {
      f.app.policies[0].session_duration = "24h";
    },
    (f) => {
      f.app.session_duration = "8h";
    },
    (f) => {
      f.env.ACCESS_MODE = "scope";
    },
    (f) => {
      f.env.GITHUB_SHA = "f".repeat(40);
    },
    (f) => {
      f.env.ACCESS_REVIEWED = "false";
    },
    (f) => {
      f.expected.application_id = id(8);
    },
    (f) => {
      f.expected.hostname = "basketball-news.other.workers.dev";
    },
    (f) => {
      f.expected.policy_id = id(7);
    },
    (f) => {
      f.expected.worker_id = "a".repeat(32);
    },
    (f) => {
      f.info.total_pages = 2;
    },
  ])
    assert.match(await preview(edit), /^STOP:/);
  assert.match(await preview(undefined, "invented"), /^STOP:/);
});

test("additional account field diagnostics retain no values and do not allow a plan", async () => {
  const own = "a".repeat(32);
  const other = "e".repeat(32);
  for (const [key, prefix, values] of [
    [
      "account_id",
      "OWNER_ACCOUNT",
      [
        [own, "MATCH"],
        [other, "DIFFERENT"],
        [{ private: true }, "UNRECOGNIZED_SHAPE"],
      ],
    ],
    [
      "policy_resolution_account_id",
      "POLICY_RESOLUTION_ACCOUNT",
      [
        [own, "MATCH"],
        [other, "DIFFERENT"],
        ["secret", "UNRECOGNIZED_SHAPE"],
        [null, "EMPTY"],
        ["", "EMPTY"],
      ],
    ],
  ]) {
    for (const [value, kind] of values)
      assert.equal(
        await preview(({ policy }) => {
          policy[key] = value;
        }),
        `STOP: UNKNOWN_FIELDS ${prefix}_${kind}`,
      );
  }
});

test("unknown keys and their values are not echoed; only the count is shown", async () => {
  assert.equal(
    await preview(({ policy, env }) => {
      policy.account_id = env.ACCESS_ACCOUNT_ID;
      policy["untrusted\\nkey"] = "::warning::private";
      policy["second-private-field"] = { nested: "private" };
    }),
    "STOP: UNKNOWN_FIELDS OWNER_ACCOUNT_MATCH OTHER_TOP_LEVEL_FIELDS_2",
  );
  assert.equal(
    await preview(({ policy }) => {
      policy["untrusted\\nkey"] = "::warning::private";
    }, "preserve"),
    "STOP: UNKNOWN_FIELDS OTHER_TOP_LEVEL_FIELDS_1",
  );
});

const receiptKeys = () => generateKeyPairSync("rsa", { modulusLength: 3072 });
function receiptFixture() {
  const keys = receiptKeys();
  const sha = "c".repeat(40);
  const env = {
    ...runContext,
    GITHUB_REPOSITORY: "ttokutake/basketball-news",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_ACTOR: "ttokutake",
    GITHUB_ACTOR_ID: "8026028",
    GITHUB_TRIGGERING_ACTOR: "ttokutake",
    GITHUB_EVENT_NAME: "workflow_dispatch",
  };
  const event = {
    repository: { id: 1488747351, default_branch: "main" },
    inputs: {
      recipient: keys.publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64url"),
      revision: sha,
    },
  };
  return { keys, sha, env, event };
}

test("secure schema receipt contains only bounded names and shapes, never values", async () => {
  const { keys, sha, env, event } = receiptFixture();
  const f = await bound();
  Object.assign(f.env, env, {
    ACCESS_MODE: "compare",
    ACCESS_EXPECTED_JSON: JSON.stringify(f.expected),
  });
  Object.assign(f.policy, {
    test_flag: "PRIVATE_PAYLOAD",
    connection_rules: { nested: "PRIVATE_RDP" },
    purpose_justification_prompt: "PRIVATE_PROMPT",
    approval_groups: [{ email_addresses: ["PRIVATE_EMAIL"] }],
    session_duration: "720h",
    "invalid key with private content": "PRIVATE_CONTENT",
  });
  const responses = [f.apps, f.app, f.policy];
  const seal = await diagnose(f.env, event, base, async (_, options) => {
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    return {
      status: 200,
      json: () => ({
        success: true,
        errors: [],
        result: responses.shift(),
        result_info: f.info,
      }),
    };
  });
  const report = openReceipt(keys.privateKey, sha, f.env.GITHUB_RUN_ID, seal);
  assert.deepEqual(report, {
    unknown: [
      ["test_flag", "string"],
      ["REDACTED", "string"],
    ],
    controls: [
      ["connection_rules", "object"],
      ["approval_groups", "array"],
      ["purpose_justification_prompt", "string"],
    ],
  });
  assert.ok(!JSON.stringify(report).includes("PRIVATE"));
  assert.equal(seal.length, 2460);
  assert.ok(!seal.includes("test_flag"));
  assert.throws(() =>
    openReceipt(keys.privateKey, "d".repeat(40), f.env.GITHUB_RUN_ID, seal),
  );
  assert.throws(() => openReceipt(keys.privateKey, sha, "999", seal));
  assert.throws(() =>
    openReceipt(receiptKeys().privateKey, sha, f.env.GITHUB_RUN_ID, seal),
  );
  seal[400] ^= 1;
  assert.throws(() =>
    openReceipt(keys.privateKey, sha, f.env.GITHUB_RUN_ID, seal),
  );
});

test("unauthorised, fork, PR, rerun, malformed key and stale receipts do not start Cloudflare requests", async () => {
  const good = receiptFixture();
  const edits = [
    ({ env }) => {
      env.GITHUB_ACTOR_ID = "0";
    },
    ({ env }) => {
      env.GITHUB_REPOSITORY = "other/fork";
    },
    ({ env }) => {
      env.GITHUB_REF_PROTECTED = "false";
    },
    ({ env }) => {
      env.GITHUB_RUN_ATTEMPT = "2";
    },
    ({ env }) => {
      env.GITHUB_TRIGGERING_ACTOR = "other";
    },
    ({ env }) => {
      env.GITHUB_EVENT_NAME = "workflow_run";
    },
    ({ env }) => {
      env.GITHUB_EVENT_NAME = "pull_request";
    },
    ({ env }) => {
      env.GITHUB_REF = "refs/heads/branch";
    },
    ({ event }) => {
      event.repository.id = 1;
    },
    ({ event }) => {
      event.inputs.revision = "e".repeat(40);
    },
    ({ event }) => {
      event.inputs.recipient = "bad";
    },
    ({ event }) => {
      event.inputs.recipient += "x";
    },
    ({ event }) => {
      event.inputs.recipient = "a".repeat(801);
    },
    ({ event }) => {
      event.inputs.recipient = "";
    },
    ({ event }) => {
      event.inputs.revision = "";
    },
  ];
  for (const edit of edits) {
    const fixture = {
      env: structuredClone(good.env),
      event: structuredClone(good.event),
    };
    edit(fixture);
    let calls = 0;
    await assert.rejects(
      diagnose(fixture.env, fixture.event, base, () => {
        calls++;
        throw new Error();
      }),
    );
    assert.equal(calls, 0);
  }
});

test("receipt rejects unbounded metadata and classifies only top-level shapes", () => {
  const knownFields = new Set();
  const policy = Object.fromEntries(
    Array.from({ length: 13 }, (_, i) => [`field_${i}`, null]),
  );
  assert.throws(() => schemaReceipt(policy, knownFields, []));
  const next = {
    masked_token: 87,
    type_value: null,
    connection_rules: {},
    approval_groups: [],
    purpose_justification_prompt: "",
  };
  assert.deepEqual(
    schemaReceipt(next, new Set(Object.keys(next).slice(2)), ["masked_token"]),
    {
      unknown: [
        ["REDACTED", "number"],
        ["type_value", "null"],
      ],
      controls: [
        ["connection_rules", "empty-object"],
        ["approval_groups", "empty-array"],
        ["purpose_justification_prompt", "empty-string"],
      ],
    },
  );
});

test("failed or unmatched scope never yields even an encrypted report", async () => {
  const { env, event } = receiptFixture();
  const f = await bound();
  Object.assign(f.env, env, {
    ACCESS_MODE: "compare",
    ACCESS_EXPECTED_JSON: JSON.stringify(f.expected),
  });
  await assert.rejects(diagnose(f.env, event, base, () => ({ status: 503 })));
  f.expected.application_id = id(8);
  f.env.ACCESS_EXPECTED_JSON = JSON.stringify(f.expected);
  const responses = [f.apps, f.app, f.policy];
  await assert.rejects(
    diagnose(f.env, event, base, async () => ({
      status: 200,
      json: () => ({
        success: true,
        errors: [],
        result: responses.shift(),
        result_info: f.info,
      }),
    })),
  );
});
