import assert from "node:assert/strict";
import test from "node:test";
import { declaredPrevious } from "./application-history.mjs";
import {
  applicationPayload,
  workerDurationPayload,
  workerPreserveDraft,
} from "./application-payload.mjs";
import {
  appProbe,
  declaredReference,
  draftReference,
  recoverAppDuration,
  verifyTrialSource,
} from "./application-preserve.mjs";
import { audit, auditDeclared as auditWithDeclarations } from "./audit.mjs";
import { auditForPolicy, checkRecoverySource, plan, select } from "./plan.mjs";
import { intent } from "./policy-intent.mjs";
import {
  backup,
  fingerprint,
  policyDurationReadiness,
  preserve,
  preserveIntent,
  recoverShortening,
  restoreBody,
  shorten,
  shorteningFingerprint,
  stageBackup,
  stageShortening,
} from "./preserve.mjs";
import {
  applyAccess,
  googleSelector,
  migrationDeclaration,
  planAccess,
  stageAccess,
  threeWay,
} from "./reconcile.mjs";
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
  async function run(transform = (x) => x, entry = audit) {
    if (env.ACCESS_MODE !== "scope")
      env.ACCESS_EXPECTED_JSON = JSON.stringify(expected);
    return entry(env, async (url, opts) => {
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
test("daily checks use the declared policy duration, not the app baseline", async () => {
  const declaration = base.replace("preserve", "12h");
  const entry = (env, request) =>
    auditDeclared(env, request, async (url) =>
      url.pathname.endsWith("/policy.json")
        ? declaration
        : readFixtureDeclaration(url),
    );
  for (const [policyDuration, expectedResult] of [
    ["720m", "MATCH: checked fields only"],
    ["24h", "STOP: policy session duration drift"],
    [undefined, "STOP: policy session duration drift"],
    ["inherit", "STOP: policy session duration drift"],
  ]) {
    const f = fixture();
    f.policy.session_duration = policyDuration;
    assert.equal(f.app.session_duration, "24h");
    assert.equal(await f.run(undefined, entry), expectedResult);
    assert.equal(f.calls.length, 3);
    assert.ok(f.calls.every((call) => call[1] === "GET"));
  }
});

const appDeclaration = (duration) =>
  `${JSON.stringify({ session_duration: duration }, null, 2)}\n`;
const base = `${JSON.stringify(
  {
    policy: "reviewed-single-worker",
    decision: "allow",
    include: "owner-only",
    require: "reviewed-google-idp",
    exclude: [],
    session_duration: "preserve",
  },
  null,
  2,
)}\n`;
function readFixtureDeclaration(url) {
  if (url.pathname.endsWith("/policy.json")) return base;
  assert.ok(url.pathname.endsWith("/application.json"));
  return appDeclaration("preserve");
}
function auditDeclared(
  env,
  request,
  read = readFixtureDeclaration,
  shape,
  draft,
  change,
  prior,
) {
  return auditWithDeclarations(env, request, read, shape, draft, change, prior);
}

function declaredApp(raw) {
  return (env, request) =>
    auditDeclared(env, request, async (url) =>
      url.pathname.endsWith("/application.json")
        ? raw
        : readFixtureDeclaration(url),
    );
}

test("application declaration replaces only the compared app duration", async () => {
  const f = fixture();
  f.app.session_duration = "720m";
  assert.equal(
    await f.run(undefined, declaredApp(appDeclaration("12h"))),
    "MATCH: checked fields only",
  );
  assert.equal(f.policy.session_duration, undefined);
  const drift = fixture();
  assert.equal(
    await drift.run(undefined, declaredApp(appDeclaration("12h"))),
    "STOP: drift or incomplete fields",
  );
});

test("app plan distinguishes shortening, already in sync and widening without writes", async () => {
  for (const [live, desired, result] of [
    ["24h", "12h", "PLAN: APP_SHORTEN_ONLY"],
    ["720m", "12h", "PLAN: APP_IN_SYNC"],
    ["12h", "24h", "STOP: APP_SESSION_WIDENING"],
    ["inherit", "12h", "STOP: APP_SESSION_UNPROVEN"],
    ["24h", "preserve", "PLAN: APP_PAYLOAD_READY"],
  ]) {
    const f = fixture();
    f.env.ACCESS_MODE = "app-plan";
    f.app.session_duration = live;
    assert.equal(
      await f.run(undefined, declaredApp(appDeclaration(desired))),
      result,
    );
    assert.equal(f.calls.length, 3);
    assert.ok(f.calls.every((call) => call[1] === "GET"));
  }
});

test("app plan stops on conflicting observations or a different Google IdP", async () => {
  for (const divergent of [
    { session_duration: "12h" },
    { allowed_idps: [id(4)] },
  ]) {
    const f = fixture();
    f.env.ACCESS_MODE = "app-plan";
    f.apps[0] = { ...f.app, ...divergent };
    assert.equal(
      await f.run(undefined, declaredApp(appDeclaration("12h"))),
      "STOP: drift or incomplete fields",
    );
  }
});

test("unknown or duplicate application declaration fields fail before API requests", async () => {
  for (const raw of [
    appDeclaration("48h"),
    '{"session_duration":"24h","session_duration":"12h"}',
    '{"session_duration":"12h","hostname":"elsewhere.example.org"}',
  ]) {
    const f = fixture();
    assert.equal(
      await f.run(undefined, declaredApp(raw)),
      "STOP: invalid application declaration",
    );
    assert.deepEqual(f.calls, []);
  }
});

test("preserve keeps current comparison and malformed intent stops before GET", async () => {
  const f = fixture();
  assert.equal(
    await f.run(undefined, auditDeclared),
    "MATCH: checked fields only",
  );
  const other = fixture();
  assert.equal(
    await other.run(undefined, (env, request) =>
      auditDeclared(env, request, async () => "{}"),
    ),
    "STOP: invalid policy declaration",
  );
  assert.equal(other.calls.length, 0);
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
  appDuration = "preserve",
  restoredTrial,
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
    appDuration,
    restoredTrial?.(f),
  );
  assert.ok(methods.every((m) => m === "GET"));
  assert.ok(
    !result.includes(f.env.ACCESS_OWNER_EMAIL) &&
      !result.includes(f.expected.policy_id),
  );
  if (result.startsWith("PLAN:")) assert.equal(methods.length, 3);
  return result;
}

test("daily audit, reusable policy plan and snapshot use the same explicit app duration", async () => {
  const aligned = (f) => {
    f.app.session_duration = "720m";
    f.apps[0] = { ...f.app, session_duration: "12h" };
  };
  const unexpected = (f) => {
    aligned(f);
    f.apps[0].session_duration = "24h";
  };
  for (const [appState, passes] of [
    [aligned, true],
    [unexpected, false],
    [() => {}, false],
  ]) {
    const make = () => {
      const f = fixture();
      f.apps[0] = structuredClone(f.app);
      appState(f);
      assert.equal(f.expected.session_duration, "24h");
      return f;
    };
    const drift = "STOP: drift or incomplete fields";
    assert.equal(
      await make().run(undefined, declaredApp(appDeclaration("12h"))),
      passes ? "MATCH: checked fields only" : drift,
    );
    assert.equal(
      await preview(appState, "24h", "preserve", "12h"),
      passes ? "PLAN: SHORTEN_ONLY" : drift,
    );
    let read = false;
    assert.equal(
      await make().run(undefined, (env, request) =>
        auditForPolicy(
          env,
          request,
          () => {
            read = true;
            return "MATCH: snapshot";
          },
          "12h",
        ),
      ),
      passes ? "MATCH: snapshot" : drift,
    );
    assert.equal(read, passes);
  }
});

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

test("clear a temporary pin only when the freshly read restored policy matches the trusted proof", async () => {
  const revision = "a".repeat(40);
  function proof(f) {
    return {
      pin: "24h",
      revision,
      stable: fingerprint(
        {
          account: f.env.ACCESS_ACCOUNT_ID,
          policy: f.expected.policy_id,
          sha: revision,
        },
        { ...f.policy, session_duration: "720h" },
      ).stable,
    };
  }
  const run = (edit, evidence = proof) =>
    preview(edit, "preserve", "24h", "preserve", evidence);
  assert.equal(await run(), "PLAN: CLEAR_RESTORED_TRIAL");
  assert.equal(
    await run((f) => {
      f.policy.session_duration = "24h";
    }),
    "STOP: RESTORED_TRIAL_MISMATCH",
  );
  assert.equal(
    await run((f) => {
      f.policy.session_duration = "48h";
    }),
    "STOP: RESTORED_TRIAL_MISMATCH",
  );
  assert.equal(
    await run(undefined, (f) => ({ ...proof(f), revision: "b".repeat(40) })),
    "STOP: RESTORED_TRIAL_MISMATCH",
  );
  assert.equal(
    await run(undefined, (f) => ({ ...proof(f), stable: "unexpected" })),
    "STOP: PLAN_INPUT",
  );
  assert.equal(
    await run(undefined, (f) => ({ ...proof(f), pin: "12h" })),
    "STOP: RESTORED_TRIAL_MISMATCH",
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
      f.policy.connection_rules = { rdp: { unknown: "fixture" } };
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

test("a matching UID is only metadata on the already verified target", async () => {
  assert.equal(
    await preview(({ policy }) => {
      policy.uid = policy.id;
    }),
    "PLAN: SHORTEN_ONLY",
  );
  assert.equal(
    await preview(({ policy, app, apps }) => {
      policy.uid = policy.id;
      app.policies[0].uid = policy.id;
      apps[0].policies[0].uid = policy.id;
      policy.connection_rules = { rdp: {} };
    }),
    "PLAN: SHORTEN_ONLY",
  );
  assert.equal(
    await preview(({ policy }) => {
      policy.uid = policy.id;
      policy.future_setting = "unprinted";
    }),
    "STOP: UNKNOWN_FIELDS OTHER_TOP_LEVEL_FIELDS_1",
  );
});

test("malformed UID, wrong binding and unverified canonical IDs never allow a plan", async () => {
  for (const uid of [null, 123, {}, [], "", id(9), "untrusted\nuid"]) {
    assert.equal(
      await preview(({ policy }) => {
        policy.uid = uid;
      }),
      "STOP: POLICY_UID_MISMATCH",
    );
  }
  assert.equal(
    await preview(({ policy, app }) => {
      policy.uid = policy.id;
      app.policies[0].uid = id(9);
    }),
    "STOP: POLICY_UID_MISMATCH",
  );
  assert.equal(
    await preview(({ policy, apps }) => {
      policy.uid = policy.id;
      apps[0].policies[0].uid = id(9);
    }),
    "STOP: POLICY_UID_MISMATCH",
  );
  assert.equal(
    await preview(({ policy }) => {
      policy.id = id(9);
      policy.uid = policy.id;
    }),
    "STOP: drift or incomplete fields",
  );
});

test("documented connection rules can be preserved in a duration-only plan", async () => {
  for (const value of [
    {},
    { rdp: {} },
    { rdp: { allowed_clipboard_local_to_remote_formats: [] } },
    {
      rdp: {
        allowed_clipboard_local_to_remote_formats: ["file", "text"],
        allowed_clipboard_remote_to_local_formats: ["text"],
      },
    },
  ])
    assert.equal(
      await preview(({ policy }) => {
        policy.connection_rules = value;
      }),
      "PLAN: SHORTEN_ONLY",
    );
});

test("unfamiliar connection rules and conflicting bindings stop without key or value disclosure", async () => {
  for (const value of [
    null,
    [],
    true,
    "private",
    { undocumented_control: "not surfaced" },
    { rdp: null },
    { rdp: [] },
    { rdp: { undocumented_nested: "not surfaced" } },
    { rdp: { allowed_clipboard_local_to_remote_formats: true } },
    {
      rdp: {
        allowed_clipboard_local_to_remote_formats: ["unsupported", "text"],
      },
    },
    { rdp: { allowed_clipboard_remote_to_local_formats: ["file", "file"] } },
  ])
    assert.equal(
      await preview(({ policy }) => {
        policy.connection_rules = value;
      }, "preserve"),
      "STOP: OTHER_CONTROLS CONNECTION_RULES_SCHEMA_UNSUPPORTED",
    );
  assert.equal(
    await preview(({ policy, app }) => {
      policy.connection_rules = { rdp: {} };
      app.policies[0].connection_rules = {
        rdp: { allowed_clipboard_local_to_remote_formats: [] },
      };
    }, "preserve"),
    "STOP: BINDING_MISMATCH",
  );
});

const hypotheticalScope = {
  account: "a".repeat(32),
  policy: id(2),
  sha: "c".repeat(40),
  run: "123",
};
const mockToken = "fake-token-for-mock-tests-only";
function preservedPolicy() {
  const { policy } = fixture();
  return {
    ...policy,
    uid: policy.id,
    session_duration: "720h",
    updated_at: "2026-12-15T12:00:00Z",
    created_at: "2026-12-14T12:00:00Z",
    connection_rules: {
      rdp: {
        allowed_clipboard_local_to_remote_formats: ["file", "text"],
        allowed_clipboard_remote_to_local_formats: [],
      },
    },
  };
}
test("policy duration rehearsal shows only viable fixed choices with no network", () => {
  const policy = preservedPolicy();
  const original = structuredClone(policy);
  for (const [current, result] of [
    ["720h", "SHORTEN_24H_OR_12H"],
    ["24h", "SHORTEN_12H"],
    ["18h", "SHORTEN_12H"],
    ["12h", "NO_SHORTER_OPTION"],
    ["4h", "NO_SHORTER_OPTION"],
    ["inherit", "UNPROVEN"],
  ]) {
    assert.equal(
      policyDurationReadiness(
        hypotheticalScope,
        { ...policy, session_duration: current },
        mockToken,
      ),
      result,
    );
  }
  assert.deepEqual(policy, original);
  assert.equal(
    policyDurationReadiness(
      { ...hypotheticalScope, policy: id(8) },
      policy,
      mockToken,
    ),
    "UNPROVEN",
  );
  assert.equal(
    policyDurationReadiness(
      hypotheticalScope,
      { ...policy, connection_rules: { rdp: { unknown: true } } },
      mockToken,
    ),
    "UNPROVEN",
  );
});

function cloudMock(responses, trace) {
  return async (url, opts) => {
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${hypotheticalScope.account}/access/policies/${hypotheticalScope.policy}`,
    );
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers.Authorization, `Bearer ${mockToken}`);
    trace.push(opts);
    const value = responses.shift();
    if (value instanceof Error) throw value;
    return {
      status: value ? 200 : 503,
      json: async () => ({ success: true, errors: [], result: value }),
    };
  };
}

test("one approved identical-value PUT preserves filters, session and clipboard direction", async () => {
  const policy = preservedPolicy();
  const { body, full } = fingerprint(hypotheticalScope, policy);
  assert.deepEqual(body.include, policy.include);
  assert.deepEqual(body.require, policy.require);
  assert.deepEqual(body.exclude, []);
  assert.equal(body.session_duration, policy.session_duration);
  assert.deepEqual(body.connection_rules, policy.connection_rules);
  for (const field of [
    "uid",
    "id",
    "reusable",
    "app_count",
    "created_at",
    "updated_at",
    "approval_groups",
  ])
    assert.ok(!Object.hasOwn(body, field));
  const after = { ...policy, updated_at: "2026-12-15T12:01:00Z" };
  const calls = [];
  const fn = cloudMock([policy, policy, after, after], calls);
  const capsule = await stageBackup(hypotheticalScope, mockToken, full, fn);
  assert.equal(capsule.length, 8220);
  assert.ok(!capsule.includes(fixture().env.ACCESS_OWNER_EMAIL));
  assert.deepEqual(restoreBody(hypotheticalScope, mockToken, capsule), body);
  const ok = await preserve(
    hypotheticalScope,
    mockToken,
    full,
    capsule,
    async () => {
      assert.equal(calls.length, 2);
    },
    fn,
  );
  assert.equal(ok, "MATCH: ONE_PUT_PRESERVED");
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "GET", "PUT", "GET"],
  );
  assert.deepEqual(JSON.parse(calls[2].body), body);
});

test("stale identities, fingerprints, tampered backup and main changes stop before PUT", async () => {
  const policy = preservedPolicy();
  const { full, body } = fingerprint(hypotheticalScope, policy);
  for (const patch of [
    { id: id(4) },
    { uid: id(4) },
    { app_count: 2 },
    { connection_rules: { rdp: { unknown: "safe-looking" } } },
    { future_setting: "value" },
    { session_duration: "0h" },
    { approval_required: true },
    { updated_at: "unrecognised" },
  ])
    assert.throws(() =>
      fingerprint(hypotheticalScope, { ...policy, ...patch }),
    );
  const capsule = backup(hypotheticalScope, mockToken, body);
  const damaged = Buffer.from(capsule);
  damaged[14] ^= 1;
  assert.throws(() =>
    restoreBody({ ...hypotheticalScope, run: "456" }, mockToken, capsule),
  );
  assert.throws(() => restoreBody(hypotheticalScope, mockToken, damaged));
  for (const [live, snapshot, confirm] of [
    [
      { ...policy, updated_at: "2026-12-15T12:01:00Z" },
      capsule,
      async () => {},
    ],
    [policy, damaged, async () => {}],
    [
      policy,
      capsule,
      async () => {
        throw new Error();
      },
    ],
  ]) {
    const calls = [];
    assert.equal(
      await preserve(
        hypotheticalScope,
        mockToken,
        full,
        snapshot,
        confirm,
        cloudMock([live], calls),
      ),
      "STOP: NO_WRITE_PREFLIGHT",
    );
    assert.deepEqual(
      calls.map((c) => c.method),
      ["GET"],
    );
  }
});

test("PUT response errors or drift trigger only read-back, never a second write", async () => {
  const policy = preservedPolicy();
  const { body, full } = fingerprint(hypotheticalScope, policy);
  const capsule = backup(hypotheticalScope, mockToken, body);
  for (const [response, readback, result] of [
    [new Error(), policy, "STOP: WRITE_STATUS_UNCERTAIN_VALUES_MATCH"],
    [
      policy,
      { ...policy, connection_rules: { rdp: {} } },
      "STOP: POST_WRITE_DRIFT",
    ],
    [policy, null, "STOP: WRITE_RESULT_UNCONFIRMED"],
  ]) {
    const calls = [];
    assert.equal(
      await preserve(
        hypotheticalScope,
        mockToken,
        full,
        capsule,
        async () => {},
        cloudMock([policy, response, readback], calls),
      ),
      result,
    );
    assert.deepEqual(
      calls.map((c) => c.method),
      ["GET", "PUT", "GET"],
    );
  }
});

test("same reviewed snapshot digest crosses the two first-attempt dispatches, not targets or SHA", () => {
  const policy = preservedPolicy();
  const full = fingerprint(hypotheticalScope, policy).full;
  assert.equal(
    fingerprint({ ...hypotheticalScope, run: "999" }, policy).full,
    full,
  );
  assert.notEqual(
    fingerprint({ ...hypotheticalScope, sha: "d".repeat(40) }, policy).full,
    full,
  );
  const env = {
    ...runContext,
    GITHUB_ACTOR: "ttokutake",
    GITHUB_ACTOR_ID: "8026028",
    GITHUB_TRIGGERING_ACTOR: "ttokutake",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "ttokutake/basketball-news",
  };
  const event = {
    repository: { id: 1488747351, default_branch: "main" },
    inputs: {
      operation: "inspect-production",
      revision: hypotheticalScope.sha,
      account: hypotheticalScope.account,
      policy: hypotheticalScope.policy,
    },
  };
  assert.deepEqual(preserveIntent(env, event).scope, hypotheticalScope);
  for (const name of ["push", "pull_request", "workflow_run", "schedule"])
    assert.throws(() =>
      preserveIntent({ ...env, GITHUB_EVENT_NAME: name }, event),
    );
  assert.throws(() =>
    preserveIntent({ ...env, GITHUB_RUN_ATTEMPT: "2" }, event),
  );
  assert.throws(() =>
    preserveIntent({ ...env, GITHUB_REF_PROTECTED: "false" }, event),
  );
  assert.throws(() =>
    preserveIntent(env, {
      ...event,
      inputs: { ...event.inputs, operation: "preserve-production" },
    }),
  );
  assert.equal(
    preserveIntent(env, {
      ...event,
      inputs: {
        ...event.inputs,
        operation: "preserve-production",
        approved_plan: full,
      },
    }).approved,
    full,
  );
});

test("only explicit reductions are eligible and only session_duration changes", () => {
  const live = preservedPolicy();
  const scope = hypotheticalScope;
  const plan = shorteningFingerprint(scope, live, "24h");
  assert.deepEqual(plan.body, { ...plan.original, session_duration: "24h" });
  assert.notEqual(plan.before, plan.after);
  assert.notEqual(plan.full, shorteningFingerprint(scope, live, "12h").full);
  assert.throws(() => shorteningFingerprint(scope, live, "preserve"));
  for (const value of ["24h", "12h", "0h", "24h24h", null, "garbage"])
    assert.throws(() =>
      shorteningFingerprint(scope, { ...live, session_duration: value }, "24h"),
    );
  assert.throws(() =>
    shorteningFingerprint(
      scope,
      { ...live, connection_rules: { rdp: { extra: true } } },
      "24h",
    ),
  );
});

test("shortening sends exactly one PUT and recovery restores only the exact approved post-state", async () => {
  const live = preservedPolicy();
  const scope = hypotheticalScope;
  const plan = shorteningFingerprint(scope, live, "24h");
  const after = {
    ...live,
    session_duration: "24h",
    updated_at: "2026-12-15T12:02:00Z",
  };
  const restored = { ...live, updated_at: "2026-12-15T12:03:00Z" };
  const calls = [];
  const mock = cloudMock(
    [live, live, after, after, after, restored, restored],
    calls,
  );
  const capsule = await stageShortening(
    scope,
    mockToken,
    plan.full,
    "24h",
    mock,
  );
  assert.equal(
    await shorten(
      scope,
      mockToken,
      plan.full,
      capsule,
      async () => {},
      "24h",
      mock,
    ),
    "MATCH: ONE_PUT_SHORTENED",
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "GET", "PUT", "GET"],
  );
  assert.deepEqual(JSON.parse(calls[2].body), plan.body);
  const post = fingerprint(scope, after).full;
  assert.equal(
    await recoverShortening(
      scope,
      mockToken,
      post,
      capsule,
      async () => {},
      mock,
    ),
    "MATCH: ONE_PUT_RESTORED",
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "GET", "PUT", "GET", "GET", "PUT", "GET"],
  );
  assert.deepEqual(JSON.parse(calls[5].body), plan.original);
});

test("recovery refuses changed or unapproved state, expired backups, different token and rejected owner confirmation", async () => {
  const live = preservedPolicy();
  const scope = hypotheticalScope;
  const plan = shorteningFingerprint(scope, live, "24h");
  const after = {
    ...live,
    session_duration: "24h",
    updated_at: "2026-12-15T12:02:00Z",
  };
  const capsule = await stageShortening(
    scope,
    mockToken,
    plan.full,
    "24h",
    cloudMock([live], []),
  );
  const post = fingerprint(scope, after).full;
  for (const [state, auth, claim, confirm, at] of [
    [live, mockToken, post, async () => {}, Date.now()],
    [
      { ...after, connection_rules: { rdp: {} } },
      mockToken,
      post,
      async () => {},
      Date.now(),
    ],
    [
      { ...after, updated_at: live.updated_at },
      mockToken,
      post,
      async () => {},
      Date.now(),
    ],
    [after, mockToken, "f".repeat(64), async () => {}, Date.now()],
    [
      after,
      mockToken,
      post,
      async () => {
        throw Error();
      },
      Date.now(),
    ],
    [after, mockToken, post, async () => {}, Date.now() + 3600000],
    [after, "other-long-token-should-error", post, async () => {}, Date.now()],
  ]) {
    const calls = [];
    assert.equal(
      await recoverShortening(
        scope,
        auth,
        claim,
        capsule,
        confirm,
        cloudMock([state], calls),
        at,
      ),
      "STOP: NO_WRITE_PREFLIGHT",
    );
    assert.ok(calls.every((c) => c.method === "GET"));
  }
});

test("failed PUT after shortening or recovery gets read-back only", async () => {
  const live = preservedPolicy();
  const scope = hypotheticalScope;
  const plan = shorteningFingerprint(scope, live, "24h");
  const after = {
    ...live,
    session_duration: "24h",
    updated_at: "2026-12-15T12:02:00Z",
  };
  const capsule = await stageShortening(
    scope,
    mockToken,
    plan.full,
    "24h",
    cloudMock([live], []),
  );
  const a = [];
  assert.equal(
    await shorten(
      scope,
      mockToken,
      plan.full,
      capsule,
      async () => {},
      "24h",
      cloudMock([live, new Error(), after], a),
    ),
    "STOP: WRITE_STATUS_UNCERTAIN_VALUES_MATCH",
  );
  assert.deepEqual(
    a.map((v) => v.method),
    ["GET", "PUT", "GET"],
  );
  const b = [];
  assert.equal(
    await recoverShortening(
      scope,
      mockToken,
      fingerprint(scope, after).full,
      capsule,
      async () => {},
      cloudMock([after, new Error(), after], b),
    ),
    "STOP: POST_WRITE_DRIFT",
  );
  assert.deepEqual(
    b.map((v) => v.method),
    ["GET", "PUT", "GET"],
  );
});

test("recovery provenance rejects a foreign run, fork, SHA, workflow and artifact", async () => {
  const op = {
    mode: "restore-approved-shortening",
    scope: hypotheticalScope,
    source: { run: "321" },
  };
  const owner = { id: 8026028 };
  const repo = { id: 1488747351 };
  const prior = {
    id: 321,
    status: "completed",
    conclusion: "success",
    event: "workflow_dispatch",
    run_attempt: 1,
    path: ".github/workflows/access-plan.yml",
    head_branch: "main",
    head_sha: hypotheticalScope.sha,
    actor: owner,
    triggering_actor: owner,
    repository: repo,
    head_repository: repo,
  };
  const artifact = {
    name: "access-rollback-sealed",
    expired: false,
    size_in_bytes: 8400,
  };
  const check = async ({ source = op, run = prior, a = artifact } = {}) => {
    const calls = [];
    await checkRecoverySource({ GH_TOKEN: "fake" }, source, (url, opts) => {
      assert.equal(opts.method, "GET");
      assert.equal(opts.redirect, "error");
      calls.push(url);
      return {
        status: 200,
        json: () =>
          url.endsWith("/artifacts") ? { total_count: 1, artifacts: [a] } : run,
      };
    });
    assert.deepEqual(calls, [
      "https://api.github.com/repos/ttokutake/basketball-news/actions/runs/321",
      "https://api.github.com/repos/ttokutake/basketball-news/actions/runs/321/artifacts",
    ]);
  };
  await check();
  for (const fake of [
    { source: { ...op, source: { run: hypotheticalScope.run } } },
    { source: { ...op, source: { run: "../branch" } } },
    { run: { ...prior, path: ".github/workflows/ci.yml" } },
    { run: { ...prior, head_repository: { id: 3 } } },
    { run: { ...prior, head_sha: "f".repeat(40) } },
    { run: { ...prior, triggering_actor: { id: 3 } } },
    { run: { ...prior, run_attempt: 2 } },
    { a: { ...artifact, name: "different" } },
    { a: { ...artifact, expired: true } },
    { a: { ...artifact, size_in_bytes: 999999 } },
  ])
    await assert.rejects(check(fake));
});

test("app plan preserves the Worker binding and refuses unreviewed fields", async () => {
  for (const [change, expected] of [
    [
      (app) => {
        app.destinations[0].uri = app.domain;
      },
      "PLAN: APP_SHORTEN_ONLY",
    ],
    [
      (app) => {
        app.allow_iframe = false;
      },
      "PLAN: APP_SHORTEN_ONLY",
    ],
    [
      (app) => {
        app.unknown_new_setting = false;
      },
      "STOP: APP_PAYLOAD_UNPROVEN_DETAIL_APP_FIELD",
    ],
    [
      (app) => {
        app.policies[0].account_id = "b".repeat(32);
      },
      "STOP: APP_PAYLOAD_UNPROVEN_DETAIL_POLICY_LINK",
    ],
  ]) {
    const f = fixture();
    f.env.ACCESS_MODE = "app-plan";
    change(f.app);
    assert.equal(
      await f.run(undefined, declaredApp(appDeclaration("12h"))),
      expected,
    );
    assert.ok(f.calls.every((call) => call[1] === "GET"));
  }
});

test("application update and restore payloads differ only by session duration", () => {
  for (const includeUri of [false, true]) {
    const f = fixture();
    if (includeUri) f.app.destinations[0].uri = f.app.domain;
    f.app.allow_iframe = false;
    const result = applicationPayload(
      "12h",
      f.app,
      f.app,
      f.expected,
      f.env.ACCESS_ACCOUNT_ID,
    );
    assert.deepEqual(result?.restore, {
      type: "self_hosted",
      name: f.app.name,
      domain: f.app.domain,
      destinations: [{ type: "worker", worker_id: f.expected.worker_id }],
      allowed_idps: f.app.allowed_idps,
      auto_redirect_to_identity: f.app.auto_redirect_to_identity,
      policies: f.app.policies,
      session_duration: "24h",
      allow_iframe: false,
    });
    assert.deepEqual(result?.apply, {
      ...result.restore,
      session_duration: "12h",
    });
    assert.equal(
      applicationPayload(
        "12h",
        f.app,
        { ...f.app, allow_iframe: true },
        f.expected,
        f.env.ACCESS_ACCOUNT_ID,
      ),
      null,
    );
  }
});

test("app preflight checks both current observations without a new duration", async () => {
  for (const absent of ["list", "detail", "both"]) {
    const f = await bound();
    if (absent === "list") {
      f.apps[0] = { ...f.app };
      f.app.domain = f.expected.hostname;
    }
    if (absent === "detail") {
      f.apps[0] = { ...f.app, domain: f.expected.hostname };
    }
    f.env.ACCESS_MODE = "app-plan";
    assert.equal(
      await f.run(undefined, auditDeclared),
      absent === "both"
        ? "PLAN: APP_WORKER_PRESERVE_DRAFT_ONLY"
        : `STOP: APP_PAYLOAD_UNPROVEN_DETAIL_DOMAIN_${absent === "list" ? "EXACT" : "ABSENT"}_LIST_DOMAIN_${absent === "detail" ? "EXACT" : "ABSENT"}_DETAIL_OK_LIST_OK_REST_SAME`,
    );
    assert.equal(f.calls.length, 3);
    assert.ok(f.calls.every((call) => call[1] === "GET"));
  }

  const f = fixture();
  f.apps[0] = {
    ...f.app,
    self_hosted_domains: [f.expected.hostname],
    destinations: [{ ...f.app.destinations[0], uri: f.expected.hostname }],
  };
  f.env.ACCESS_MODE = "app-plan";
  assert.equal(
    await f.run(undefined, auditDeclared),
    "PLAN: APP_PAYLOAD_READY",
  );
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call[1] === "GET"));
});

test("read-only shape preflight does not change the scheduled comparison", async () => {
  const f = fixture();
  f.app.new_field = false;
  assert.equal(
    await f.run(undefined, auditDeclared),
    "MATCH: checked fields only",
  );
  f.calls.length = 0;
  f.env.ACCESS_MODE = "app-plan";
  assert.equal(
    await f.run(undefined, auditDeclared),
    "STOP: APP_PAYLOAD_UNPROVEN_DETAIL_APP_FIELD",
  );
  assert.ok(f.calls.every((call) => call[1] === "GET"));
});

test("app preflight detects list and detail disagreement without reporting values", async () => {
  const f = fixture();
  f.env.ACCESS_MODE = "app-plan";
  f.app.allow_iframe = false;
  f.apps[0] = { ...f.app, allow_iframe: true };
  assert.equal(
    await f.run(undefined, auditDeclared),
    "STOP: APP_PAYLOAD_UNPROVEN_LIST_DETAIL_DISAGREE",
  );
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call[1] === "GET"));
});

test("domainless worker preflight checks remaining fields in both responses", async () => {
  const f = await bound();
  f.apps[0] = { ...f.app, new_field: "never-print" };
  f.env.ACCESS_MODE = "app-plan";
  assert.equal(
    await f.run(undefined, auditDeclared),
    "STOP: APP_PAYLOAD_UNPROVEN_DETAIL_DOMAIN_ABSENT_LIST_DOMAIN_ABSENT_DETAIL_OK_LIST_APP_FIELD_REST_UNPROVEN",
  );
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call[1] === "GET"));

  f.calls.length = 0;
  f.apps[0] = { ...f.app, allow_iframe: true };
  assert.equal(
    await f.run(undefined, auditDeclared),
    "STOP: APP_PAYLOAD_UNPROVEN_DETAIL_DOMAIN_ABSENT_LIST_DOMAIN_ABSENT_DETAIL_OK_LIST_OK_REST_DIFFERENT",
  );
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call[1] === "GET"));
});

test("scheduled shape reporting reuses the baseline GETs and success verdict", async () => {
  const f = await bound();
  const notes = [];
  const compare = (env, request) =>
    auditDeclared(env, request, undefined, (shape) => notes.push(shape));
  assert.equal(await f.run(undefined, compare), "MATCH: checked fields only");
  assert.deepEqual(notes, ["WORKER_DRAFT_READY"]);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call[1] === "GET"));

  notes.length = 0;
  f.calls.length = 0;
  f.app.domain = "never-print.invalid";
  assert.equal(await f.run(undefined, compare), "STOP: scope");
  assert.deepEqual(notes, []);
});

test("Worker preserve draft does not construct a hostname or inline a reusable policy", async () => {
  const f = await bound();
  const policy = {
    id: f.expected.policy_id,
    reusable: true,
    app_count: 1,
    decision: "allow",
    session_duration: "24h",
  };
  f.app.policies[0].uid = policy.id;
  f.app.policies[0].session_duration = policy.session_duration;
  const plan = workerPreserveDraft(
    f.app,
    f.app,
    f.expected,
    f.env.ACCESS_ACCOUNT_ID,
    policy,
  );
  assert.ok(plan);
  assert.equal(Object.hasOwn(plan, "domain"), false);
  assert.deepEqual(plan.destinations, [
    { type: "worker", worker_id: f.expected.worker_id },
  ]);
  assert.deepEqual(plan.policies, [
    { id: policy.id, precedence: f.expected.precedence },
  ]);
  assert.equal(plan.session_duration, f.app.session_duration);
  const preserve = (app, observed = policy) =>
    workerPreserveDraft(
      f.app,
      app,
      f.expected,
      f.env.ACCESS_ACCOUNT_ID,
      observed,
    );
  assert.equal(preserve({ ...f.app, domain: f.expected.hostname }), null);
  assert.equal(preserve(f.app, { ...policy, session_duration: "12h" }), null);
  assert.equal(preserve(f.app, { ...policy, app_count: 2 }), null);
  assert.equal(
    preserve({ ...f.app, policies: [{ ...f.app.policies[0], uid: id(9) }] }),
    null,
  );
  assert.equal(
    preserve({ ...f.app, policies: [{ ...f.app.policies[0], unknown: true }] }),
    null,
  );
  assert.equal(
    preserve({
      ...f.app,
      policies: [{ ...f.app.policies[0], account_id: "e".repeat(32) }],
    }),
    null,
  );
  assert.equal(preserve({ ...f.app, session_duration: "12h" }), null);
});

test("explicit app plan can inspect a same-value Worker draft without a PUT", async () => {
  const f = await bound();
  f.env.ACCESS_MODE = "app-plan";
  assert.equal(
    await f.run(undefined, auditDeclared),
    "PLAN: APP_WORKER_PRESERVE_DRAFT_ONLY",
  );
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call[1] === "GET"));
});

test("domainless Worker shortening changes only the app lifetime and plans with GETs", async () => {
  const f = await bound();
  const draft = workerDurationPayload(
    "12h",
    f.app,
    f.app,
    f.expected,
    f.env.ACCESS_ACCOUNT_ID,
    f.policy,
  );
  assert.ok(draft);
  assert.equal(draft.apply.session_duration, "12h");
  assert.equal(draft.restore.session_duration, "24h");
  assert.equal(Object.hasOwn(draft.apply, "domain"), false);
  assert.deepEqual(draft.apply, { ...draft.restore, session_duration: "12h" });
  assert.notEqual(draft.apply.destinations, draft.restore.destinations);
  assert.deepEqual(draft.apply.policies, [
    { id: f.expected.policy_id, precedence: f.expected.precedence },
  ]);
  f.env.ACCESS_MODE = "app-plan";
  let approved = false;
  let changeCount = 0;
  const plan = (env, request) =>
    auditDeclared(
      env,
      request,
      async (url) =>
        url.href.endsWith("application.json") ? appDeclaration("12h") : base,
      undefined,
      () => {
        approved = true;
      },
      () => {
        changeCount++;
      },
    );
  assert.equal(await f.run(undefined, plan), "PLAN: APP_SHORTEN_ONLY");
  assert.equal(approved, false);
  assert.equal(changeCount, 1);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call[1] === "GET"));
  f.calls.length = 0;
  f.app.session_duration = "13h";
  f.apps[0] = structuredClone(f.app);
  assert.equal(
    await f.run(undefined, plan),
    "STOP: APP_PAYLOAD_UNPROVEN_WORKER_PRECONDITION_FAILED",
  );
  f.calls.length = 0;
  f.app.session_duration = "12h";
  f.apps[0] = structuredClone(f.app);
  assert.equal(await f.run(undefined, plan), "PLAN: APP_IN_SYNC");
  assert.equal(approved, false);
  assert.equal(changeCount, 1);
});

test("previous app declaration is read from the last first-parent change", () => {
  const head = "c".repeat(40);
  const transition = "b".repeat(40);
  const previous = "a".repeat(40);
  const path = "infra/access/application.json";
  const git = (args) => {
    if (args[0] === "log") {
      assert.deepEqual(args, [
        "log",
        "-1",
        "--first-parent",
        "--format=%H",
        head,
        "--",
        path,
      ]);
      return transition;
    }
    if (args[0] === "rev-parse") return args[1] === "HEAD" ? head : previous;
    if (args[0] === "show")
      return appDeclaration(args[1] === `${previous}:${path}` ? "24h" : "12h");
    assert.fail();
  };
  assert.deepEqual(declaredPrevious(head, "12h", git), {
    transition,
    previous,
    prior: "24h",
  });
  assert.throws(() => declaredPrevious(previous, "12h", git));
  assert.throws(() => declaredPrevious(head, "24h", git));
});

test("unexplained live drift cannot become the prior declaration", async () => {
  const f = await bound();
  f.env.ACCESS_MODE = "app-plan";
  f.expected.session_duration = "48h";
  const read = async (url) =>
    url.pathname.endsWith("/application.json") ? appDeclaration("12h") : base;
  for (const [prior, result] of [
    [undefined, "STOP: APP_PAYLOAD_UNPROVEN_WORKER_PRECONDITION_FAILED"],
    ["12h", "STOP: APP_PRIOR_DECLARATION_DRIFT"],
    ["24h", "PLAN: APP_SHORTEN_ONLY"],
  ]) {
    f.calls.length = 0;
    let changes = 0;
    assert.equal(
      await f.run(undefined, (env, request) =>
        auditDeclared(
          env,
          request,
          read,
          undefined,
          undefined,
          () => {
            changes++;
          },
          prior,
        ),
      ),
      result,
    );
    assert.equal(changes, prior === "24h" ? 1 : 0);
    assert.ok(f.calls.every((c) => c[1] === "GET"));
  }
});

test("Worker duration trial checks the scoped change and restores the original in one run", async () => {
  for (const scenario of [
    "normal",
    "ambiguous-apply",
    "unrelated-drift",
    "restore-not-applied",
    "wrong-run",
    "declared",
    "subsequent-declaration",
    "wrong-declaration",
    "wrong-apply-mode",
    "no-backup",
  ]) {
    const f = await bound();
    f.expected.hostname = "basketball-news.tadatoshi-tokutake.workers.dev";
    f.env.WORKER_PROOF = await proof({
      ...metadata,
      subdomain: { enabled: true, url: `https://${f.expected.hostname}` },
    });
    if (scenario === "subsequent-declaration") {
      f.app.session_duration = "1440m";
      f.expected.session_duration = "48h";
    }
    const original = workerPreserveDraft(
      f.app,
      f.app,
      { ...f.expected, session_duration: f.app.session_duration },
      f.env.ACCESS_ACCOUNT_ID,
      f.policy,
    );
    let ref = draftReference(
      f.env.ACCESS_ACCOUNT_ID,
      f.app,
      f.policy,
      original,
      f.expected,
    );
    const trial = { sha: "a".repeat(40), run: "123", duration: "12h" };
    if (
      [
        "declared",
        "wrong-declaration",
        "wrong-apply-mode",
        "subsequent-declaration",
      ].includes(scenario)
    ) {
      trial.operation = "app-apply";
      f.env.ACCESS_MODE = "app-plan";
      const previous = {
        prior: scenario === "subsequent-declaration" ? "24h" : "preserve",
        previous: "1".repeat(40),
        transition: "2".repeat(40),
      };
      const plan = await f.run(undefined, (env, request) =>
        auditDeclared(
          env,
          request,
          async (url) =>
            url.pathname.endsWith("/application.json")
              ? appDeclaration("12h")
              : base,
          undefined,
          () => assert.fail("must not emit a preserve reference"),
          (value) => {
            ref = declaredReference(value, { ...trial, previous });
          },
          previous.prior,
        ),
      );
      assert.equal(plan, "PLAN: APP_SHORTEN_ONLY");
      assert.equal(ref.mode, "app-apply");
      assert.equal(ref.duration, "12h");
      assert.ok(f.calls.every((call) => call[1] === "GET"));
    }
    const app = structuredClone(f.app);
    const operations = [];
    const state = [];
    let sealed;
    const request = async (url, options) => {
      const route = new URL(url);
      if (route.hostname.endsWith(".workers.dev"))
        return new Response(null, {
          status: 302,
          headers: {
            Location:
              "https://demo.cloudflareaccess.com/cdn-cgi/access/login/test",
          },
        });
      if (route.pathname.endsWith("/apps"))
        return Response.json({
          success: true,
          errors: [],
          result: [app],
          result_info: { page: 1, total_pages: 1, total_count: 1 },
        });
      const isApp = route.pathname.endsWith(`/apps/${app.id}`);
      if (options.method === "PUT") {
        assert.equal(isApp, true);
        const body = JSON.parse(options.body);
        assert.deepEqual(body, {
          ...original,
          session_duration: body.session_duration,
        });
        operations.push(body.session_duration);
        if (!(scenario === "restore-not-applied" && operations.length === 2))
          app.session_duration =
            body.session_duration === "12h" ? "720m" : body.session_duration;
        if (scenario === "unrelated-drift" && operations.length === 1)
          app.allowed_idps = [id(9)];
        if (scenario === "ambiguous-apply" && operations.length === 1)
          throw Error("transport");
      } else if (isApp) state.push(app.session_duration);
      return Response.json({
        success: true,
        errors: [],
        result: isApp ? app : f.policy,
      });
    };
    const io = {
      request,
      confirmMain: () => {},
      trial,
      save: (value) => {
        sealed = value;
      },
    };
    if (scenario === "no-backup") {
      await assert.rejects(() =>
        appProbe(ref, "fixture-token", {
          ...io,
          save: () => {
            throw Error("storage");
          },
        }),
      );
      assert.deepEqual(operations, []);
      continue;
    }
    assert.equal(
      await appProbe(ref, "fixture-token", io),
      "MATCH: APP_BACKUP_SEALED",
    );
    assert.deepEqual(operations, []);
    if (scenario === "wrong-run") {
      await assert.rejects(() =>
        appProbe(ref, "fixture-token", {
          ...io,
          trial: { ...trial, run: "124" },
          sealed,
        }),
      );
      assert.deepEqual(operations, []);
      continue;
    }
    if (scenario === "wrong-declaration" || scenario === "wrong-apply-mode") {
      await assert.rejects(() =>
        appProbe(ref, "fixture-token", {
          ...io,
          sealed,
          trial: {
            ...trial,
            ...(scenario === "wrong-declaration"
              ? { duration: "24h" }
              : { operation: undefined }),
          },
        }),
      );
      assert.deepEqual(operations, []);
      continue;
    }
    const result = await appProbe(ref, "fixture-token", { ...io, sealed });
    if (scenario === "unrelated-drift") {
      assert.equal(result, "STOP: APP_TRIAL_SHORTENING_NOT_VERIFIED");
      assert.deepEqual(operations, ["12h"]);
    } else if (scenario === "restore-not-applied") {
      assert.equal(result, "STOP: APP_TRIAL_RESTORE_NOT_VERIFIED");
      assert.deepEqual(operations, ["12h", "24h"]);
      let restoreTries = 0;
      const recoverRequest = async (url, options) => {
        if (options.method === "PUT") {
          const body = JSON.parse(options.body);
          assert.deepEqual(body, original);
          restoreTries++;
          app.session_duration = body.session_duration;
        }
        // The fixture's original runner could not restore; the recovery runner can.
        return request(url, options);
      };
      const recover = (source, capsule = sealed, key = "fixture-token") =>
        recoverAppDuration(ref.account, source, key, capsule, {
          request: recoverRequest,
          confirmMain: () => {},
        });
      await assert.rejects(() => recover({ ...trial, run: "124" }));
      await assert.rejects(() => recover(trial, Buffer.alloc(sealed.length)));
      await assert.rejects(() => recover(trial, sealed, "wrong-token"));
      app.allowed_idps = [id(9)];
      await assert.rejects(() => recover(trial));
      app.allowed_idps = structuredClone(f.app.allowed_idps);
      assert.equal(restoreTries, 0);
      assert.equal(
        await recover(trial),
        "MATCH: APP_TRIAL_RECOVERED_AND_VERIFIED",
      );
      assert.equal(app.session_duration, original.session_duration);
      assert.equal(await recover(trial), "MATCH: APP_TRIAL_ALREADY_RESTORED");
      assert.equal(restoreTries, 1);
    } else if (
      scenario === "declared" ||
      scenario === "subsequent-declaration"
    ) {
      assert.equal(result, "MATCH: APP_DECLARED_DURATION_APPLIED");
      assert.deepEqual(operations, ["12h"]);
      assert.equal(state.at(-1), "720m");
      const recover = (source) =>
        recoverAppDuration(ref.account, source, "fixture-token", sealed, {
          request,
          confirmMain: () => {},
        });
      await assert.rejects(() => recover({ ...trial, operation: undefined }));
      app.allowed_idps = [id(9)];
      await assert.rejects(() => recover(trial));
      app.allowed_idps = structuredClone(f.app.allowed_idps);
      assert.deepEqual(operations, ["12h"]);
      assert.equal(
        await recover(trial),
        "MATCH: APP_DECLARED_DURATION_RESTORED",
      );
      assert.equal(
        await recover(trial),
        "MATCH: APP_DECLARED_ALREADY_RESTORED",
      );
      assert.deepEqual(operations, ["12h", original.session_duration]);
      assert.equal(app.session_duration, original.session_duration);
    } else {
      assert.equal(result, "MATCH: APP_TRIAL_SHORTENED_AND_RESTORED");
      assert.deepEqual(operations, ["12h", "24h"]);
      assert.deepEqual(state.slice(-2), ["720m", "24h"]);
    }
  }
});

test("app trial recovery verifies the originating protected run and its encrypted artifact", async () => {
  const sha = "a".repeat(40);
  const run = {
    id: 123,
    status: "completed",
    conclusion: "cancelled",
    run_attempt: 1,
    path: ".github/workflows/access-read.yml",
    event: "workflow_dispatch",
    head_sha: sha,
    head_branch: "main",
    actor: { id: 8026028 },
    triggering_actor: { id: 8026028 },
    repository: { id: 1488747351 },
    head_repository: { id: 1488747351 },
  };
  const artifact = {
    name: "access-app-trial-original",
    expired: false,
    size_in_bytes: 8220,
  };
  const request =
    (a = run, b = artifact) =>
    async (url, options) => {
      assert.equal(options.redirect, "error");
      const isArtifact = url.endsWith("/artifacts");
      return Response.json(isArtifact ? { total_count: 1, artifacts: [b] } : a);
    };
  await verifyTrialSource("123", sha, "fixture-token", request());
  await assert.rejects(() =>
    verifyTrialSource("123", sha, "fixture-token", request(), "app-apply"),
  );
  const declaredArtifact = {
    ...artifact,
    name: "access-app-declared-original",
  };
  await verifyTrialSource(
    "123",
    sha,
    "fixture-token",
    request(run, declaredArtifact),
    "app-apply",
  );
  await assert.rejects(() =>
    verifyTrialSource(
      "123",
      sha,
      "fixture-token",
      request(run, declaredArtifact),
    ),
  );
  await assert.rejects(() =>
    verifyTrialSource(
      "123",
      sha,
      "fixture-token",
      request({ ...run, run_attempt: 2 }),
    ),
  );
  await assert.rejects(() =>
    verifyTrialSource(
      "123",
      sha,
      "fixture-token",
      request({ ...run, head_sha: "b".repeat(40) }),
    ),
  );
  await assert.rejects(() =>
    verifyTrialSource(
      "123",
      sha,
      "fixture-token",
      request(run, { ...artifact, name: "access-app-rollback-sealed" }),
    ),
  );
});

test("Worker app probe backs up, writes once, and confirms unchanged Access", async () => {
  const f = await bound();
  f.expected.hostname = "basketball-news.tadatoshi-tokutake.workers.dev";
  const draft = workerPreserveDraft(
    f.app,
    f.app,
    f.expected,
    f.env.ACCESS_ACCOUNT_ID,
    f.policy,
  );
  assert.ok(draft);
  const ref = draftReference(
    f.env.ACCESS_ACCOUNT_ID,
    f.app,
    f.policy,
    draft,
    f.expected,
  );
  let state = structuredClone(f.app);
  assert.deepEqual(Object.keys(ref).sort(), [
    "account",
    "full",
    "stable",
    "target",
  ]);
  let duplicate = false;
  let capsule;
  let writes = 0;
  let denyReads = 0;
  let rejectWrite = false;
  let staleMain = false;
  let driftOnWrite = false;
  let writeStatus;
  let policyStatus;
  const request = async (url, opts) => {
    const route = new URL(url);
    if (route.host.endsWith(".workers.dev")) {
      assert.equal(opts.redirect, "manual");
      assert.equal(opts.headers, undefined);
      denyReads++;
      return new Response(null, {
        status: 302,
        headers: {
          Location:
            "https://demo.cloudflareaccess.com/cdn-cgi/access/login/test",
        },
      });
    }
    assert.equal(opts.redirect, "error");
    assert.ok(
      route.pathname.startsWith(`/client/v4/accounts/${ref.account}/access/`),
    );
    if (route.pathname.endsWith("/apps")) {
      const data = duplicate ? [state, { ...state, id: id(8) }] : [state];
      return Response.json({
        success: true,
        errors: [],
        result: data,
        result_info: { page: 1, total_pages: 1, total_count: data.length },
      });
    }
    if (policyStatus && route.pathname.includes("/policies/")) {
      return new Response("must not appear in logs", { status: policyStatus });
    }
    if (opts.method === "PUT") {
      writes++;
      assert.ok(route.pathname.endsWith(`/apps/${f.app.id}`));
      assert.deepEqual(JSON.parse(opts.body), draft);
      if (rejectWrite) throw new Error("transport");
      if (writeStatus) {
        return new Response("must not appear in logs", { status: writeStatus });
      }
      state.updated_at = "2026-12-16T00:00:00Z";
      if (driftOnWrite) state.allowed_idps = [id(9)];
    }
    const result = route.pathname.endsWith(`/apps/${f.app.id}`)
      ? state
      : f.policy;
    return Response.json({ success: true, errors: [], result });
  };
  const io = {
    request,
    confirmMain: async () => {
      if (staleMain) throw new Error("stale");
    },
    save: async (contents) => {
      capsule = contents;
    },
  };
  assert.equal(
    await appProbe(ref, "fixture-token", io),
    "MATCH: APP_BACKUP_SEALED",
  );
  assert.equal(writes, 0);
  assert.equal(capsule.includes(Buffer.from(f.env.ACCESS_OWNER_EMAIL)), false);
  assert.equal(
    await appProbe(ref, "fixture-token", { ...io, sealed: capsule }),
    "MATCH: APP_ONE_PUT_PRESERVED",
  );
  assert.equal(writes, 1);
  assert.equal(denyReads, 6);

  state = structuredClone(f.app);
  rejectWrite = true;
  assert.equal(
    await appProbe(ref, "fixture-token", { ...io, sealed: capsule }),
    "STOP: APP_PUT_UNCONFIRMED_STATE_MATCHED",
  );
  assert.equal(writes, 2);
  staleMain = true;
  await assert.rejects(() =>
    appProbe(ref, "fixture-token", { ...io, sealed: capsule }),
  );
  assert.equal(writes, 2);
  staleMain = false;
  await assert.rejects(() =>
    appProbe(ref, "fixture-token", {
      ...io,
      sealed: Buffer.alloc(capsule.length),
    }),
  );
  assert.equal(writes, 2);

  duplicate = true;
  await assert.rejects(() =>
    appProbe(ref, "fixture-token", { ...io, sealed: capsule }),
  );
  assert.equal(writes, 2);
  duplicate = false;
  rejectWrite = false;
  driftOnWrite = true;
  assert.equal(
    await appProbe(ref, "fixture-token", { ...io, sealed: capsule }),
    "STOP: APP_STATE_POSTCHECK_FAILED",
  );
  assert.equal(writes, 3);

  state = structuredClone(f.app);
  driftOnWrite = false;
  writeStatus = 400;
  assert.equal(
    await appProbe(ref, "fixture-token", { ...io, sealed: capsule }),
    "STOP: APP_PUT_HTTP_400_STATE_MATCHED",
  );
  assert.equal(writes, 4);

  policyStatus = 403;
  const phases = [];
  await assert.rejects(() =>
    appProbe(ref, "fixture-token", {
      ...io,
      note: (phase) => phases.push(phase),
    }),
  );
  assert.equal(phases.at(-1), "POLICY_READ_FORBIDDEN");
  assert.equal(writes, 4);
});

test("automatic Worker check and manual plan share the same read-only draft decision", async () => {
  for (const scenario of [
    "minimal",
    "uidAndDuration",
    "bindingRdp",
    "rdpMismatch",
    "badRdp",
    "unknownApp",
    "unknownLink",
    "mismatchedList",
    "wrongIdp",
  ]) {
    const f = await bound();
    f.policy.session_duration = "24h";
    const link = f.app.policies[0];
    if (scenario !== "minimal")
      Object.assign(link, {
        uid: f.policy.id,
        session_duration: f.policy.session_duration,
      });
    if (["bindingRdp", "rdpMismatch", "badRdp"].includes(scenario)) {
      f.policy.connection_rules = { rdp: {} };
      link.connection_rules = { rdp: {} };
    }
    if (scenario === "rdpMismatch") link.connection_rules = {};
    if (scenario === "badRdp") {
      link.connection_rules = { rdp: { bad: "no" } };
      f.policy.connection_rules = structuredClone(link.connection_rules);
    }
    if (scenario === "unknownApp") f.app.extra = "bogus";
    if (scenario === "unknownLink") link.bogus = 123;
    if (scenario === "mismatchedList")
      f.apps[0] = { ...f.app, allow_iframe: true };
    if (scenario === "wrongIdp") f.app.allowed_idps = [];
    const notes = [];
    let called = false;
    const automatic = await f.run(undefined, (env, request) =>
      auditDeclared(
        env,
        request,
        undefined,
        (reason) => notes.push(reason),
        () => {
          called = true;
        },
      ),
    );
    assert.equal(called, false);
    assert.equal(f.calls.length, 3);
    assert.ok(f.calls.every((call) => call[1] === "GET"));
    assert.equal(automatic.startsWith("MATCH:"), scenario !== "wrongIdp");
    f.calls.length = 0;
    f.env.ACCESS_MODE = "app-plan";
    const manual = await f.run(undefined, (env, request) =>
      auditDeclared(env, request, undefined, undefined, () => {
        called = true;
      }),
    );
    const ready = ["minimal", "uidAndDuration", "bindingRdp"].includes(
      scenario,
    );
    assert.equal(called, ready);
    assert.equal(notes.includes("WORKER_DRAFT_READY"), ready);
    assert.equal(manual.startsWith("PLAN:"), ready);
    assert.equal(f.calls.length, 3);
    assert.ok(f.calls.every((call) => call[1] === "GET"));
  }
});

test("Worker draft omits only validated embedded policy timestamps", async () => {
  const f = await bound();
  const link = f.app.policies[0];
  link.created_at = "2026-12-16T23:20:00.123456789Z";
  link.updated_at = "2026-12-17T08:20:01+09:00";
  const draft = workerPreserveDraft(
    f.app,
    f.app,
    f.expected,
    f.env.ACCESS_ACCOUNT_ID,
    f.policy,
  );
  assert.deepEqual(draft?.policies, [
    { id: f.policy.id, precedence: f.expected.precedence },
  ]);
  for (const invalid of ["2026-02-30T10:00:00Z", "2026-12-16", null]) {
    link.updated_at = invalid;
    const notes = [];
    assert.equal(
      workerPreserveDraft(
        f.app,
        f.app,
        f.expected,
        f.env.ACCESS_ACCOUNT_ID,
        f.policy,
        (reason) => notes.push(reason),
      ),
      null,
    );
    assert.match(notes[0], /POLICY_LINK_TIMESTAMP/);
  }
});

test("scheduled audit reports link and app issues independently for both GETs", async () => {
  const f = await bound();
  f.apps[0] = structuredClone(f.app);
  Object.assign(f.app.policies[0], {
    uid: id(9),
    account_id: "not-this-account",
    session_duration: "stale-value",
    connection_rules: { rdp: { bad_shape: "not-for-logs" } },
    extra_link_key: "should-not-log",
  });
  f.app.extra_app_key = "never-print";
  Object.assign(f.apps[0].policies[0], {
    policy_resolution_account_id: f.env.ACCESS_ACCOUNT_ID,
    mfa_config: {},
  });
  const notes = [];
  assert.equal(
    await f.run(undefined, (env, request) =>
      auditDeclared(env, request, undefined, (error) => notes.push(error)),
    ),
    "MATCH: checked fields only",
  );
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^DETAIL_DOMAIN_ABSENT_LIST_DOMAIN_ABSENT_DETAIL_/);
  assert.match(
    notes[0],
    /POLICY_LINK_ACCOUNT.*RDP_SHAPE.*UNKNOWN_FIELD.*DURATION_REFERENCE_MISSING.*UID.*APP_FIELD_LIST_POLICY_LINK_EXTRA_CONTROLS_POLICY_LINK_RESOLUTION_ACCOUNT_SAME_REST_UNPROVEN$/,
  );
  assert.doesNotMatch(
    notes[0],
    /stale-value|not-this-account|extra_link_key|never-print|bad_shape/,
  );
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((call) => call[1] === "GET"));
});

test("writer rehearsal identifies forbidden inventory without sending a PUT", async () => {
  const f = await bound();
  f.expected.hostname = "basketball-news.tadatoshi-tokutake.workers.dev";
  const scope = draftReference(
    f.env.ACCESS_ACCOUNT_ID,
    f.app,
    f.policy,
    workerPreserveDraft(
      f.app,
      f.app,
      f.expected,
      f.env.ACCESS_ACCOUNT_ID,
      f.policy,
    ),
    f.expected,
  );
  const notes = [];
  let sent = 0;
  await assert.rejects(() =>
    appProbe(scope, "fake-token", {
      note: (name) => notes.push(name),
      confirmMain: () => assert.fail("must not reach main verification"),
      save: () => assert.fail("must not create a backup"),
      request: async (_url, options) => {
        assert.equal(options.method, "GET");
        sent++;
        return new Response("must-not-log", { status: 403 });
      },
    }),
  );
  assert.equal(sent, 1);
  assert.deepEqual(notes, [
    "REFERENCE",
    "INVENTORY",
    "INVENTORY_READ_FORBIDDEN",
  ]);
});

async function reconcileFixture() {
  const f = await bound();
  const hostname = "basketball-news.tadatoshi-tokutake.workers.dev";
  f.expected.hostname = hostname;
  f.app.session_duration = "24h";
  f.policy.session_duration = "24h";
  f.policy.connection_rules = {
    rdp: { allowed_clipboard_local_to_remote_formats: ["text"] },
  };
  const requests = [];
  const env = {
    ...f.env,
    GITHUB_REPOSITORY: "ttokutake/basketball-news",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_EVENT_NAME: "push",
    GITHUB_BEFORE: "d".repeat(40),
    GITHUB_REPOSITORY_ID: "1488747351",
    ACCESS_GOOGLE_IDP_SELECTOR: googleSelector(f.env.ACCESS_ACCOUNT_ID, id(3)),
    CLOUDFLARE_API_TOKEN: "fake-example-cloudflare-secret-at-least-24",
  };
  async function request(url, options = {}) {
    requests.push([url, options.method ?? "GET"]);
    const u = new URL(url);
    if (u.hostname === hostname) {
      assert.equal(options.redirect, "manual");
      return {
        status: 302,
        headers: new Headers({
          location:
            "https://example.cloudflareaccess.com/cdn-cgi/access/login/check",
        }),
      };
    }
    assert.equal(
      options.headers.Authorization,
      `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
    );
    let value;
    if (u.pathname.endsWith("/workers/workers/basketball-news")) {
      value = {
        ...metadata,
        subdomain: { enabled: true, url: `https://${hostname}` },
      };
    } else if (u.pathname.endsWith("/access/apps")) value = f.apps;
    else if (u.pathname.endsWith(`/apps/${id(1)}`)) value = f.app;
    else if (u.pathname.endsWith(`/policies/${id(2)}`)) value = f.policy;
    else assert.fail("unexpected endpoint");
    if (options.method === "PUT") {
      const patch = JSON.parse(options.body);
      assert.ok(!("uid" in patch) && !("id" in patch));
      assert.equal(
        value === f.policy
          ? patch.require[0].login_method.id
          : patch.allowed_idps[0],
        id(3),
      );
      assert.equal(
        value === f.policy
          ? patch.connection_rules.rdp
              .allowed_clipboard_local_to_remote_formats[0]
          : patch.destinations[0].type,
        value === f.policy ? "text" : "worker",
      );
      value.session_duration = patch.session_duration;
      if (value === f.policy) value.include = patch.include;
    }
    return {
      status: 200,
      json: () => ({
        success: true,
        errors: [],
        result: structuredClone(value),
        result_info: f.info,
      }),
    };
  }
  const baseline = {
    version: 1,
    worker: "basketball-news",
    path: "/",
    admission: "owner-google-only",
    precedence: 1,
    auto_redirect: true,
    app_hours: 24,
    policy_hours: 24,
  };
  const raw = (d) => `${JSON.stringify(d, null, 2)}\n`;
  return { ...f, env, requests, request, baseline, raw };
}

