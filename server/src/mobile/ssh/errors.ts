export type SshDirectPolicyErrorCode =
  | "ssh_direct_unverified"
  | "ssh_route_descriptor_invalid"
  | "ssh_account_not_restricted"
  | "ssh_host_key_algorithm_unsupported"
  | "ssh_host_key_fingerprint_invalid"
  | "ssh_forward_target_rejected"
  | "ssh_restriction_evidence_invalid"
  | "ssh_restriction_checks_incomplete";

const MESSAGE_KEYS: Readonly<Record<SshDirectPolicyErrorCode, string>> = Object.freeze({
  ssh_direct_unverified: "mobile.ssh.direct_unverified",
  ssh_route_descriptor_invalid: "mobile.ssh.route_descriptor_invalid",
  ssh_account_not_restricted: "mobile.ssh.account_not_restricted",
  ssh_host_key_algorithm_unsupported: "mobile.ssh.host_key_algorithm_unsupported",
  ssh_host_key_fingerprint_invalid: "mobile.ssh.host_key_fingerprint_invalid",
  ssh_forward_target_rejected: "mobile.ssh.forward_target_rejected",
  ssh_restriction_evidence_invalid: "mobile.ssh.restriction_evidence_invalid",
  ssh_restriction_checks_incomplete: "mobile.ssh.restriction_checks_incomplete",
});

export class SshDirectPolicyError extends Error {
  readonly code: SshDirectPolicyErrorCode;
  readonly messageKey: string;

  constructor(code: SshDirectPolicyErrorCode) {
    super(MESSAGE_KEYS[code]);
    this.name = "SshDirectPolicyError";
    this.code = code;
    this.messageKey = MESSAGE_KEYS[code];
  }
}

export function sshDirectPolicyError(
  code: SshDirectPolicyErrorCode,
): SshDirectPolicyError {
  return new SshDirectPolicyError(code);
}
