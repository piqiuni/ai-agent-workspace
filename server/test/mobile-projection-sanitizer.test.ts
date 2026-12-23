import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeProjectionText } from "../src/mobile/protocol/projectionSanitizer.js";
import { projectionText } from "../src/mobile/protocol/sessionProjection.js";

test("projection sanitizer redacts JSON and escaped-JSON credential assignments", () => {
  const cases = [
    '{"token":"json-token-123","nested":{"api_key":"json-key-456"}}',
    '{\\"token\\":\\"escaped-token-789\\",\\"clientSecret\\":\\"escaped-secret-0\\"}',
    '{"credentials":{"refresh_token":"refresh-token-987","password":"password-654"}}',
  ];
  for (const input of cases) {
    const output = sanitizeProjectionText(input);
    assert.match(output, /\[redacted-secret\]/);
    for (const secret of [
      "json-token-123",
      "json-key-456",
      "escaped-token-789",
      "escaped-secret-0",
      "refresh-token-987",
      "password-654",
    ]) {
      assert.doesNotMatch(output, new RegExp(secret));
    }
  }
});

test("projection sanitizer redacts Markdown-styled and backtick credential assignments", () => {
  const cases = [
    "**token**: styled-secret-1",
    "`password`: styled-secret-2",
    "**api_key:** styled-secret-3",
    "token = **styled secret 4**",
    "`client_secret` = `styled-secret-5`",
  ];
  for (const input of cases) {
    const output = sanitizeProjectionText(input);
    assert.match(output, /\[redacted-secret\]/);
    assert.doesNotMatch(output, /styled-secret|styled secret/);
  }
});

test("projection sanitizer consumes Windows, UNC, mixed, and POSIX paths containing spaces", () => {
  const inputs = [
    "open C:\\Users\\Alice Smith\\Documents\\secret.txt now",
    "open C:/Users/Alice Smith/repo/secret.txt",
    "open \\\\server\\share\\My Folder\\secret.txt",
    "open C:\\Program Files (x86)\\Secret Folder\\data.txt",
    "open /Users/Alice Smith/private/notes.txt",
    "open file:///C:/Users/Alice Smith/secret.txt",
    "open /data/Alice Smith/secret.db",
    "open /projects/acme/.env",
    "open /app/config/production.yml",
    '{"path":"C:\\\\Users\\\\Alice Smith\\\\secret.txt"}',
  ];
  for (const input of inputs) {
    const output = sanitizeProjectionText(input);
    assert.match(output, /\[redacted-(?:path|url)\]/);
    assert.doesNotMatch(
      output,
      /Alice Smith|Secret Folder|data\.txt|notes\.txt|secret\.db|acme|production\.yml/,
    );
  }
});

test("projection sanitizer strips YAML block-scalar credentials without touching safe blocks", () => {
  const input = [
    "api_key: |",
    "  yaml-secret-one",
    "  yaml-secret-two",
    "password: >-",
    "  yaml-secret-three",
    'safe: |',
    '  visible text',
  ].join("\n");
  const output = sanitizeProjectionText(input);
  assert.doesNotMatch(output, /yaml-secret/);
  assert.match(output, /\[redacted-secret\]/);
  assert.match(output, /safe: \|/);
  assert.match(output, /visible text/);
});

test("projection sanitizer redacts GitHub PATs, headers, URLs, and bearer values", () => {
  const cases = [
    "github_pat_1234567890abcdefghijklmnopqrstuvwxyz",
    "Cookie: session=abc123; Path=/",
    "Authorization: Bearer bearer-secret-123",
    "https://example.com/reset?token=url-secret-123",
  ];
  for (const input of cases) {
    const output = sanitizeProjectionText(input);
    assert.doesNotMatch(
      output,
      /github_pat_|abc123|bearer-secret|url-secret/,
    );
  }
});

test("projection text stays bounded without redacting ordinary titles or API routes", () => {
  const ordinary = projectionText('{"title":"Read docs","route":"/api/v1/users"}', 240, "fallback");
  assert.equal(ordinary, '{"title":"Read docs","route":"/api/v1/users"}');
  const bounded = projectionText("x".repeat(1000), 240, "fallback");
  assert.equal(bounded.length, 240);
});
