import assert from "node:assert/strict";
import test from "node:test";

import { StdioTransport } from "../src/rpc/transport.js";
import { SSH_AUTH_FAILURE_MESSAGE, classifySshStderr } from "../src/sshFailure.js";
import {
  WEBSOCKET_AUTH_FAILURE_MESSAGE,
  classifyWebSocketFailure,
} from "../src/webSocketFailure.js";

test("stable OpenSSH authentication failures map to one sanitized message", () => {
  for (const text of [
    "ubuntu@fixture: Permission denied (publickey).",
    "Permission denied, please try again.",
    "Received disconnect: Too many authentication failures",
    "No more authentication methods to try.",
    "Authentication failed.",
  ]) {
    assert.equal(classifySshStderr(text), SSH_AUTH_FAILURE_MESSAGE);
  }

  assert.equal(classifySshStderr("ssh: connect to host fixture port 22: Connection refused"), null);
  assert.equal(classifySshStderr("Host key verification failed."), null);
  assert.equal(classifySshStderr("Permission denied"), null);
});

test("SSH stderr is used only for classification and never surfaced", async () => {
  const transport = new StdioTransport({
    command: process.execPath,
    args: [
      "-e",
      "process.stderr.write('Permission denied (publickey,password).\\n'); process.exit(255)",
    ],
    classifyFailure: classifySshStderr,
  });
  const error = await new Promise<Error | undefined>((resolve) => {
    transport.setHandlers({ onClose: resolve });
  });

  assert.equal(error?.message, SSH_AUTH_FAILURE_MESSAGE);
  assert.equal(String(error?.message).includes("Permission denied"), false);
  assert.equal(String(error?.message).includes("publickey"), false);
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
