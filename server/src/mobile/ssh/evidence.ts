import crypto from "node:crypto";

import {
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  type SshDirectRestrictionBinding,
  type SshDirectRestrictionChecks,
  type SshDirectRestrictionEvidence,
} from "./types.js";

type VerifiedRestrictionEvidence = Omit<SshDirectRestrictionEvidence, "evidenceDigest"> & {
  status: "verified";
};

export function sshDirectRestrictionEvidenceDigest(
  evidence: VerifiedRestrictionEvidence,
): string {
  const binding: SshDirectRestrictionBinding = evidence.binding;
  const payload = JSON.stringify([
    evidence.version,
    evidence.status,
    evidence.opensshVersion,
    evidence.accountKind,
    [
      binding.version,
      binding.sshEndpointHost,
      binding.sshEndpointPort,
      binding.sshUsername,
      binding.mobileProtocolPort,
    ],
    SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS.map((name) => [
      name,
      (evidence.checks as SshDirectRestrictionChecks)[name],
    ]),
    evidence.verifiedAt,
  ]);
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}
