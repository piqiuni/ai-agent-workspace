import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import test from "node:test";
import type { PluginManifestSummary } from "../src/plugins/types.js";
import {
  MOBILE_TEMPLATES_MAX_CONTROL_BYTES,
  MOBILE_TEMPLATES_MAX_ITEMS,
  MobileTemplatesProjectionError,
  projectMobileTemplates,
  sanitizeMobileTemplateText,
} from "../src/mobile/templates/index.js";

function makePlugin(
  overrides: Partial<PluginManifestSummary> = {},
): PluginManifestSummary {
  return {
    schemaVersion: "sovrel-plugin-v2",
    id: "team-helper",
    namespace: "team-helper",
    version: "1.0.0",
    displayName: "Team Helper Secret Display Name",
    description: "Internal plugin description",
    entrySlot: "extensions",
    capabilities: ["readonly-panel", "prompt-templates"],
    panelSummary: "Internal panel summary",
    externalUrl: "https://internal.example.invalid/runbook",
    externalLabel: "Runbook",
    quickAction: "open-settings",
    quickActionLabel: "Settings",
    promptTemplates: [
      {
        id: "review-diff",
        title: "Review diff",
        description: "Check regressions",
        category: "Review",
        prompt: "Review the diff carefully.",
        targetProvider: "any",
      },
    ],
    workflowPresets: [
      {
        id: "wf-1",
        title: "Secret Workflow",
        description: "Should not leak",
        role: "reviewer",
        instructions: "Secret workflow instructions",
        suggestedChecks: ["npm test"],
      },
    ],
    statusWidgets: [
      {
        id: "sw-1",
        title: "Secret Widget",
        source: "host-health",
        subtitle: "Should not leak",
      },
    ],
    links: [
      {
        label: "Internal Link",
        url: "https://internal.example.invalid/docs",
        description: "Should not leak",
      },
    ],
    requires: null,
    permissions: ["project.page.read"],
    projectPages: [],
    taskFields: [],
    artifactTypes: [],
    projectQuickActions: [],
    dirName: "C:\\Secret\\Plugins\\team-helper",
    ...overrides,
  };
}

function expectedOpaqueId(pluginId: string, templateId: string): string {
  return `tpl-${createHash("sha256")
    .update("sovrel-mobile-template-id-v1\0", "utf8")
    .update(pluginId, "utf8")
    .update("\0", "utf8")
    .update(templateId, "utf8")
    .digest("hex")
    .slice(0, 16)}`;
}

