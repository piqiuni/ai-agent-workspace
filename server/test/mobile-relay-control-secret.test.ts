import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadMobileRelayControlSecret,
  validateControlSecretFileMetadata,
  validateWindowsControlSecretAclSddl,
} from "../src/mobile/relay/controlAuth.js";

const SECRET = "relay-control-secret-for-tests-0123456789";
const USER_SID = "S-1-5-21-1-2-3-1000";

function protectFile(file: string): void {
  if (process.platform !== "win32") {
    chmodSync(file, 0o600);
    return;
  }
  const script =
    "$ErrorActionPreference='Stop';" +
    "$p=$env:SOVREL_TEST_SECRET_PATH;" +
    "$acl=New-Object System.Security.AccessControl.FileSecurity;" +
    "$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;" +
    "$acl.SetOwner($sid);" +
    "$acl.SetAccessRuleProtection($true,$false);" +
    "$rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','Allow');" +
    "$acl.AddAccessRule($rule);" +
    "Set-Acl -LiteralPath $p -AclObject $acl";
  execFileSync("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, SOVREL_TEST_SECRET_PATH: file },
    stdio: "ignore",
  });
}

test("control secret metadata enforces regular non-symlink Unix 0600 ownership", () => {
  const base = {
    platform: "linux" as const,
    isSymbolicLink: false,
    isFile: true,
    size: 40,
    mode: 0o100600,
    uid: 1000,
    expectedUid: 1000,
  };
  assert.equal(validateControlSecretFileMetadata(base), true);
  assert.equal(validateControlSecretFileMetadata({ ...base, mode: 0o100640 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...base, mode: 0o104600 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...base, mode: 0o102600 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...base, mode: 0o101600 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...base, uid: 1001 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...base, isSymbolicLink: true }), false);
  assert.equal(validateControlSecretFileMetadata({ ...base, isFile: false }), false);
  assert.equal(validateControlSecretFileMetadata({ ...base, size: 31 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...base, size: 4_098 }), false);
});

test("Windows protected ACL SDDL allows only current user, SYSTEM and Administrators", () => {
  const valid =
    `O:${USER_SID}G:SYD:PAI` +
    `(A;;FA;;;${USER_SID})(A;;FA;;;SY)(A;;FA;;;BA)`;
  assert.equal(validateWindowsControlSecretAclSddl(valid, USER_SID), true);
  assert.equal(validateWindowsControlSecretAclSddl(valid.replace("D:PAI", "D:AI"), USER_SID), false);
  assert.equal(
    validateWindowsControlSecretAclSddl(
      `${valid}(A;;FR;;;WD)`,
      USER_SID,
    ),
    false,
  );
  assert.equal(
    validateWindowsControlSecretAclSddl(
      `O:S-1-5-21-9G:SYD:PAI(A;;FA;;;${USER_SID})`,
      USER_SID,
    ),
    false,
  );
  assert.equal(
    validateWindowsControlSecretAclSddl(`O:${USER_SID}G:SYD:PAI(A;;FA;;;SY)`, USER_SID),
    false,
  );
  const localAdminSid = "S-1-5-21-1-2-3-500";
  const localAdminSddl =
    "O:LAG:SYD:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;LA)";
  assert.equal(validateWindowsControlSecretAclSddl(localAdminSddl, localAdminSid), true);
  assert.equal(validateWindowsControlSecretAclSddl(localAdminSddl, USER_SID), false);
});

test("control secret loader requires protected permissions and rejects symlinks", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sovrel-control-secret-"));
  try {
    const protectedFile = path.join(dir, "protected.key");
    writeFileSync(protectedFile, `${SECRET}\n`, "utf8");
    protectFile(protectedFile);
    assert.deepEqual(
      loadMobileRelayControlSecret({ SOVREL_RELAY_CONTROL_SECRET_FILE: protectedFile }),
      Buffer.from(SECRET, "utf8"),
    );

    const unsafeFile = path.join(dir, "unsafe.key");
    writeFileSync(unsafeFile, SECRET, "utf8");
    if (process.platform !== "win32") chmodSync(unsafeFile, 0o644);
    assert.throws(
      () =>
        loadMobileRelayControlSecret({
          SOVREL_RELAY_CONTROL_SECRET_FILE: unsafeFile,
        }),
      /unreadable or has unsafe permissions/u,
    );

    if (process.platform !== "win32") {
      const link = path.join(dir, "link.key");
      symlinkSync(protectedFile, link);
      assert.throws(
        () => loadMobileRelayControlSecret({ SOVREL_RELAY_CONTROL_SECRET_FILE: link }),
        /unreadable or has unsafe permissions/u,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