test("Access PR accepts an allowed change's base or proposed value; all other fields must equal base", async () => {
  const { baseline: b } = await reconcileFixture();
  const d = { ...b, app_hours: 12 };
  assert.equal(threeWay(b, d, b).field, "app_hours");
  assert.equal(threeWay(b, d, d).status, "MATCH: DECLARED");
  assert.equal(
    threeWay(b, d, { ...b, app_hours: 13 }).status,
    "STOP: BASE_DRIFT",
  );
  assert.equal(
    threeWay(b, d, { ...d, policy_hours: 12 }).status,
    "STOP: BASE_DRIFT",
  );
  assert.equal(
    threeWay(b, d, { ...d, auto_redirect: false }).status,
    "STOP: ACCESS_CONDITION_DRIFT",
  );
  assert.equal(
    threeWay(b, { ...d, policy_hours: 12 }, b).status,
    "STOP: MULTI_TARGET",
  );
  assert.equal(
    threeWay(b, { ...d, app_hours: 48 }, b).status,
    "PLAN: DURATION_CHANGE",
  );
});

test("migration exports only human-reviewable desired values and needs the legacy private baseline", async () => {
  const f = await reconcileFixture();
  await assert.rejects(migrationDeclaration(f.env, f.request));
  delete f.env.WORKER_PROOF;
  f.env.ACCESS_EXPECTED_JSON = JSON.stringify(f.expected);
  const { declaration, selector } = await migrationDeclaration(
    f.env,
    f.request,
  );
  assert.equal(selector, f.env.ACCESS_GOOGLE_IDP_SELECTOR);
  assert.deepEqual(declaration, f.baseline);
  const output = f.raw(declaration);
  for (const hidden of [
    f.env.ACCESS_OWNER_EMAIL,
    id(1),
    id(2),
    id(3),
    f.env.CLOUDFLARE_API_TOKEN,
  ])
    assert.ok(!output.includes(hidden));
  assert.ok(f.requests.every(([, method]) => method === "GET"));
});

