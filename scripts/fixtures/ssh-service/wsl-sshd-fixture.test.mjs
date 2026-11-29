import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  buildWslFixtureSshArgs,
  buildWslSshdConfig,
  normalizePermitOpen,
} from "./wsl-sshd-fixture.mjs";

const root = path.resolve("C:\\Temp\\aiaw-wsl-sshd-0123456789abcdef");
const state = {
  emptySshConfigPath: path.join(root, "empty_ssh_config"),
  knownHostsPath: path.join(root, "known_hosts"),
  privateKeyPath: path.join(root, "id_ed25519"),
  port: 22222,
  sshUser: "aiaw-test",
};

test("fixture SSH arguments pin an empty config and explicit local credentials", () => {
  const args = buildWslFixtureSshArgs(state, "printf ok");
  assert.equal(args[0], "-F");
  assert.equal(args[1], state.emptySshConfigPath);
  assert.equal(args.filter((arg) => arg === "-F").length, 1);
  assert.ok(args.includes(`UserKnownHostsFile=${state.knownHostsPath}`));
  assert.ok(args.includes(`GlobalKnownHostsFile=${state.emptySshConfigPath}`));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes("IdentitiesOnly=yes"));
  assert.ok(args.includes("IdentityAgent=none"));
  assert.ok(args.includes("PreferredAuthentications=publickey"));
  assert.ok(args.includes("aiaw-test@127.0.0.1"));
});

test("fixture SSH arguments reject relative credential paths", () => {
  assert.throws(
    () => buildWslFixtureSshArgs({ ...state, emptySshConfigPath: "empty_ssh_config" }),
    /empty SSH config path must be absolute/,
  );
  assert.throws(
    () => buildWslFixtureSshArgs({ ...state, knownHostsPath: "known_hosts" }),
    /known_hosts path must be absolute/,
  );
  assert.throws(
    () => buildWslFixtureSshArgs({ ...state, privateKeyPath: "id_ed25519" }),
    /private key path must be absolute/,
  );
});

test("sshd config only permits forwarding when explicitly enabled", () => {
  const base = {
    port: 22222,
    remoteRoot: "/tmp/aiaw-wsl-sshd-0123456789abcdef",
    sshUser: "aiaw-test",
  };
  const off = buildWslSshdConfig({ ...base, allowTcpForwarding: false });
  assert.match(off, /^AllowTcpForwarding no$/m);
  assert.doesNotMatch(off, /^PermitOpen /m);

  const on = buildWslSshdConfig({
    ...base,
    allowTcpForwarding: true,
    permitOpen: ["127.0.0.1:4321", "[::1]:*"],
  });
  assert.match(on, /^AllowTcpForwarding yes$/m);
  assert.match(on, /^PermitOpen 127\.0\.0\.1:4321$/m);
  assert.match(on, /^PermitOpen \[::1\]:\*$/m);

  const unrestricted = buildWslSshdConfig({ ...base, allowTcpForwarding: true });
  assert.match(unrestricted, /^PermitOpen 127\.0\.0\.1:\*$/m);
});

test("PermitOpen entries reject injection, whitespace and invalid ports", () => {
  assert.deepEqual(normalizePermitOpen(undefined), []);
  assert.deepEqual(normalizePermitOpen([" 127.0.0.1:* "]), ["127.0.0.1:*"]);
  assert.throws(
    () => normalizePermitOpen(["127.0.0.1:1\nPermitRootLogin yes"]),
    /permitOpen entry must be host:port/,
  );
  assert.throws(() => normalizePermitOpen(["127.0.0.1:1 127.0.0.1:2"]), /host:port/);
  assert.throws(() => normalizePermitOpen(["127.0.0.1:0"]), /port is out of range/);
  assert.throws(() => normalizePermitOpen(["127.0.0.1:65536"]), /port is out of range/);
  assert.throws(() => normalizePermitOpen("127.0.0.1:1"), /must be an array/);
});