test("projects only enabled plugins declaring prompt-templates with strict 6-field output", () => {
  const enabled = makePlugin({ id: "alpha-plugin" });
  const disabled = makePlugin({
    id: "beta-plugin",
    promptTemplates: [
      {
        id: "hidden",
        title: "Disabled Template",
        description: null,
        category: null,
        prompt: "Must not appear.",
        targetProvider: "codex",
      },
    ],
  });
  const missingCap = makePlugin({
    id: "gamma-plugin",
    capabilities: ["readonly-panel"],
    promptTemplates: [
      {
        id: "undeclared",
        title: "Undeclared Template",
        description: null,
        category: null,
        prompt: "Must not appear.",
        targetProvider: "agy",
      },
    ],
  });

  const result = projectMobileTemplates([enabled, disabled, missingCap], {
    "beta-plugin": false,
  });

  assert.equal(result.truncated, false);
  assert.equal(result.templates.length, 1);
  const template = result.templates[0]!;
  assert.deepEqual(Object.keys(template).sort(), [
    "category",
    "description",
    "id",
    "prompt",
    "targetProvider",
    "title",
  ]);
  assert.equal(template.id, expectedOpaqueId("alpha-plugin", "review-diff"));
  assert.match(template.id, /^tpl-[0-9a-f]{16}$/);

  const serialized = JSON.stringify(result);
  for (const forbidden of [
    "alpha-plugin",
    "beta-plugin",
    "gamma-plugin",
    "review-diff",
    "Team Helper Secret Display Name",
    "Internal plugin description",
    "Internal panel summary",
    "internal.example.invalid",
    "Secret Workflow",
    "Secret Widget",
    "project.page.read",
    "C:\\\\Secret",
    "Disabled Template",
    "Undeclared Template",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
});

test("uses deterministic collision-free opaque IDs across plugins sharing template IDs", () => {
  const first = makePlugin({
    id: "plugin-one",
    promptTemplates: [
      {
        id: "same-id",
        title: "B Title",
        description: null,
        category: null,
        prompt: "Prompt from one",
        targetProvider: "codex",
      },
    ],
  });
  const second = makePlugin({
    id: "plugin-two",
    promptTemplates: [
      {
        id: "same-id",
        title: "a title",
        description: null,
        category: null,
        prompt: "Prompt from two",
        targetProvider: "agy",
      },
    ],
  });

  const result = projectMobileTemplates([first, second], {});
  assert.equal(result.templates.length, 2);
  assert.deepEqual(
    result.templates.map((entry) => entry.title),
    ["a title", "B Title"],
  );
  assert.equal(result.templates[0]!.id, expectedOpaqueId("plugin-two", "same-id"));
  assert.equal(result.templates[1]!.id, expectedOpaqueId("plugin-one", "same-id"));
  assert.notEqual(result.templates[0]!.id, result.templates[1]!.id);
});

test("normalizes claude-code to claude and skips unknown providers or invalid templates fail-closed", () => {
  const plugin = makePlugin({
    id: "provider-test",
    promptTemplates: [
      {
        id: "claude-legacy",
        title: "Legacy Claude",
        description: null,
        category: null,
        prompt: "Run review.",
        targetProvider: "claude-code" as never,
      },
      {
        id: "bad-provider",
        title: "Bad Provider",
        description: null,
        category: null,
        prompt: "Should be skipped.",
        targetProvider: "openai-raw" as never,
      },
      {
        id: "empty-after-ctrl",
        title: "\u0000\u0007\u001b",
        description: null,
        category: null,
        prompt: "Should be skipped.",
        targetProvider: "any",
      },
      {
        id: "overlong-title",
        title: "x".repeat(161),
        description: null,
        category: null,
        prompt: "Should be skipped.",
        targetProvider: "any",
      },
      {
        id: "duplicate",
        title: "Keep First",
        description: null,
        category: null,
        prompt: "First prompt",
        targetProvider: "codex",
      },
      {
        id: "duplicate",
        title: "Drop Second",
        description: null,
        category: null,
        prompt: "Second prompt",
        targetProvider: "codex",
      },
    ],
  });

  const result = projectMobileTemplates([plugin], {});
  assert.deepEqual(
    result.templates.map((entry) => ({
      title: entry.title,
      targetProvider: entry.targetProvider,
    })),
    [
      { title: "Keep First", targetProvider: "codex" },
      { title: "Legacy Claude", targetProvider: "claude" },
    ],
  );
});

test("sanitizes secrets, tokens, YAML/JSON credentials, cookies, paths, and controls idempotently", () => {
  const syntheticSk = ["sk", "synthetic123456"].join("-");
  const syntheticPk = ["pk", "synthetic123456"].join("-");
  const syntheticRk = ["rk", "synthetic123456"].join("-");
  const syntheticGhp = ["ghp", "1234567890ab"].join("_");
  const syntheticGhPat = ["github_pat", "1234567890ab"].join("_");
  const syntheticAkia = "AKIA1234567890ABCDEF";
  const syntheticSlack = ["xoxb", "1234567890ab"].join("-");
  const syntheticJwt = "eyJabcdefgh.eyJabcdefgh.abcdefghijkl";
  const syntheticAiza = "AIza1234567890abcdef1234";
  const syntheticYa29 = "ya29.1234567890abcdef_1234";
  const syntheticGlpat = ["glpat", "1234567890ab"].join("-");
  const syntheticNpm = ["npm", "1234567890ab"].join("_");
  const syntheticHf = ["hf", "1234567890ab"].join("_");

  const rawPrompt = [
    "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    "Authorization: Bearer synthetic-bearer-token",
    "Cookie: session=abc123",
    "ch_session=xyz789",
    `tokens: ${syntheticSk} ${syntheticPk} ${syntheticRk} ${syntheticGhp} ${syntheticGhPat}`,
    `more: ${syntheticAkia} ${syntheticSlack} ${syntheticJwt}`,
    `cloud: ${syntheticAiza} ${syntheticYa29} ${syntheticGlpat} ${syntheticNpm} ${syntheticHf}`,
    '{"password":"secret-json-value","nested":"{\\"api_key\\":\\"nested-secret\\"}"}',
    "SECRET_KEY: !!str &ref |\n  yaml-block-secret\nnext: ok",
    "file:///workspace/secret.txt",
    "C:\\Users\\Alice\\.ssh\\id_rsa",
    "\\\\server\\share\\secret.txt",
    "~alice/.aws/credentials",
    "/workspace/.env",
    "/projects/demo/.git/config",
    "/app/secrets.json",
    "GET /app/health",
    "clean text\u0000\u0007\u007f\u0085",
  ].join("\n");

  const result = projectMobileTemplates(
    [
      makePlugin({
        promptTemplates: [
          {
            id: "sanitize-all",
            title: "Check /workspace/repo\u0000",
            description: "Inspect C:\\Users\\Alice\\file.txt",
            category: "Security",
            prompt: rawPrompt,
            targetProvider: "any",
          },
        ],
      }),
    ],
    {},
  );

  assert.equal(result.templates.length, 1);
  const template = result.templates[0]!;
  for (const secret of [
    "PRIVATE KEY",
    "synthetic-bearer-token",
    "session=abc123",
    "xyz789",
    syntheticSk,
    syntheticPk,
    syntheticRk,
    syntheticGhp,
    syntheticGhPat,
    syntheticAkia,
    syntheticSlack,
    syntheticJwt,
    syntheticAiza,
    syntheticYa29,
    syntheticGlpat,
    syntheticNpm,
    syntheticHf,
    "secret-json-value",
    "nested-secret",
    "yaml-block-secret",
    "file:///workspace",
    "Alice",
    "id_rsa",
    "\\\\server\\share",
    ".aws/credentials",
    "/workspace/.env",
    ".git/config",
    "/app/secrets.json",
    "\u0000",
    "\u0007",
    "\u007f",
    "\u0085",
  ]) {
    assert.equal(template.prompt.includes(secret), false, `leaked ${secret}`);
    assert.equal(template.title.includes(secret), false, `title leaked ${secret}`);
    assert.equal(
      (template.description ?? "").includes(secret),
      false,
      `description leaked ${secret}`,
    );
  }
  assert.match(template.prompt, /GET \/app\/health/);
  assert.equal(sanitizeMobileTemplateText(template.prompt), template.prompt);
  assert.equal(sanitizeMobileTemplateText(template.title), template.title);
  assert.equal(
    sanitizeMobileTemplateText(template.description ?? ""),
    template.description ?? "",
  );
});

test("skips lone UTF-16 surrogates while preserving valid emoji surrogate pairs", () => {
  const plugin = makePlugin({
    id: "surrogate-test",
    promptTemplates: [
      {
        id: "bad-title",
        title: "Hi \ud800 there",
        description: null,
        category: null,
        prompt: "Valid prompt.",
        targetProvider: "any",
      },
      {
        id: "bad-desc",
        title: "Valid title",
        description: "Oops \udc00 tail",
        category: null,
        prompt: "Valid prompt.",
        targetProvider: "any",
      },
      {
        id: "bad-category",
        title: "Valid title 2",
        description: null,
        category: "Cat\ud83d",
        prompt: "Valid prompt.",
        targetProvider: "any",
      },
      {
        id: "bad-prompt",
        title: "Valid title 3",
        description: null,
        category: null,
        prompt: "Broken \ud800\ud83d\ude00 pair",
        targetProvider: "any",
      },
      {
        id: "good-emoji",
        title: "Ship check 🚀",
        description: "Confirm tests pass ✅",
        category: "Release",
        prompt: "Summarize changes cleanly 🎯.",
        targetProvider: "codex",
      },
    ],
  });

  const result = projectMobileTemplates([plugin], {});
  assert.equal(result.truncated, false);
  assert.equal(result.templates.length, 1);
  assert.equal(result.templates[0]?.title, "Ship check 🚀");
  assert.equal(result.templates[0]?.description, "Confirm tests pass ✅");
  assert.equal(result.templates[0]?.prompt, "Summarize changes cleanly 🎯.");
});

test("two-pass sanitization blocks control, zero-width, bidi, and split-token bypasses idempotently", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["foo\u0000Bearer secret", "fooBearer [redacted-secret]"],
    ["foo\u0000sk-1234567890", "foo[redacted-secret]"],
    ["foo\u0000/etc/passwd", "foo[redacted-path]"],
    ["foo\u0000AKIA1234567890ABCDEF", "foo[redacted-secret]"],
    ["foo\u0000github_pat_1234567890", "foo[redacted-secret]"],
    ["sk-\u00001234567890", "[redacted-secret]"],
    ["/et\u0000c/passwd", "[redacted-path]"],
    ["api\u0000key: mysecret", "apikey: [redacted-secret]"],
    ["api\u200bkey: mysecret123", "apikey: [redacted-secret]"],
    ["foo\u202e/etc/passwd", "foo[redacted-path]"],
    ["foo\u2066sk-1234567890", "foo[redacted-secret]"],
    ["foo\ufeffBearer secret", "fooBearer [redacted-secret]"],
    ["line1\u2028line2\u2029line3", "line1\nline2\nline3"],
  ];
  for (const [input, expected] of cases) {
    const out = sanitizeMobileTemplateText(input);
    assert.equal(out, expected, `unexpected sanitization for ${JSON.stringify(input)}`);
    assert.equal(sanitizeMobileTemplateText(out), out, `not idempotent for ${JSON.stringify(input)}`);
  }
});