test("migration uses the separately verified Worker proof with an Access-only token", async () => {
  const f = await reconcileFixture();
  const { proof } = await lookup(
    {
      ...f.env,
      CLOUDFLARE_ACCOUNT_ID: f.env.ACCESS_ACCOUNT_ID,
      CLOUDFLARE_BUILDS_READ_TOKEN: f.env.CLOUDFLARE_API_TOKEN,
    },
    f.request,
  );
  f.env.ACCESS_EXPECTED_JSON = JSON.stringify(f.expected);
  f.env.WORKER_PROOF = proof;
  const accessOnly = (url, options) => {
    assert.ok(!new URL(url).pathname.includes("/workers/workers/"));
    return f.request(url, options);
  };
  assert.deepEqual(
    (await migrationDeclaration(f.env, accessOnly)).declaration,
    f.baseline,
  );
  f.env.WORKER_PROOF = "f".repeat(64);
  await assert.rejects(migrationDeclaration(f.env, accessOnly));
});

test("protected pure three-way plan retires ACCESS_EXPECTED_JSON and applies one verified field", async () => {
  for (const field of ["app_hours", "policy_hours"]) {
    const f = await reconcileFixture();
    const base = f.raw(f.baseline);
    const desired = f.raw({ ...f.baseline, [field]: 12 });
    const planned = await planAccess(f.env, base, desired, f.request);
    assert.equal(planned.status, "PLAN: DURATION_CHANGE");
    assert.ok(f.requests.every(([, method]) => method === "GET"));
    const saved = await stageAccess(f.env, base, desired, {
      reference: planned.reference,
      request: f.request,
    });
    const result = await applyAccess(f.env, base, desired, {
      reference: planned.reference,
      request: f.request,
      confirmMain: async () => {},
      capsule: saved,
    });
    assert.equal(result, "MATCH: ACCESS_DECLARED_APPLIED");
    assert.equal(f.requests.filter(([, method]) => method === "PUT").length, 1);
    assert.ok(Buffer.isBuffer(saved));
    assert.ok(!saved.includes(f.env.ACCESS_OWNER_EMAIL));
    assert.equal(
      (await planAccess(f.env, base, desired, f.request)).status,
      "MATCH: DECLARED",
    );
  }
});

