import assert from "node:assert/strict";
import test from "node:test";
import { audit } from "./audit.mjs";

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
    require: [],
    exclude: [],
  };
  const apps = [app];
  const info = { page: 1, total_pages: 1, count: 1, total_count: 1 };
  const calls = [];
  async function run(transform = (x) => x) {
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
