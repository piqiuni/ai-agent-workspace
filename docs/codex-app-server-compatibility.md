# Codex app-server compatibility

## Gate

Sovrel treats a Codex Host as provider-ready only after this ordered exchange
completes:

1. establish the selected transport;
2. send the initialize request with the required client capabilities;
3. receive one successful initialize response inside the configured deadline;
4. verify that the response identifies Codex with one unambiguous version and
   an absolute `codexHome`;
5. send the `initialized` notification;
6. verify that the transport is still open.

Only step 6 may transition the Host to `online` and publish runtime status.
Failure closes the transport and owned managed processes, records
`errorKind: "protocol-error"`, and preserves `transportConnected: true` in the
compatibility report when transport establishment itself succeeded.

## Compatibility policy

The gate is structural and capability-based, not a semver parsing trick. A
future version that satisfies the initialize contract is reported with
`support: "contract_only"`, but remains blocked with
`capability_matrix_required` until its provider methods are tested and the
version is added to the verified matrix. This prevents a valid initialize
response from being mistaken for evidence that a changed session protocol is
agent-ready. Malformed, relative-path, multi-version, non-Codex, timed-out, and
rejected responses also fail closed before any workspace or model turn is
created.

The initialize response does not enumerate every app-server method. Sovrel
therefore does not infer `start`, `events`, `cancel`, or `collect` support from
initialization alone. Method-level runtime capability evidence remains
`unknown` until the corresponding adapter probes observe it.

`codexCompatibility.transportConnected` describes the transport at the time of
the check. It is not proof that the provider is ready. Consumers must use the
Host `status`, connection epoch, report status, and timestamp together.

## Verified matrix

| Codex CLI | Scope | Result |
| --- | --- | --- |
| `0.172.0` | Windows native app-server initialize contract | Verified |
| `0.180.0` | Windows native app-server initialize contract | Verified |

Both released versions are recorded in
`CODEX_APP_SERVER_VERIFIED_VERSIONS`. The deterministic test matrix also
exercises a contract-compatible future version that remains blocked, malformed
responses, provider mismatch, and timeout diagnostics. Native Windows-to-Linux acceptance
remains part of the separate multi-machine acceptance issue because it includes
the full transport, workspace, model, progress, and cleanup path.

## Diagnostics

Failures use one of these stable codes:

| Code | Meaning |
| --- | --- |
| `initialize_timeout` | the bounded initialize request expired |
| `initialize_rejected` | the app-server returned an initialize error |
| `initialize_failed` | the transport closed or the exchange failed |
| `initialize_response_invalid` | a consumed response field was missing or malformed |
| `provider_mismatch` | the initialized product did not identify itself as Codex |
| `version_unrecognized` | Codex returned no single unambiguous provider version |
| `capability_matrix_required` | initialize succeeded, but the version's provider methods are not verified |

Messages are bounded and pass through secret and absolute-path redaction. The
report includes a previous observed version when one is available, clearly
marked as a hint rather than a newly observed value. Raw configuration,
credentials, stderr, and `codexHome` are never copied into the report.