test("redirection, IdP, stale state, a different unmanaged lifetime and no authority cannot trigger a PUT", async () => {
  const f = await reconcileFixture();
  const base = f.raw(f.baseline);
  const desired = f.raw({ ...f.baseline, app_hours: 12 });
  const planned = await planAccess(f.env, base, desired, f.request);
  const opts = {
    capsule: await stageAccess(f.env, base, desired, {
      reference: planned.reference,
      request: f.request,
    }),
    reference: planned.reference,
    request: f.request,
    confirmMain: async () => {},
  };
  for (const event of [
    "pull_request",
    "workflow_run",
    "schedule",
    "workflow_dispatch",
  ]) {
    assert.equal(
      await applyAccess(
        { ...f.env, GITHUB_EVENT_NAME: event },
        base,
        desired,
        opts,
      ),
      "STOP: ACCESS_WRITE_PREFLIGHT",
    );
  }
  assert.equal(
    (
      await planAccess(
        { ...f.env, ACCESS_GOOGLE_IDP_SELECTOR: "f".repeat(64) },
        base,
        desired,
        f.request,
      )
    ).status,
    "STOP: ACCESS_SCOPE_OR_SCHEMA",
  );
  const tampered = Buffer.from(opts.capsule);
  tampered[100] ^= 1;
  assert.equal(
    await applyAccess(f.env, base, desired, { ...opts, capsule: tampered }),
    "STOP: ACCESS_WRITE_PREFLIGHT",
  );
  assert.equal(
    await applyAccess({ ...f.env, GITHUB_RUN_ID: "888" }, base, desired, opts),
    "STOP: ACCESS_WRITE_PREFLIGHT",
  );
  f.policy.session_duration = "13h";
  assert.equal(
    await applyAccess(f.env, base, desired, opts),
    "STOP: BASE_DRIFT",
  );
  assert.ok(f.requests.every(([, method]) => method === "GET"));
});

