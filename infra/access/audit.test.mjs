import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { workerPreserveDraft } from "./application-payload.mjs";
import { googleSelector, planAccess } from "./reconcile.mjs";
import { parseDeclaration } from "./run-declaration.mjs";
import { lookup, verified } from "./worker.mjs";

const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;

test("CI validates the checked-in Access declaration with the workflow parser", () => {
  const raw = readFileSync(new URL("./access.json", import.meta.url), "utf8");
  assert.doesNotThrow(() => parseDeclaration(raw));
  const declared = JSON.parse(raw);
  const duplicateVersion = `{\n  "version": 1,${raw.slice(1)}`;
  assert.deepEqual(JSON.parse(duplicateVersion), declared);
  const edited = (patch) =>
    `${JSON.stringify({ ...declared, ...patch }, null, 2)}\n`;
  for (const text of [
    JSON.stringify(declared),
    duplicateVersion,
    edited({ google_idp_selector: "invalid" }),
    edited({ app_hours: 0 }),
    edited({ policy_hours: 745 }),
    edited({ extra: true }),
    edited({ email_aliases: ["owner"] }),
    edited({ email_aliases: ["owner", "owner"] }),
    edited({ email_aliases: ["owner", "partner", "third"] }),
    edited({ email_aliases: ["owner", "someone"] }),
    edited({ admission: "owner-google-only", email_aliases: undefined }),
  ])
    assert.throws(() => parseDeclaration(text));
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
      ACCESS_ACCOUNT_ID: account,
      CLOUDFLARE_API_TOKEN: "fake",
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
test("proof is bound to account, Worker, root, hostname, run, SHA and time", async () => {
  const env = {
    ...runContext,
    ACCESS_ACCOUNT_ID: "a".repeat(32),
    WORKER_PROOF: await proof(),
  };
  const expected = {
    worker_id: metadata.id,
    hostname: new URL(metadata.subdomain.url).hostname,
    path: "/",
  };
  assert.equal(verified(env, expected), true);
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

function reconcileFixture() {
  const hostname = "basketball-news.tadatoshi-tokutake.workers.dev";
  const expected = {
    application_id: id(1),
    policy_id: id(2),
    google_idp_id: id(3),
    app_name: "demo",
    policy_name: "single",
    worker_id: metadata.id,
    hostname,
    path: "/",
    auto_redirect: true,
    precedence: 1,
    session_duration: "24h",
  };
  const env = {
    ...runContext,
    ACCESS_ACCOUNT_ID: "a".repeat(32),
    ACCESS_OWNER_EMAIL: "demo@example.org",
    GITHUB_REPOSITORY: "ttokutake/basketball-news",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_EVENT_NAME: "workflow_run",
    ACCESS_ALLOWED_EMAILS_JSON: JSON.stringify([
      ["partner", "second@example.test"],
    ]),
    GITHUB_REPOSITORY_ID: "1488747351",
    ACCESS_GOOGLE_IDP_SELECTOR: googleSelector("a".repeat(32), id(3)),
    CLOUDFLARE_API_TOKEN: "fake-example-cloudflare-secret-at-least-24",
  };
  const app = {
    id: id(1),
    name: "demo",
    type: "self_hosted",
    destinations: [{ type: "worker", worker_id: metadata.id }],
    allowed_idps: [id(3)],
    auto_redirect_to_identity: true,
    http_only_cookie_attribute: true,
    tags: ["demo"],
    session_duration: "24h",
    policies: [{ id: id(2), precedence: 1 }],
  };
  const policy = {
    id: id(2),
    name: "single",
    decision: "allow",
    reusable: true,
    app_count: 2,
    include: [
      { email: { email: env.ACCESS_OWNER_EMAIL } },
      { email: { email: "second@example.test" } },
    ],
    require: [{ login_method: { id: expected.google_idp_id } }],
    exclude: [],
  };
  const peerWorker = {
    id: "e".repeat(32),
    name: "supermarket-flyers",
    subdomain: {
      enabled: true,
      url: `https://${hostname.replace("basketball-news", "supermarket-flyers")}`,
    },
  };
  const peer = {
    ...structuredClone(app),
    id: id(9),
    name: "flyers",
    destinations: [{ type: "worker", worker_id: peerWorker.id }],
  };
  const usage = { apps: [{ id: peer.id }, { id: app.id }], cross_account: [] };
  const apps = [app, peer];
  const info = { page: 1, total_pages: 1, count: 2, total_count: 2 };
  const f = { expected, env, app, policy, apps, info, peer, peerWorker, usage };
  f.policy.session_duration = "24h";
  f.policy.connection_rules = {
    rdp: { allowed_clipboard_local_to_remote_formats: ["text"] },
  };
  const requests = [];
  async function request(url, options = {}) {
    requests.push([url, options.method ?? "GET"]);
    const u = new URL(url);
    if (
      u.hostname === hostname ||
      u.hostname === hostname.replace("basketball-news", "supermarket-flyers")
    ) {
      assert.equal(options.redirect, "manual");
      assert.equal(options.headers, undefined);
      assert.ok(["/", "/api/news"].includes(u.pathname));
      return {
        status: 302,
        headers: new Headers({
          location:
            "https://example.cloudflareaccess.com/cdn-cgi/access/login/check",
        }),
      };
    }
    assert.equal(u.origin, "https://api.cloudflare.com");
    assert.ok(
      u.pathname.startsWith(`/client/v4/accounts/${env.ACCESS_ACCOUNT_ID}/`),
    );
    assert.equal(options.redirect, "error");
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
    } else if (u.pathname.endsWith("/workers/workers/supermarket-flyers"))
      value = f.peerWorker;
    else if (u.pathname.endsWith(`/apps/${id(9)}`)) value = f.peer;
    else if (u.pathname.endsWith(`/policies/${id(2)}/usage`)) value = f.usage;
    else if (u.pathname.endsWith("/access/apps")) value = f.apps;
    else if (u.pathname.endsWith(`/apps/${id(1)}`)) value = f.app;
    else if (u.pathname.endsWith(`/policies/${id(2)}`)) value = f.policy;
    else assert.fail("unexpected endpoint");
    assert.equal(options.method ?? "GET", "GET");
    return {
      status: 200,
      json: () => ({
        success: true,
        errors: [],
        result: structuredClone(value),
        result_info:
          value === f.usage
            ? { page: 1, count: 2, total_count: 2, per_page: 50 }
            : f.info,
      }),
    };
  }
  const baseline = {
    version: 1,
    worker: "basketball-news",
    path: "/",
    admission: "google-email-allowlist",
    precedence: 1,
    auto_redirect: true,
    app_hours: 24,
    policy_hours: 24,
    email_aliases: ["owner", "partner"],
  };
  const raw = (d) => `${JSON.stringify(d, null, 2)}\n`;
  return { ...f, requests, request, baseline, raw };
}

function addPeer(f) {
  const peer = {
    ...f.app,
    id: id(5),
    destinations: [{ type: "worker", worker_id: "c".repeat(32) }],
    policies: [{ id: id(6), precedence: 1 }],
  };
  f.apps.push(peer);
  f.info.count = f.info.total_count = f.apps.length;
  return peer;
}

test("a separate Worker-only app leaves the verified target unchanged", async () => {
  const f = reconcileFixture();
  const base = f.raw(f.baseline);
  const before = await planAccess(f.env, base, base, f.request);
  assert.deepEqual(before, { status: "MATCH: DECLARED", field: null });
  const calls = f.requests.splice(0);
  addPeer(f);
  assert.deepEqual(await planAccess(f.env, base, base, f.request), before);
  assert.deepEqual(f.requests, calls);
  assert.ok(f.requests.every(([, method]) => method === "GET"));
});

for (const [name, mutate] of Object.entries({
  "same Worker": (p) => {
    p.destinations[0].worker_id = metadata.id;
  },
  "invalid ID": (p) => {
    p.destinations[0].worker_id = "other";
  },
  "account-wide": (p) => {
    p.destinations = [{ type: "all_workers" }];
  },
  "unknown field": (p) => {
    p.destinations[0].extra = true;
  },
  "unknown route": (p) => {
    p.routes = ["*"];
  },
  "same host": (p, f) => {
    p.domain = f.expected.hostname;
  },
  "same path": (p, f) => {
    p.destinations[0].uri = `${f.expected.hostname}/admin`;
  },
  wildcard: (p) => {
    p.self_hosted_domains = ["*.workers.dev"];
  },
  mixed: (p) => {
    p.destinations.push({ type: "public", uri: "other.example.org" });
  },
  "duplicate peer": (_, f) => {
    const other = addPeer(f);
    other.id = id(7);
    other.policies = [{ id: id(8) }];
  },
  "unknown policy field": (p) => {
    p.policies[0].unknown = true;
  },
  "shared peer count": (p) => {
    p.policies[0].app_count = 2;
  },
  "conflicting policy alias": (p, f) => {
    p.policies[0].uid = f.expected.policy_id;
  },
  "shared policy": (p, f) => {
    p.policies = f.app.policies;
  },
  "no policy": (p) => {
    p.policies = [];
  },
  "foreign account": (p) => {
    p.policies[0].account_id = "d".repeat(32);
  },
  "additional target count": (_, f) => {
    f.policy.app_count = 3;
  },
  "different login": (_, f) => {
    f.policy.require = [];
  },
})) {
  test(`stop on ambiguous Worker inventory: ${name}`, async () => {
    const f = reconcileFixture();
    mutate(addPeer(f), f);
    const base = f.raw(f.baseline);
    const plan = await planAccess(f.env, base, base, f.request);
    assert.deepEqual(plan, { status: "STOP: ACCESS_SCOPE_OR_SCHEMA" });
    assert.ok(f.requests.every(([, method]) => method === "GET"));
  });
}

for (const [name, mutate] of Object.entries({
  "ambiguous Worker binding": (f) => {
    f.apps.push({ ...f.app, id: id(5) });
    f.info.count = f.info.total_count = f.apps.length;
  },
  "alternate self-hosted domain": (f) => {
    f.app.self_hosted_domains = ["other.example.org"];
  },
  "list and detail duration mismatch": (f) => {
    f.apps[0] = { ...f.app, session_duration: "12h" };
  },
  "list and detail option mismatch": (f) => {
    f.apps[0] = { ...f.app, tags: [] };
  },
  "unknown app field": (f) => {
    f.app.extra = true;
  },
  "unknown policy field": (f) => {
    f.policy.extra = true;
  },
  "unknown binding field": (f) => {
    f.app.policies[0].extra = true;
  },
  "inconsistent inline duration": (f) => {
    f.app.policies[0].session_duration = "12h";
  },
  "foreign binding account": (f) => {
    f.app.policies[0].account_id = "b".repeat(32);
  },
  "wrong UID": (f) => {
    f.policy.uid = id(5);
  },
  "policy approval required": (f) => {
    f.policy.approval_required = true;
  },
  "unknown connection rule": (f) => {
    f.policy.connection_rules.rdp.other = [];
  },
  "wrong login method": (f) => {
    f.policy.require[0].login_method.id = id(4);
  },
  "duplicate login method": (f) => {
    f.policy.require.push(f.policy.require[0]);
  },
  "conflicting inline filters": (f) => {
    f.app.policies[0].require = [];
  },
  "missing exclude": (f) => {
    delete f.policy.exclude;
  },
  "invalid app duration": (f) => {
    f.app.session_duration = "30m";
  },
  "invalid policy duration": (f) => {
    f.policy.session_duration = "inherit";
  },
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
  detached: (f) => {
    f.policy.app_count = 1;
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
    f.info.count = f.info.total_count = f.apps.length;
  },
  "nested path": (f) => {
    f.apps.push({
      ...f.app,
      id: id(5),
      policies: [],
      destinations: [{ type: "public", uri: `${f.expected.hostname}/admin` }],
    });
    f.info.count = f.info.total_count = f.apps.length;
  },
})) {
  test(name, async () => {
    const f = reconcileFixture();
    mutate(f);
    const base = f.raw(f.baseline);
    const result = await planAccess(f.env, base, base, f.request);
    assert.match(result.status, /^STOP:/);
    assert.ok(f.requests.every(([, method]) => method === "GET"));
  });
}

test("only the declared pair can use the policy, with matching Worker and Google evidence", async () => {
  for (const mutate of [
    (f) => {
      f.peerWorker.subdomain.enabled = false;
    },
    (f) => {
      f.peerWorker.subdomain.url =
        "https://supermarket-flyers.other.workers.dev";
    },
    (f) => {
      f.peerWorker.name = "other";
    },
    (f) => {
      f.peerWorker.id = metadata.id;
    },
    (f) => {
      f.peer.destinations[0].worker_id = "a".repeat(32);
    },
    (f) => {
      f.peer.allowed_idps = [id(4)];
    },
    (f) => {
      f.peer.auto_redirect_to_identity = false;
    },
    (f) => {
      f.peer.policies[0].id = id(6);
    },
    (f) => {
      f.peer.policies[0].precedence = 2;
    },
    (f) => {
      f.peer.policies[0].account_id = "e".repeat(32);
    },
    (f) => {
      f.peer.options_preflight_bypass = true;
    },
    (f) => {
      f.peer.policies.push({ id: id(4) });
    },
    (f) => {
      f.apps[1] = { ...f.peer, tags: [] };
    },
    (f) => {
      f.usage.apps[0].id = id(1);
    },
    (f) => {
      f.usage.apps[0].id = id(7);
    },
    (f) => {
      f.usage.apps.push({ id: id(7) });
    },
    (f) => {
      f.usage.cross_account.push({ app_count: 1 });
    },
    (f) => {
      delete f.usage.cross_account;
    },
    (f) => {
      const p = addPeer(f);
      p.destinations = [
        {
          type: "public",
          uri: `${new URL(f.peerWorker.subdomain.url).hostname}/nested`,
        },
      ];
    },
  ]) {
    const f = reconcileFixture();
    mutate(f);
    const plan = await planAccess(
      f.env,
      f.raw(f.baseline),
      f.raw(f.baseline),
      f.request,
    );
    assert.deepEqual(plan, { status: "STOP: ACCESS_SCOPE_OR_SCHEMA" });
    assert.ok(f.requests.every(([, method]) => method === "GET"));
  }
});

test("read failures stop at the failed GET without exposing API details", async () => {
  for (const failure of [
    () => ({ status: 403 }),
    () => ({
      status: 200,
      json: () => ({ success: false, errors: ["private"] }),
    }),
    () => {
      throw new Error("private");
    },
  ]) {
    const f = reconcileFixture();
    const base = f.raw(f.baseline);
    const methods = [];
    const plan = await planAccess(f.env, base, base, (url, options) => {
      methods.push(options.method);
      return methods.length === 2 ? failure() : f.request(url, options);
    });
    assert.deepEqual(plan, { status: "STOP: ACCESS_SCOPE_OR_SCHEMA" });
    assert.deepEqual(methods, ["GET", "GET"]);
  }
});

test("Worker draft omits only validated embedded policy timestamps", async () => {
  const f = reconcileFixture();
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

test("only identical declarations and the two exact live addresses pass", async () => {
  const f = reconcileFixture();
  const base = f.raw(f.baseline);
  const plan = async () =>
    (await planAccess(f.env, base, base, f.request)).status;
  f.policy.include.reverse();
  assert.equal(await plan(), "MATCH: DECLARED");
  assert.deepEqual(
    f.requests.slice(-3).map(([url]) => new URL(url).pathname),
    ["/", "/api/news", "/"],
  );
  for (const key of ["policy_hours", "app_hours"]) {
    const other = f.raw({ ...f.baseline, [key]: 23 });
    assert.equal(
      (await planAccess(f.env, base, other, f.request)).status,
      "STOP: READ_ONLY_DECLARATION",
    );
    assert.equal(
      (await planAccess(f.env, other, other, f.request)).status,
      "STOP: BASE_DRIFT",
    );
  }
  const [partner, owner] = f.policy.include;
  for (const include of [
    [owner],
    [partner],
    [owner, owner],
    [owner, partner, { email: { email: "third@example.test" } }],
    [owner, { email: { email: "Second@example.test" } }],
  ]) {
    f.policy.include = include;
    assert.match(await plan(), /^STOP:/);
  }
  assert.ok(f.requests.every(([, method]) => method === "GET"));
});

test("a missing, ambiguous or mismatched additional registration fails closed", async () => {
  for (const registration of [
    undefined,
    "{",
    "[]",
    '["second@example.test"]',
    '[["partner","demo@example.org"]]',
    '[["partner","DEMO@example.org"]]',
    '[["partner","second@example.test"],["partner","other@example.test"]]',
    '[["other","second@example.test"]]',
  ]) {
    const f = reconcileFixture();
    f.env.ACCESS_ALLOWED_EMAILS_JSON = registration;
    const base = f.raw(f.baseline);
    assert.match(
      (await planAccess(f.env, base, base, f.request)).status,
      /^STOP:/,
    );
    assert.equal(f.requests.length, 0);
  }
});

test("no push or public app can pass the read-only checks", async () => {
  const f = reconcileFixture();
  const base = f.raw(f.baseline);
  const push = { ...f.env, GITHUB_EVENT_NAME: "push" };
  assert.match(
    (await planAccess(push, base, base, f.request)).status,
    /^STOP:/,
  );
  assert.equal(f.requests.length, 0);
  for (const index of [0, 1, 2]) {
    let current = 0;
    const plan = await planAccess(f.env, base, base, (url, options) => {
      if (!options.headers && current++ === index)
        return new Response(null, { status: 200 });
      return f.request(url, options);
    });
    assert.match(plan.status, /^STOP:/);
    assert.equal(current, index + 1);
  }
});
