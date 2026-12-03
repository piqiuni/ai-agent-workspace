use super::*;
use serde_json::{Value, json};

fn fixture_scope() -> Value {
    json!([
        { "type": "host", "id": "host-1" },
        { "type": "profile", "id": "profile-1" }
    ])
}

struct MockHttp {
    redeem_calls: usize,
    probe_calls: usize,
    redeem: Option<RedeemWire>,
    probe: Option<ProbeWire>,
    request: Option<RedeemRequest>,
    headers: Option<ProbeHeaders>,
}

impl MockHttp {
    fn pending() -> Self {
        Self {
            redeem_calls: 0,
            probe_calls: 0,
            redeem: Some(RedeemWire {
                request_id: "123e4567-e89b-42d3-a456-426614174001".to_string(),
                key_fingerprint: "f".repeat(64),
                status: "pending_owner_confirmation".to_string(),
                pending: true,
            }),
            probe: Some(ProbeWire {
                status: "approved".to_string(),
                key_fingerprint: Some("f".repeat(64)),
                device_id: Some("dev:v1:123e4567-e89b-42d3-a456-426614174000".to_string()),
            }),
            request: None,
            headers: None,
        }
    }
}

impl PairingHttp for MockHttp {
    fn redeem(&mut self, request: &RedeemRequest) -> CommandResult<DevicePairingRedeemResult> {
        self.redeem_calls += 1;
        self.request = Some(request.clone());
        let wire = self.redeem.clone().unwrap();
        Ok(DevicePairingRedeemResult {
            request_id: wire.request_id,
            key_fingerprint: wire.key_fingerprint,
            pending: true,
        })
    }

    fn probe(
        &mut self,
        _request_id: &str,
        headers: &ProbeHeaders,
    ) -> CommandResult<DevicePairingProbeResult> {
        self.probe_calls += 1;
        self.headers = Some(headers.clone());
        let wire = self.probe.clone().unwrap();
        Ok(DevicePairingProbeResult {
            status: wire.status,
            key_fingerprint: wire.key_fingerprint,
            device_id: wire.device_id,
        })
    }
}

#[test]
fn ipc_origin_matrix_is_exact_loopback() {
    for allowed in [
        "http://127.0.0.1:8060/",
        "http://127.0.0.1:8060/settings",
        "http://127.0.0.1:8060/api/auth/me?x=1",
    ] {
        assert!(loopback_origin_allowed(&Url::parse(allowed).unwrap()));
    }
    for rejected in [
        "http://localhost:8060/",
        "https://127.0.0.1:8060/",
        "http://127.0.0.1:5173/",
        "https://example.com/",
        "http://127.0.0.1:8061/",
        "http://user@127.0.0.1:8060/",
    ] {
        assert!(!loopback_origin_allowed(&Url::parse(rejected).unwrap()));
    }
}

#[test]
fn invalid_code_and_scope_fail_before_any_http() {
    assert_eq!(
        normalize_pairing_code("").unwrap_err().code,
        "pairing_code_invalid"
    );
    assert_eq!(
        normalize_pairing_code("short").unwrap_err().code,
        "pairing_code_invalid"
    );
    assert_eq!(
        normalize_pairing_code(&"x".repeat(257)).unwrap_err().code,
        "pairing_code_invalid"
    );
    assert_eq!(
        normalize_pairing_code("bad code with spaces")
            .unwrap_err()
            .code,
        "pairing_code_invalid"
    );
    assert_eq!(
        parse_pairing_scope(&json!([])).unwrap_err().code,
        "pairing_scope_invalid"
    );
    assert_eq!(
        parse_pairing_scope(&Value::Null).unwrap_err().code,
        "pairing_scope_invalid"
    );
}

#[test]
fn cancel_is_default_safe_and_makes_no_redeem_request() {
    let mut http = MockHttp::pending();
    let scope = parse_pairing_scope(&fixture_scope()).unwrap();
    let identity_calls = std::cell::Cell::new(0);
    let result = redeem_after_confirmation(
        HUB_ORIGIN,
        None,
        "abcdefghijklmnopqrstuvwx",
        &scope,
        |_| false,
        || {
            identity_calls.set(identity_calls.get() + 1);
            Ok(DeviceIdentity::generate().unwrap())
        },
        &mut http,
    );
    assert_eq!(result.unwrap_err().code, "user_cancelled");
    assert_eq!(http.redeem_calls, 0);
    assert_eq!(identity_calls.get(), 0);
}