test("an uncertain response is followed by GET only, with no blind retry", async () => {
  const f = await reconcileFixture();
  const base = f.raw(f.baseline);
  const desired = f.raw({ ...f.baseline, policy_hours: 12 });
  const planned = await planAccess(f.env, base, desired, f.request);
  const request = async (url, options) => {
    const observed = await f.request(url, options);
    if (options?.method === "PUT") throw new Error();
    return observed;
  };
  const result = await applyAccess(f.env, base, desired, {
    reference: planned.reference,
    request,
    confirmMain: async () => {},
    capsule: await stageAccess(f.env, base, desired, {
      reference: planned.reference,
      request: f.request,
    }),
  });
  assert.equal(result, "STOP: WRITE_UNCERTAIN_STATE_MATCHES");
  assert.equal(f.requests.filter(([, method]) => method === "PUT").length, 1);
});

test("Access allowlist plan can add and revert a reviewed alias on the existing Google policy", async () => {
  const f = await reconcileFixture();
  const before = f.raw(f.baseline);
  const after = f.raw({
    ...f.baseline,
    admission: "google-email-allowlist",
    email_aliases: ["guest", "owner"],
  });
  const owner = "Owner@example.org";
  const guest = "Guest@example.test";
  f.env.ACCESS_OWNER_EMAIL = owner;
  f.policy.include[0].email.email = owner;
  f.env.ACCESS_ALLOWED_EMAILS_JSON = JSON.stringify([["guest", guest]]);
  for (const [base, desired, addresses] of [
    [before, after, [guest, owner]],
    [after, before, [owner]],
  ]) {
    const plan = await planAccess(f.env, base, desired, f.request);
    assert.equal(plan.status, "PLAN: ALLOWLIST_CHANGE");
    const capsule = await stageAccess(f.env, base, desired, {
      reference: plan.reference,
      request: f.request,
    });
    const scope = {
      repo: f.env.GITHUB_REPOSITORY,
      account: f.env.ACCESS_ACCOUNT_ID,
      app: f.app.id,
      policy: f.policy.id,
      sha: f.env.GITHUB_SHA,
      run: f.env.GITHUB_RUN_ID,
    };
    const saved = restoreBody(scope, f.env.CLOUDFLARE_API_TOKEN, capsule);
    assert.equal(saved.field, "email_aliases");
    assert.deepEqual(saved.original.include, f.policy.include);
    assert.deepEqual(saved.original.require, f.policy.require);
    assert.ok(!capsule.includes(owner) && !capsule.includes(guest));
    const apply = (env, data) =>
      applyAccess(env, base, desired, {
        reference: plan.reference,
        capsule: data,
        confirmMain: async () => {},
        request: f.request,
      });
    const damaged = Buffer.from(capsule);
    damaged[0] ^= 1;
    assert.equal(await apply(f.env, damaged), "STOP: ACCESS_WRITE_PREFLIGHT");
    assert.equal(
      await apply({ ...f.env, GITHUB_RUN_ID: "98765" }, capsule),
      "STOP: ACCESS_WRITE_PREFLIGHT",
    );
    assert.equal(await apply(f.env, capsule), "MATCH: ACCESS_DECLARED_APPLIED");
    assert.deepEqual(
      f.policy.include.map((rule) => rule.email.email),
      addresses,
    );
    assert.deepEqual(f.policy.require, [{ login_method: { id: id(3) } }]);
    assert.deepEqual(f.policy.exclude, []);
    assert.equal(f.policy.session_duration, "24h");
  }
  assert.equal(f.requests.filter(([, m]) => m === "PUT").length, 2);
  assert.ok(
    f.requests
      .filter(([, m]) => m === "PUT")
      .every(([url]) => url.endsWith(`/access/policies/${id(2)}`)),
  );
});

