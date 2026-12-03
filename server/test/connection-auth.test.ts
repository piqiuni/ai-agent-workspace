import assert from "node:assert/strict";
import test from "node:test";

import { StdioTransport } from "../src/rpc/transport.js";
import {
  SSH_AUTH_FAILURE_MESSAGE,
  SSH_HOST_KEY_FAILURE_MESSAGE,
  classifySshFailure,
  classifySshStderr,
} from "../src/sshFailure.js";
import {
  WEBSOCKET_AUTH_FAILURE_MESSAGE,
  classifyWebSocketFailure,
} from "../src/webSocketFailure.js";

test("stable OpenSSH authentication failures map to one sanitized message", () => {
  const authFixtures = [
    "ubuntu@fixture: Permission denied (publickey).",
    "Permission denied, please try again.",
    "Received disconnect: Too many authentication failures",
    "No more authentication methods to try.",
    "Authentication failed.",
  ];
  for (const text of authFixtures) {
    assert.equal(classifySshFailure(text), "auth-required");
    assert.equal(classifySshStderr(text), SSH_AUTH_FAILURE_MESSAGE);
  }

  for (const text of [
    "Host key verification failed.",
    "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!",
    "Host key for fixture.example has changed and you have requested strict checking.",
    "No ED25519 host key is known for fixture.example and you have requested strict checking.",
  ]) {
    assert.equal(classifySshFailure(text), "host-key");
    assert.equal(classifySshStderr(text), SSH_HOST_KEY_FAILURE_MESSAGE);
  }

  assert.equal(classifySshFailure("ssh: connect to host fixture port 22: Connection refused"), null);
  assert.equal(classifySshFailure("ssh: Could not resolve hostname fixture: Name or service not known"), null);
  assert.equal(classifySshFailure("ssh: connect to host fixture port 22: Connection timed out"), null);
  assert.equal(classifySshStderr("ssh: connect to host fixture port 22: Connection refused"), null);
  assert.equal(classifySshStderr("Permission denied"), null);
});

test("SSH classification strips ANSI and bounds untrusted stderr", () => {
  const huge = `${"noise ".repeat(4_000)}\u001b[31mfixture-user@fixture-host: Permission denied (publickey,password).\u001b[0m`;
  assert.equal(classifySshFailure(huge), "auth-required");
  assert.equal(classifySshStderr(huge), SSH_AUTH_FAILURE_MESSAGE);
  assert.equal(classifySshStderr(huge)?.includes("fixture-user"), false);
  assert.equal(classifySshStderr(huge)?.includes("publickey"), false);

  const hostKeyTail = `${"noise\n".repeat(4_000)}Host key verification failed.`;
  assert.equal(classifySshFailure(hostKeyTail), "host-key");
});

test("SSH stderr is used only for classification and never surfaced", async () => {
  for (const [fixture, expected] of [
    ["Permission denied (publickey,password).", SSH_AUTH_FAILURE_MESSAGE],
    ["Host key verification failed.", SSH_HOST_KEY_FAILURE_MESSAGE],
  ] as const) {
    const transport = new StdioTransport({
      command: process.execPath,
      args: [
        "-e",
        `process.stderr.write(${JSON.stringify(fixture + "\n")}); process.exit(255)`,
      ],
      classifyFailure: classifySshStderr,
    });
    const error = await new Promise<Error | undefined>((resolve) => {
      transport.setHandlers({ onClose: resolve });
    });

    assert.equal(error?.message, expected);
    assert.equal(String(error?.message).includes("Permission denied"), false);
    assert.equal(String(error?.message).includes("publickey"), false);
    assert.equal(String(error?.message).includes("Host key verification"), false);
  }
});

test("WS authentication classification accepts only an explicit 401", () => {
  assert.equal(
    classifyWebSocketFailure("Unexpected server response: 401"),
    WEBSOCKET_AUTH_FAILURE_MESSAGE,
  );
  assert.equal(
    classifyWebSocketFailure("HTTP 401 Authentication Required"),
    WEBSOCKET_AUTH_FAILURE_MESSAGE,
  );
  assert.equal(classifyWebSocketFailure("Unexpected server response: 403"), null);
  assert.equal(classifyWebSocketFailure("Unexpected server response: 500"), null);
  assert.equal(classifyWebSocketFailure("ECONNREFUSED"), null);
  assert.equal(classifyWebSocketFailure(null), null);
});