#[test]
fn confirmation_shows_prefix_length_origin_and_scope_not_full_code() {
    let code = "abcdefghijklmnopqrstuvwx";
    let scope = parse_pairing_scope(&fixture_scope()).unwrap();
    let confirmation = NativeConfirmation {
        origin: HUB_ORIGIN.to_string(),
        user: Some(HubUser {
            username: "owner".to_string(),
            role: "admin".to_string(),
        }),
        code_prefix: code.chars().take(4).collect(),
        code_len: code.chars().count(),
        scope,
    };
    let text = confirmation_text(&confirmation);
    assert!(text.contains("Request origin: http://127.0.0.1:8060"));
    assert!(text.contains("Current Hub user: owner (admin)"));
    assert!(text.contains("Pairing code: abcd... (24 characters)"));
    assert!(text.contains("host"));
    assert!(!text.contains(code));
    assert!(text.contains("Cancel is the default action"));
}

#[test]
fn http_mock_redeem_is_pending_only_and_probe_returns_public_identity() {
    let mut http = MockHttp::pending();
    let scope = parse_pairing_scope(&fixture_scope()).unwrap();
    let code = "abcdefghijklmnopqrstuvwx";
    let redeem_identity = DeviceIdentity::generate().unwrap();
    let probe_identity = DeviceIdentity::generate().unwrap();

    let redeemed = redeem_after_confirmation(
        HUB_ORIGIN,
        None,
        code,
        &scope,
        |_| true,
        || Ok(redeem_identity),
        &mut http,
    )
    .unwrap();
    assert_eq!(http.redeem_calls, 1);
    assert_eq!(
        serde_json::to_value(&redeemed).unwrap(),
        json!({
            "requestId": "123e4567-e89b-42d3-a456-426614174001",
            "keyFingerprint": "f".repeat(64),
            "pending": true
        })
    );
    let serialized = serde_json::to_string(&redeemed).unwrap();
    assert!(!serialized.contains("signature"));
    assert!(!serialized.contains("seed"));
    assert!(!serialized.contains("private"));
    let request = http.request.as_ref().unwrap();
    assert_eq!(request.code, code);
    assert_eq!(request.requested_scope, scope);
    assert!(request.signature.len() >= 80);
    assert!(!request.nonce.is_empty());

    let probed = probe_request(
        &probe_identity,
        "123e4567-e89b-42d3-a456-426614174001",
        &mut http,
    )
    .unwrap();
    assert_eq!(http.probe_calls, 1);
    assert_eq!(probed.status, "approved");
    assert!(probed.key_fingerprint.is_some());
    assert!(probed.device_id.is_some());
    let headers = http.headers.as_ref().unwrap();
    assert!(headers.signature.len() >= 80);
    assert!(
        !serde_json::to_string(&probed)
            .unwrap()
            .contains("signature")
    );
}

#[test]
fn identity_status_projects_metadata_without_secret_fields() {
    let identity = DeviceIdentity::generate().unwrap();
    let fingerprint = device_key_fingerprint(identity.public_bundle()).unwrap();
    let status = DeviceIdentityStatus {
        state: "ready".to_string(),
        backend: "windows-dpapi".to_string(),
        device_id: Some(identity.device_id().to_string()),
        key_fingerprint: Some(fingerprint.clone()),
        error_code: None,
    };
    let value = serde_json::to_value(&status).unwrap();
    assert_eq!(value["state"], json!("ready"));
    assert_eq!(value["deviceId"], json!(identity.device_id().to_string()));
    assert_eq!(value["keyFingerprint"], json!(fingerprint));
    let text = value.to_string();
    for forbidden in ["seed", "private", "signature", "publicBundle", "x25519"] {
        assert!(!text.contains(forbidden));
    }
}

#[test]
fn dedicated_capability_has_one_exact_remote_origin() {
    let capability: Value =
        serde_json::from_str(include_str!("../capabilities/device-identity.json")).unwrap();
    assert_eq!(capability["local"], json!(false));
    assert_eq!(
        capability["remote"]["urls"],
        json!(["http://127.0.0.1:8060/*"])
    );
    assert_eq!(capability["permissions"], json!(["allow-device-identity"]));
    assert!(capability.get("dangerousRemoteDomainIpcAccess").is_none());
}