test("Access allowlist fails closed on unregistered members, changed mappings and unknown live rules", async () => {
  const f = await reconcileFixture();
  const baseline = f.raw(f.baseline);
  const candidate = {
    ...f.baseline,
    admission: "google-email-allowlist",
    email_aliases: ["guest", "owner"],
  };
  const desired = f.raw(candidate);
  assert.ok(
    (await planAccess(f.env, baseline, desired, f.request)).status.startsWith(
      "STOP:",
    ),
  );
  f.env.ACCESS_ALLOWED_EMAILS_JSON = '[["guest","guest@example.test"]]';
  for (const email_aliases of [
    ["guest"],
    ["owner", "owner"],
    ["everyone", "owner"],
  ]) {
    const invalid = f.raw({ ...candidate, email_aliases });
    assert.ok(
      (await planAccess(f.env, baseline, invalid, f.request)).status.startsWith(
        "STOP:",
      ),
    );
  }
  const plan = await planAccess(f.env, baseline, desired, f.request);
  const capsule = await stageAccess(f.env, baseline, desired, {
    reference: plan.reference,
    request: f.request,
  });
  assert.equal(
    await applyAccess(
      {
        ...f.env,
        ACCESS_ALLOWED_EMAILS_JSON: '[["guest","other@example.test"]]',
      },
      baseline,
      desired,
      {
        reference: plan.reference,
        capsule,
        confirmMain: async () => {},
        request: f.request,
      },
    ),
    "STOP: ACCESS_WRITE_PREFLIGHT",
  );
  f.policy.include.push({ everyone: {} });
  assert.ok(
    (await planAccess(f.env, baseline, desired, f.request)).status.startsWith(
      "STOP:",
    ),
  );
  assert.ok(f.requests.every(([, method]) => method === "GET"));
});

