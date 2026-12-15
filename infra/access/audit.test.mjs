import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { audit } from "./audit.mjs";
import { openSelection } from "./receive-candidate.mjs";
import { seal } from "./seal-candidate.mjs";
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
  async function run(transform = (x) => x, check = audit) {
    if (env.ACCESS_MODE !== "scope")
      env.ACCESS_EXPECTED_JSON = JSON.stringify(expected);
    return check(env, async (url, opts) => {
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

test("candidate seals only the verified template fields and binds run identity", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 3072,
  });
  const f = scope();
  const sha = "a".repeat(40);
  const run = 1234;
  Object.assign(f.env, {
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: String(run),
    RECIPIENT: publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
  });
  const bytes = await f.run(undefined, seal);
  assert.deepEqual(
    JSON.parse(openSelection(bytes, privateKey, sha, run)),
    f.expected,
  );
  assert.throws(() => openSelection(bytes, privateKey, sha, run + 1));
  assert.throws(() => openSelection(bytes, privateKey, "b".repeat(40), run));
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => openSelection(bytes, privateKey, sha, run));

  f.policy.require = [];
  f.calls.length = 0;
  await assert.rejects(f.run(undefined, seal), { message: "" });
  assert.equal(f.calls.length, 3);
  f.calls.length = 0;
  f.env.RECIPIENT = "bad-value";
  await assert.rejects(f.run(undefined, seal));
  assert.equal(f.calls.length, 0);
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