test("sanitizer handles pathological inputs in bounded linear time", () => {
  for (const [name, input] of [
    ["openBraces", "{".repeat(20_000)],
    ["openBrackets", "[".repeat(20_000)],
    ["longSk", `sk-${"a".repeat(20_000)}`],
    ["longBearer", `Bearer ${"b".repeat(20_000)}`],
    ["guillemets", "\u00ab".repeat(40_000)],
    ["guillemetsSlash", "\u00ab/".repeat(20_000)],
    ["dotsToken", `${"a.".repeat(20_000)}token=x`],
    ["dotsSafe", `${"a.".repeat(20_000)}safe`],
    ["escapedQuotes", `{${'\\"'.repeat(20_000)}}`],
    ["manyOpenBracesEsc", `${"{".repeat(2_000)}${'\\"'.repeat(2_000)}${"}".repeat(2_000)}`],
  ] as const) {
    const started = performance.now();
    const output = sanitizeMobileTemplateText(input);
    const elapsed = performance.now() - started;
    assert.ok(output.length > 0, name);
    assert.ok(elapsed < 500, `${name} took ${elapsed.toFixed(1)}ms`);
  }
});

test("sanitizer redacts nested escaped JSON containers and handles 38k nested [ + \\\" in under 150ms", () => {
  const syntheticSk = ["sk", "test1234567890"].join("-");
  const syntheticPw = "arbitraryPasswordValue";
  const syntheticHunter = "hunter2unique";
  const syntheticBraceSecret = "mySecretPassword123";
  for (const [input, secret] of [
    [`[[[{"apiKey":\\"${syntheticSk}\\"}]]]`, syntheticSk],
    [`[[junk{"apiKey":\\"${syntheticSk}\\"}]]`, syntheticSk],
    [`[[[{\\"token\\":\\"${syntheticSk}\\"}]]]`, syntheticSk],
    [`[[junk{\\"token\\":\\"${syntheticSk}\\"}]]`, syntheticSk],
    [`[[[{"apiKey":\\"${syntheticPw}\\"}]]]`, syntheticPw],
    [`[[junk{"apiKey":\\"${syntheticPw}\\"}]]`, syntheticPw],
    [`{"msg":"{\\"token\\":\\"{mySecret\\"}"}`, "mySecret"],
    [`{"token":"{${syntheticBraceSecret}"}`, syntheticBraceSecret],
    [
      JSON.stringify(JSON.stringify({ a: 'a"b', apiKey: syntheticHunter })).slice(1, -1),
      syntheticHunter,
    ],
    [
      JSON.stringify(JSON.stringify({ a: "a\\", apiKey: syntheticHunter })).slice(1, -1),
      syntheticHunter,
    ],
    [
      JSON.stringify(JSON.stringify({ a: 'a\\"', apiKey: syntheticHunter })).slice(1, -1),
      syntheticHunter,
    ],
  ] as const) {
    const out = sanitizeMobileTemplateText(input);
    assert.equal(out.includes(secret), false, `leaked secret for ${input}`);
    assert.equal(out.includes("[redacted-secret]"), true, `missing redaction for ${input}`);
    assert.equal(sanitizeMobileTemplateText(out), out, `not idempotent for ${input}`);
  }

  for (const depth of [60, 61, 62, 63, 100]) {
    const escapedInput = `${"[".repeat(depth)}{\\"token\\":\\"${syntheticPw}\\"}${"]".repeat(depth)}`;
    const escapedOut = sanitizeMobileTemplateText(escapedInput);
    assert.equal(escapedOut.includes(syntheticPw), false, `leaked escaped secret at depth ${depth}`);
    assert.equal(escapedOut.includes("[redacted-secret]"), true, `missing redaction at depth ${depth}`);
    assert.equal(sanitizeMobileTemplateText(escapedOut), escapedOut, `not idempotent at depth ${depth}`);

    const bareInput = `${"[".repeat(depth)}{"token":"${syntheticPw}"}${"]".repeat(depth)}`;
    const bareOut = sanitizeMobileTemplateText(bareInput);
    assert.equal(bareOut.includes(syntheticPw), false, `leaked bare secret at depth ${depth}`);
    assert.equal(bareOut.includes("[redacted-secret]"), true, `missing bare redaction at depth ${depth}`);
    assert.equal(sanitizeMobileTemplateText(bareOut), bareOut, `not idempotent bare at depth ${depth}`);
  }

  for (const [name, input, forbidden] of [
    ["nestedBracketsEscQuote38k", `${"[".repeat(18_999)}\\"${"]".repeat(18_999)}`, null],
    ["nestedBracketsManyEsc38k", `${"[".repeat(12_000)}${'\\"'.repeat(1_000)}${"]".repeat(12_000)}`, null],
    ["nestedBracketsDepth60BigStr", `${"[".repeat(60)}\\"${"a".repeat(37_870)}\\"x${"]".repeat(60)}`, null],
    ["nestedBracketsEscJson38k", `${"[".repeat(18_980)}{\\"apiKey\\":\\"${syntheticSk}\\"}${"]".repeat(18_980)}`, syntheticSk],
    ["nestedBracketsEscPw38k", `${"[".repeat(18_970)}{\\"token\\":\\"${syntheticPw}\\"}${"]".repeat(18_970)}`, syntheticPw],
  ] as const) {
    const started = performance.now();
    const out = sanitizeMobileTemplateText(input);
    const elapsed = performance.now() - started;
    assert.ok(out.length > 0, name);
    if (forbidden) {
      assert.equal(out.includes(forbidden), false, `${name} leaked ${forbidden}`);
      assert.equal(out.includes("[redacted-secret]"), true, `${name} missing redaction`);
    }
    assert.ok(elapsed < 150, `${name} took ${elapsed.toFixed(1)}ms`);
  }
});