test("Owner-only declarations ignore unused mappings but still require the exact single owner", async () => {
  const f = await reconcileFixture();
  const before = f.raw(f.baseline);
  const explicit = f.raw({
    ...f.baseline,
    admission: "google-email-allowlist",
    email_aliases: ["owner"],
  });
  for (const value of [
    undefined,
    "",
    "{",
    '[["owner","other@example.test"]]',
  ]) {
    f.env.ACCESS_ALLOWED_EMAILS_JSON = value;
    for (const desired of [before, explicit]) {
      assert.deepEqual(await planAccess(f.env, before, desired, f.request), {
        status: "MATCH: DECLARED",
        field: null,
      });
    }
  }
  for (const addresses of [
    [f.env.ACCESS_OWNER_EMAIL.toUpperCase()],
    [f.env.ACCESS_OWNER_EMAIL, "other@example.test"],
    [f.env.ACCESS_OWNER_EMAIL, f.env.ACCESS_OWNER_EMAIL],
  ]) {
    f.policy.include = addresses.map((email) => ({ email: { email } }));
    assert.match(
      (await planAccess(f.env, before, before, f.request)).status,
      /^STOP:/,
    );
  }
  assert.ok(f.requests.every(([, method]) => method === "GET"));
});

test("Both addition and removal reject ambiguous, malformed or missing alias registrations", async () => {
  const f = await reconcileFixture();
  const owner = f.raw(f.baseline);
  const expanded = f.raw({
    ...f.baseline,
    admission: "google-email-allowlist",
    email_aliases: ["guest", "owner"],
  });
  const pair = ["guest", "Guest@example.test"];
  for (const value of [
    "",
    "{",
    '{"guest":"first@example.test","guest":"second@example.test"}',
    JSON.stringify([pair, ["guest", "second@example.test"]]),
    JSON.stringify([pair, pair]),
    JSON.stringify([pair, ["other", "guest@example.test"]]),
    JSON.stringify([pair, ["owner", "other@example.test"]]),
    JSON.stringify([["guest", f.env.ACCESS_OWNER_EMAIL]]),
    JSON.stringify([["guest", "*@example.test"]]),
    JSON.stringify([[...pair, "unexpected"]]),
    JSON.stringify([pair, [null, "other@example.test"]]),
    "[]",
  ]) {
    f.env.ACCESS_ALLOWED_EMAILS_JSON = value;
    for (const [base, desired] of [
      [owner, expanded],
      [expanded, owner],
    ]) {
      assert.match(
        (await planAccess(f.env, base, desired, f.request)).status,
        /^STOP:/,
      );
    }
  }
  assert.equal(f.requests.length, 0);
});

