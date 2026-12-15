import assert from "node:assert/strict";
import test from "node:test";

import type { ProviderLoginStatus, ProviderProbe } from "../src/lib/api";
import { codexCliPathLabel, codexReadinessView } from "../src/lib/codexReadiness";
import { translate } from "../src/i18n/store";

const defaults = {
  loading: false,
  error: "",
  probeable: true,
  hostName: "Dev box",
  codexBin: "",
};

function probe(
  availability: ProviderProbe["availability"],
  loginStatus: ProviderLoginStatus | null = null,
  version: string | null = null,
  errorKind: ProviderProbe["errorKind"] = null,
): ProviderProbe {
  return {
    provider: "codex",
    availability,
    version,
    loginStatus,
    probedAt: 1,
    expiresAt: 2,
    error: null,
    errorKind,
  };
}

test("non-probeable hosts stay muted and unblocked", () => {
  const view = codexReadinessView(probe("available", "authenticated"), {
    ...defaults,
    probeable: false,
  });
  assert.equal(view.tone, "muted");
  assert.equal(view.blocked, false);
  assert.equal(view.label, "Login check unavailable");
  assert.match(view.detail, /only for local and SSH hosts/);
});

test("loading blocks until the explicit probe settles", () => {
  const view = codexReadinessView(null, { ...defaults, loading: true });
  assert.equal(view.tone, "muted");
  assert.equal(view.blocked, true);
  assert.equal(view.label, "Checking Codex CLI...");
  assert.match(view.detail, /Dev box/);
});

test("an unsettled probe for the selected Host blocks before the effect runs", () => {
  const view = codexReadinessView(null, {
    ...defaults,
    requestedHostId: "host-1",
    settledHostId: null,
  });
  assert.equal(view.tone, "muted");
  assert.equal(view.blocked, true);
  assert.equal(view.label, "Checking Codex CLI...");
});

test("a probe settled for the same Host is not reported as loading", () => {
  const view = codexReadinessView(null, {
    ...defaults,
    requestedHostId: "host-1",
    settledHostId: "host-1",
  });
  assert.equal(view.blocked, false);
  assert.equal(view.label, "Codex CLI not checked");
});

test("probe failures surface the bounded error without hard-blocking creation", () => {
  const view = codexReadinessView(null, {
    ...defaults,
    error: "probe timed out",
  });
  assert.equal(view.tone, "warn");
  assert.equal(view.blocked, false);
  assert.equal(view.label, "Readiness check failed");
  assert.match(view.detail, /probe timed out/);
  assert.match(view.detail, /A session can still be created/);
});

test("a missing probe is called out but does not hard-block creation", () => {
  const view = codexReadinessView(null, defaults);
  assert.equal(view.tone, "warn");
  assert.equal(view.blocked, false);
  assert.equal(view.label, "Codex CLI not checked");
});

test("missing CLI explains install and binary path recovery", () => {
  const withoutPath = codexReadinessView(probe("missing"), defaults);
  assert.equal(withoutPath.tone, "error");
  assert.equal(withoutPath.blocked, true);
  assert.equal(withoutPath.label, "Codex CLI not installed");
  assert.match(withoutPath.detail, /Install the CLI or set an explicit binary path/);

  const withPath = codexReadinessView(probe("missing"), {
    ...defaults,
    codexBin: "/opt/codex/bin/codex",
  });
  assert.match(withPath.detail, /\/opt\/codex\/bin\/codex/);
  assert.match(withPath.detail, /correct the binary path/);
});

test("non-executable CLI stays distinct and explains permission recovery", () => {
  const view = codexReadinessView(
    probe("missing", null, null, "cli-not-executable"),
    defaults,
  );
  assert.equal(view.tone, "error");
  assert.equal(view.blocked, true);
  assert.equal(view.label, "Codex CLI is not executable");
  assert.match(view.detail, /cannot be executed/);
  assert.match(view.detail, /permissions/);
});

test("unsupported and unknown availability cannot verify readiness", () => {
  const unsupported = codexReadinessView(probe("unsupported"), defaults);
  assert.equal(unsupported.tone, "warn");
  assert.equal(unsupported.blocked, false);
  assert.equal(unsupported.label, "Codex CLI cannot be verified");

  const unknown = codexReadinessView(probe("unknown"), defaults);
  assert.equal(unknown.tone, "warn");
  assert.equal(unknown.blocked, false);
  assert.equal(unknown.label, "Codex CLI state unknown");
});