test("caps at 200 items and trims full response envelope to 64 KiB with truncated: true", () => {
  const manyPlugins = Array.from({ length: 14 }, (_, pIdx) =>
    makePlugin({
      id: `plugin-${pIdx}`,
      promptTemplates: Array.from({ length: 16 }, (__, tIdx) => ({
        id: `tpl-${tIdx}`,
        title: `Template ${String(pIdx).padStart(2, "0")}-${String(tIdx).padStart(2, "0")}`,
        description: "Compact description",
        category: "Batch",
        prompt: "Concise review prompt.",
        targetProvider: "any",
      })),
    }),
  );

  const itemCapped = projectMobileTemplates(manyPlugins, {});
  assert.equal(itemCapped.truncated, true);
  assert.equal(itemCapped.templates.length, MOBILE_TEMPLATES_MAX_ITEMS);

  const largePlugins = Array.from({ length: 10 }, (_, idx) =>
    makePlugin({
      id: `large-${idx}`,
      promptTemplates: [
        {
          id: "big",
          title: `Large ${idx}`,
          description: "Large body",
          category: "Stress",
          prompt: "A".repeat(12_000),
          targetProvider: "codex",
        },
      ],
    }),
  );
  const requestId = "r".repeat(160);
  const byteCapped = projectMobileTemplates(largePlugins, {}, { requestId });
  assert.equal(byteCapped.truncated, true);
  assert.ok(byteCapped.templates.length > 0);
  assert.ok(byteCapped.templates.length < 10);
  const envelopeSize = Buffer.byteLength(
    JSON.stringify({
      v: 1,
      type: "response",
      replyTo: requestId,
      ok: true,
      result: byteCapped,
    }),
    "utf8",
  );
  assert.ok(envelopeSize <= MOBILE_TEMPLATES_MAX_CONTROL_BYTES);

  assert.throws(
    () => projectMobileTemplates(largePlugins, {}, { maxControlBytes: 16 }),
    (error: unknown) => error instanceof MobileTemplatesProjectionError,
  );
});