test("A third address or case-only change cannot pass the Access plan or write preflight", async () => {
  const f = await reconcileFixture();
  const before = f.raw(f.baseline);
  const after = f.raw({
    ...f.baseline,
    admission: "google-email-allowlist",
    email_aliases: ["guest", "owner"],
  });
  f.env.ACCESS_ALLOWED_EMAILS_JSON =
    '[["guest","Guest@example.test"],["other","other@example.test"]]';
  const { reference } = await planAccess(f.env, before, after, f.request);
  const capsule = await stageAccess(f.env, before, after, {
    reference,
    request: f.request,
  });
  const options = {
    reference,
    request: f.request,
    capsule,
    confirmMain: async () => {},
  };
  const changed = {
    ...f.env,
    ACCESS_ALLOWED_EMAILS_JSON: '[["guest","guest@example.test"]]',
  };
  assert.equal(
    await applyAccess(changed, before, after, options),
    "STOP: ACCESS_WRITE_PREFLIGHT",
  );
  for (const email of [
    "other@example.test",
    "unknown@example.test",
    "guest@example.test",
  ]) {
    f.policy.include.push({ email: { email } });
    assert.match(
      (await planAccess(f.env, before, after, f.request)).status,
      /^STOP:/,
    );
    assert.match(await applyAccess(f.env, before, after, options), /^STOP:/);
    f.policy.include.pop();
  }
  assert.ok(f.requests.every(([, method]) => method === "GET"));
});