test("authenticated CLI shows version and signed-in state without claiming usability", () => {
  const view = codexReadinessView(probe("available", "authenticated", "0.9.1"), defaults);
  assert.equal(view.tone, "ok");
  assert.equal(view.blocked, false);
  assert.equal(view.label, "Codex CLI 0.9.1 · signed in");
  assert.match(view.detail, /Login state only/);
  assert.match(view.detail, /model access and network reachability/);
  assert.match(view.detail, /when a session sends a request/);
  assert.doesNotMatch(`${view.label} ${view.detail}`, /usable/i);
});

test("authenticated CLI without a version still names signed-in state", () => {
  const view = codexReadinessView(probe("available", "authenticated"), defaults);
  assert.equal(view.label, "Codex CLI · signed in");
  assert.equal(view.blocked, false);
});

test("unauthenticated CLI warns and points at codex login without hard-blocking", () => {
  const view = codexReadinessView(probe("available", "unauthenticated"), defaults);
  assert.equal(view.tone, "warn");
  assert.equal(view.blocked, false);
  assert.equal(view.label, "Codex CLI not signed in");
  assert.match(view.detail, /codex login/);
  assert.match(view.detail, /configure an API key/);
  assert.match(view.detail, /session can still be attempted/);
});

test("unknown and null login states warn and ask for codex login status", () => {
  for (const loginStatus of ["unknown", null] as const) {
    const view = codexReadinessView(probe("available", loginStatus), defaults);
    assert.equal(view.tone, "warn");
    assert.equal(view.blocked, false);
    assert.equal(view.label, "Login state unknown");
    assert.match(view.detail, /codex login status/);
  }
});

test("SSH auth and host-key failures explain the repair path without hard-blocking", () => {
  const authRequired = codexReadinessView(
    probe("unknown", null, null, "auth-required"),
    defaults,
  );
  assert.equal(authRequired.tone, "warn");
  assert.equal(authRequired.blocked, false);
  assert.equal(authRequired.label, "SSH login required");
  assert.match(authRequired.detail, /SSH key, username, and Host settings/);

  const hostKey = codexReadinessView(probe("unknown", null, null, "host-key"), defaults);
  assert.equal(hostKey.tone, "warn");
  assert.equal(hostKey.blocked, false);
  assert.equal(hostKey.label, "SSH host key not verified");
  assert.match(hostKey.detail, /known_hosts/);
  assert.doesNotMatch(`${hostKey.label} ${hostKey.detail}`, /available/i);

  const gateway = codexReadinessView(probe("unknown", null, null, "internal"), defaults);
  assert.equal(gateway.label, "Codex CLI check failed");
  assert.match(gateway.detail, /Gateway SSH client/);
});

test("actionable SSH failures are localized in zh-CN", () => {
  const view = codexReadinessView(probe("unknown", null, null, "host-key"), {
    ...defaults,
    translate: (key, vars) => translate("zh-CN", key, vars),
  });
  assert.equal(view.label, "SSH Host 密钥未验证");
  assert.match(view.detail, /known_hosts/);
  assert.match(view.detail, /Dev box/);
});

test("only a missing CLI hard-blocks first use", () => {
  assert.equal(codexReadinessView(probe("missing"), defaults).blocked, true);
  for (const loginStatus of ["authenticated", "unauthenticated", "unknown", null] as const) {
    assert.equal(codexReadinessView(probe("available", loginStatus), defaults).blocked, false);
  }
  assert.equal(codexReadinessView(probe("unknown"), defaults).blocked, false);
  assert.equal(codexReadinessView(null, defaults).blocked, false);
  assert.equal(codexReadinessView(null, { ...defaults, loading: true }).blocked, true);
});

test("an empty SSH CLI path names the Host default, not the Gateway", () => {
  const ssh = codexCliPathLabel("", "ssh");
  assert.equal(ssh, "Path Host default CLI");
  assert.doesNotMatch(ssh, /Gateway/);
  assert.equal(codexCliPathLabel("", "local"), "Path Gateway default");
});

test("a configured CLI path wins on every Host kind", () => {
  assert.equal(
    codexCliPathLabel(" /opt/codex/bin/codex ", "ssh"),
    "Path /opt/codex/bin/codex",
  );
  assert.equal(
    codexCliPathLabel("/usr/local/bin/codex", "local"),
    "Path /usr/local/bin/codex",
  );
});
