import assert from "node:assert/strict";
import test from "node:test";
import { initKernel } from "../src/index.ts";

const kernel = await initKernel();

function validate(input) {
  return kernel.validateFlow({
    schema: "archway.flows.definition.v1",
    slug: "read-orders",
    title: "Read orders",
    tenant: { connectProfileSlug: "shop" },
    trigger: { type: "manual", id: "start" },
    nodes: [{ id: "a", type: "noop" }, { id: "b", type: "noop", input }],
    edges: [{ from: "start", to: "a", port: "out" }, { from: "a", to: "b", port: "out" }],
  });
}

function rejects(input, code = "RAW_SECRET") {
  const report = validate(input);
  assert.equal(report.valid, false);
  assert.deepEqual(report.errors.map(error => error.code), [code]);
}

test("secret scanning respects token boundaries, identifier paths and prose", () => {
  const identifiers = [
    "klaviyo_createEvent", "risk_test_rule", "mask_live_data", "steps.keyJson.output",
    "trigger.properties.surveyJson.score", "sk-learn-pipeline-v2", "Bearer token",
    "Basic authentication.", "-----BEGIN CERTIFICATE-----", "https://host/path:user@example.com",
    "https://host:a?b@host", "postgres://host:a#b@host", "https://host:a b@host",
    "eyJabcdef.abc.def", "eyJ-".repeat(10_000),
  ];
  assert.equal(validate(identifiers).valid, true);
  for (const [prefix, min] of [
    ["sk_live_", 16], ["pk_test_", 16], ["rk_live_", 16], ["aw_test_", 16],
    ["al_live_", 16], ["arch_sk_", 16], ["sk-proj-", 20], ["sk-svcacct-", 20],
    ["sk-ant-api03-", 20], ["shpca_", 16], ["klaviyo_", 24], ["klaviyo_pk_", 16],
    ["whsec_", 16], ["ctk_", 16], ["mcp_", 20], ["xoxs-", 16], ["ghu_", 20],
    ["github_pat_", 22], ["AKIA", 16], ["ASIA", 16], ["AIza", 35],
  ]) {
    const value = prefix + "A".repeat(min);
    rejects({ [value]: true });
    rejects(["(" + value + ")"]);
    assert.equal(validate([value.slice(0, -1), "_" + value]).valid, true, prefix);
    if (["AKIA", "ASIA", "AIza", "mcp_", "klaviyo_", "xoxs-"].includes(prefix)) {
      assert.equal(validate(value + "_").valid, true, prefix);
    }
  }
});

test("embedded credentials and private key headers fail before IR validation", () => {
  for (const value of [
    "war_v1.123456.123456", "eyJ123456.123456.123456", "eyJ12345678.12345678",
    "HTTPS://HOOKS.SLACK.COM/services/T01/B23/abc", "-----bEgIn   PGP PRIVATE\tKEY BLOCK-----",
    "-----BEGIN RSA PRIVATE KEY-----", "hTTps://user:pass@host", "POSTGRESQL://u:p:w@host",
    "Bearer abcdef12", "basic aWQ6cHc=", "Basic dXNlcjpwYXNz", "Bearer AbcDEfghijkLmNop",
    "authorization = BeArEr x", "Authorization: Basic y",
  ]) {
    rejects({ label: value });
    assert.equal(JSON.stringify(validate({ [value]: true })).includes(value), false);
  }
});

test("sensitive keys permit dynamic reads and references, reject literals in arrays and calls", () => {
  for (const key of [
    "Authorization", "Db_password", "passwd", "Pass-Phrase", "clientSecret",
    "access_token", "X-API_KEY", "SSH_privateKey", "Set-Cookie",
  ]) {
    rejects({ [key]: "short" });
    rejects({ [key]: [null, ["short"]] });
    for (const source of [
      "abc", "'literal'", "concat(Bearer , steps.a.output)",
      "concat('Bearer ', steps.a.output)", "coalesce(steps.a.output.token, 42)",
    ]) {
      rejects({ [key]: { $expr: source } });
    }
    assert.equal(validate({ [key]: [
      { $secretRef: "connect:shop/primary" }, { $expr: "steps.a.output.token" },
      { $expr: "coalesce(trigger.key, vars.fallback)" }, null, false,
    ] }).valid, true, key);
  }
  assert.equal(validate({ webhookSecretRef: "order", secretRef: "primary" }).valid, true);
  for (const source of [
    "concat(sk_live_, 1234567890abcdef)", "concat('sk_', 'live_', '1234567890abcdef')",
    "concat(trigger.id, concat('sk_', 'live_'), '1234567890abcdef')",
    "'sk_live_' + '1234567890abcdef'", "sk_live_ + 1234567890abcdef",
  ]) {
    rejects({ note: { $expr: source } });
  }
});

test("secret references allow portable names only, including nested sensitive fields", () => {
  for (const ref of [
    "env:X", "env:0name", "secret:foo..bar", "vault:foo%2fbar", "connect:foo\\bar",
    "custody:/path", "env:AKIAIOSFODNN7EXAMPLE", "secret:sk_live_1234567890abcdef",
    "vault:shop/sk_test_1234567890abcdef", "env:" + "A".repeat(162),
  ]) {
    rejects({ password: { $secretRef: ref } }, "INVALID_SECRET_REF");
  }
  rejects({ $secretRef: "env:OK", extra: 1 }, "INVALID_SECRET_REF");
  for (const scheme of ["custody", "connect", "vault", "secret", "env"]) {
    assert.equal(validate({ password: { $secretRef: scheme + ":foo_1/orders.test-key" } }).valid, true);
  }
  assert.equal(validate({ $secretRef: "env:" + "A".repeat(161) }).valid, true);
});
