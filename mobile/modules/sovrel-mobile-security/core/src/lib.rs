mod identity;
mod runtime;
mod ssh;

#[cfg(test)]
pub(crate) static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

use serde_json::{json, Value};
use std::slice;
use zeroize::Zeroize;

fn ssh_envelope(result: ssh::SshResult<Value>) -> Vec<u8> {
    let response = match result {
        Ok(value) => json!({ "ok": true, "result": value }),
        Err(code) => json!({ "ok": false, "error": { "code": code } }),
    };
    serde_json::to_vec(&response)
        .unwrap_or_else(|_| br#"{"ok":false,"error":{"code":"serialization_failed"}}"#.to_vec())
}

fn call_ssh_inspect(seed: &[u8]) -> Vec<u8> {
    ssh_envelope(ssh::inspect_seed(seed))
}

fn call_ssh_open(input: &[u8], seed: &[u8]) -> Vec<u8> {
    let result = match serde_json::from_slice::<Value>(input) {
        Ok(mut request) => {
            let response = request
                .as_object()
                .ok_or("invalid_parameter")
                .and_then(|object| ssh::open_with_seed(object, seed));
            zeroize_json_value(&mut request);
            response
        }
        Err(_) => Err("invalid_json"),
    };
    ssh_envelope(result)
}

pub fn call_json(input: &[u8]) -> Vec<u8> {
    let response = match serde_json::from_slice::<Value>(input) {
        Ok(mut request) => {
            let response = runtime::dispatch(&request);
            zeroize_json_value(&mut request);
            response
        }
        Err(_) => json!({
            "ok": false,
            "error": { "code": "invalid_json" }
        }),
    };
    serde_json::to_vec(&response)
        .unwrap_or_else(|_| br#"{"ok":false,"error":{"code":"serialization_failed"}}"#.to_vec())
}

fn zeroize_json_value(value: &mut Value) {
    match value {
        Value::String(secret) => secret.zeroize(),
        Value::Array(items) => {
            for item in items {
                zeroize_json_value(item);
            }
        }
        Value::Object(fields) => {
            for item in fields.values_mut() {
                zeroize_json_value(item);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

/// FFI entry used by Swift and other C-compatible native wrappers.
///
/// # Safety
/// `input_ptr` must reference `input_len` readable bytes. `output_ptr` and
/// `output_len` must be valid writable pointers. The returned buffer must be
/// freed with `sovrel_core_free` using the same length.
#[no_mangle]
pub unsafe extern "C" fn sovrel_core_call(
    input_ptr: *const u8,
    input_len: usize,
    output_ptr: *mut *mut u8,
    output_len: *mut usize,
) -> i32 {
    if input_ptr.is_null() || output_ptr.is_null() || output_len.is_null() {
        return 1;
    }
    let input = slice::from_raw_parts(input_ptr, input_len);
    let output = call_json(input).into_boxed_slice();
    let length = output.len();
    let pointer = Box::into_raw(output) as *mut u8;
    output_ptr.write(pointer);
    output_len.write(length);
    0
}

/// # Safety
/// `pointer` must have been returned by `sovrel_core_call` and `length` must
/// match the corresponding output length.
#[no_mangle]
pub unsafe extern "C" fn sovrel_core_free(pointer: *mut u8, length: usize) {
    if pointer.is_null() || length == 0 {
        return;
    }
    let slice = slice::from_raw_parts_mut(pointer, length);
    slice.zeroize();
    drop(Box::from_raw(slice as *mut [u8]));
}

/// # Safety
/// `seed_ptr` must reference `seed_len` readable bytes. `output_ptr` and
/// `output_len` must be valid writable pointers. The returned buffer must be
/// freed with `sovrel_core_free`.
#[no_mangle]
pub unsafe extern "C" fn sovrel_core_ssh_inspect(
    seed_ptr: *const u8,
    seed_len: usize,
    output_ptr: *mut *mut u8,
    output_len: *mut usize,
) -> i32 {
    if seed_ptr.is_null() || output_ptr.is_null() || output_len.is_null() {
        return 1;
    }
    let seed = slice::from_raw_parts(seed_ptr, seed_len);
    let output = call_ssh_inspect(seed).into_boxed_slice();
    let length = output.len();
    output_ptr.write(Box::into_raw(output) as *mut u8);
    output_len.write(length);
    0
}

/// # Safety
/// `input_ptr`/`input_len` and `seed_ptr`/`seed_len` must reference readable
/// bytes. `output_ptr` and `output_len` must be valid writable pointers. The
/// returned buffer must be freed with `sovrel_core_free`.
#[no_mangle]
pub unsafe extern "C" fn sovrel_core_ssh_open(
    input_ptr: *const u8,
    input_len: usize,
    seed_ptr: *const u8,
    seed_len: usize,
    output_ptr: *mut *mut u8,
    output_len: *mut usize,
) -> i32 {
    if input_ptr.is_null() || seed_ptr.is_null() || output_ptr.is_null() || output_len.is_null() {
        return 1;
    }
    let input = slice::from_raw_parts(input_ptr, input_len);
    let seed = slice::from_raw_parts(seed_ptr, seed_len);
    let output = call_ssh_open(input, seed).into_boxed_slice();
    let length = output.len();
    output_ptr.write(Box::into_raw(output) as *mut u8);
    output_len.write(length);
    0
}

#[cfg(target_os = "android")]
mod android_jni {
    use jni::objects::{JByteArray, JObject};
    use jni::sys::jbyteArray;
    use jni::JNIEnv;
    use zeroize::Zeroize;

    #[no_mangle]
    pub extern "system" fn Java_com_sovrel_mobile_security_SovrelCoreNative_callNative(
        mut env: JNIEnv,
        _receiver: JObject,
        input: JByteArray,
    ) -> jbyteArray {
        let Ok(mut bytes) = env.convert_byte_array(&input) else {
            return std::ptr::null_mut();
        };
        let mut response = crate::call_json(&bytes);
        bytes.zeroize();
        let output = match env.byte_array_from_slice(&response) {
            Ok(output) => output.into_raw(),
            Err(_) => std::ptr::null_mut(),
        };
        response.zeroize();
        output
    }

    #[no_mangle]
    pub extern "system" fn Java_com_sovrel_mobile_security_SovrelCoreNative_sshInspectNative(
        mut env: JNIEnv,
        _receiver: JObject,
        seed: JByteArray,
    ) -> jbyteArray {
        let Ok(mut seed_bytes) = env.convert_byte_array(&seed) else {
            return std::ptr::null_mut();
        };
        let mut response = crate::call_ssh_inspect(&seed_bytes);
        seed_bytes.zeroize();
        let output = match env.byte_array_from_slice(&response) {
            Ok(output) => output.into_raw(),
            Err(_) => std::ptr::null_mut(),
        };
        response.zeroize();
        output
    }

    #[no_mangle]
    pub extern "system" fn Java_com_sovrel_mobile_security_SovrelCoreNative_sshOpenNative(
        mut env: JNIEnv,
        _receiver: JObject,
        request: JByteArray,
        seed: JByteArray,
    ) -> jbyteArray {
        let Ok(mut request_bytes) = env.convert_byte_array(&request) else {
            return std::ptr::null_mut();
        };
        let Ok(mut seed_bytes) = env.convert_byte_array(&seed) else {
            request_bytes.zeroize();
            return std::ptr::null_mut();
        };
        let mut response = crate::call_ssh_open(&request_bytes, &seed_bytes);
        request_bytes.zeroize();
        seed_bytes.zeroize();
        let output = match env.byte_array_from_slice(&response) {
            Ok(output) => output.into_raw(),
            Err(_) => std::ptr::null_mut(),
        };
        response.zeroize();
        output
    }
}

#[cfg(test)]
mod tests {
    use super::call_json;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
    use serde_json::{json, Value};
    use sovrel_mobile_e2ee::{
        ChannelBinding, ResponderHandshake, RouteBinding, StaticKeypair, StaticPublicKey,
    };
    use std::sync::MutexGuard;

    fn state_test_guard() -> MutexGuard<'static, ()> {
        let guard = crate::TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        crate::runtime::reset_runtime();
        guard
    }

    fn call(value: Value) -> Value {
        serde_json::from_slice(&call_json(&serde_json::to_vec(&value).unwrap())).unwrap()
    }

    fn result(value: Value) -> Value {
        assert_eq!(value["ok"], true, "unexpected error: {value}");
        value["result"].clone()
    }

    fn seed() -> String {
        URL_SAFE_NO_PAD.encode([7_u8; 32])
    }

    #[test]
    fn identity_derivation_is_deterministic_and_split_by_purpose() {
        let _guard = state_test_guard();
        let request = json!({
            "op": "register_identity",
            "handleId": "keyh:v1:abcdefghijkl",
            "rootSeed": seed(),
            "deviceId": "dev:v1:00000000-0000-4000-8000-000000000001",
            "keyEpoch": 1,
            "createdAt": 1_700_000_000_000_u64
        });
        let first = result(call(request.clone()));
        let second = result(call(request));
        assert_eq!(first["keyFingerprint"], second["keyFingerprint"]);
        assert_eq!(
            first["publicBundle"]["ed25519PublicKey"],
            second["publicBundle"]["ed25519PublicKey"]
        );
        assert_ne!(
            first["publicBundle"]["ed25519PublicKey"],
            first["publicBundle"]["x25519PublicKey"]
        );
        assert_eq!(first["keyHandle"]["id"], "keyh:v1:abcdefghijkl");
    }

    #[test]
    fn gateway_fingerprint_mismatch_fails_closed() {
        let request = json!({
            "op": "verify_gateway",
            "publicBundle": {
                "version": "gateway-public-bundle-v1",
                "gatewayId": "gw:v1:00000000-0000-4000-8000-000000000002",
                "ed25519PublicKey": URL_SAFE_NO_PAD.encode([1_u8; 32]),
                "x25519PublicKey": URL_SAFE_NO_PAD.encode([2_u8; 32]),
                "signingAlgorithm": "Ed25519",
                "encryptionAlgorithm": "X25519",
                "keyEpoch": 1,
                "createdAt": 1_700_000_000_000_u64
            },
            "expectedFingerprint": "2dc64d40e1d1fa6991446c5975520f366986bd552a006eec905861ff832fb6db"
        });
        assert_eq!(call(request.clone())["ok"], true);
        let mut mismatch = request;
        mismatch["expectedFingerprint"] = json!("0".repeat(64));
        let response = call(mismatch);
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"]["code"], "gateway_verification_failed");
    }

    #[test]
    fn relay_credential_derivation_matches_gateway_hkdf_vector() {
        let result = result(call(json!({
            "op": "derive_relay_credential",
            "pairingCode": "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI",
            "gatewayId": "gw:v1:11111111-1111-4111-8111-111111111111",
            "routeId": "route_0123456789abcd",
            "expiresAt": 1_800_000_300_000_u64
        })));
        assert_eq!(
            result["bytes"],
            "l99EZ2lDUuSkmI4UV69zIzDFXAyyrT1LIenmlHKpRNA"
        );
        assert_eq!(result["expiresAt"], 1_800_000_300_000_u64);
    }

    #[test]
    fn relay_rotation_derivation_and_refresh_signature_match_gateway_vectors() {
        let seed = "l99EZ2lDUuSkmI4UV69zIzDFXAyyrT1LIenmlHKpRNA";
        let mobile = result(call(json!({
            "op": "derive_relay_epoch_credential",
            "seed": seed,
            "gatewayId": "gw:v1:11111111-1111-4111-8111-111111111111",
            "routeId": "route_0123456789abcd",
            "epoch": 1_u64,
            "kind": "mobile"
        })));
        assert_eq!(
            mobile["bytes"],
            "9UHx84FpkGFOPIP9o_GWGTD8qkG2gtAhmublxm67UFk"
        );
        let recovery = result(call(json!({
            "op": "derive_relay_epoch_credential",
            "seed": seed,
            "gatewayId": "gw:v1:11111111-1111-4111-8111-111111111111",
            "routeId": "route_0123456789abcd",
            "epoch": 1_u64,
            "kind": "recovery"
        })));
        assert_eq!(
            recovery["bytes"],
            "Y5SET0K99fagwKf4VUnMIXk29WnYCjQVN9qbn1eldn0"
        );

        let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
        let public_key = URL_SAFE_NO_PAD.encode(signing_key.verifying_key().to_bytes());
        let descriptor = json!({
            "v": 1,
            "type": "mobile-relay-credential-refresh",
            "gatewayId": "gw:v1:11111111-1111-4111-8111-111111111111",
            "deviceId": "dev:v1:44444444-4444-4444-8444-444444444444",
            "routeId": "route_0123456789abcd",
            "epoch": 2,
            "issuedAt": 1_800_000_000_000_u64,
            "expiresAt": 1_800_000_900_000_u64,
            "recoveryEpoch": 1,
            "recoveryIssuedAt": 1_800_000_000_000_u64,
            "recoveryExpiresAt": 1_802_592_000_000_u64,
            "operationId": "55555555-5555-4555-8555-555555555555"
        });
        let sign = |value: &Value| {
            let mut transcript =
                b"ai-agent-workspace/mobile-relay-credential-refresh/v1\0".to_vec();
            transcript.extend_from_slice(crate::identity::canonical_json(value).as_bytes());
            URL_SAFE_NO_PAD.encode(signing_key.sign(&transcript).to_bytes())
        };
        let base = json!({
            "op": "verify_relay_credential_refresh",
            "gatewayEd25519PublicKey": public_key,
            "decision": descriptor,
            "signature": sign(&descriptor),
            "expectedGatewayId": "gw:v1:11111111-1111-4111-8111-111111111111",
            "expectedDeviceId": "dev:v1:44444444-4444-4444-8444-444444444444",
            "expectedRouteId": "route_0123456789abcd",
            "currentEpoch": 1,
            "currentExpiresAt": 1_800_000_900_000_u64,
            "currentRecoveryEpoch": 1,
            "currentRecoveryExpiresAt": 1_802_592_000_000_u64,
            "now": 1_800_000_001_000_u64
        });
        assert_eq!(result(call(base.clone()))["epoch"], 2);

        let mut rollback = base.clone();
        rollback["decision"]["epoch"] = json!(1);
        rollback["currentEpoch"] = json!(2);
        rollback["signature"] = json!(sign(&rollback["decision"]));
        assert_eq!(
            call(rollback)["error"]["code"],
            "relay_refresh_epoch_rollback"
        );

        let mut extended = base.clone();
        extended["decision"]["epoch"] = json!(1);
        extended["currentExpiresAt"] = json!(1_800_000_899_000_u64);
        extended["signature"] = json!(sign(&extended["decision"]));
        assert_eq!(
            call(extended)["error"]["code"],
            "relay_refresh_expiry_invalid"
        );

        let mut binding = base;
        binding["expectedRouteId"] = json!("route_zzzzzzzzzzzzzzzz");
        binding["signature"] = json!(sign(&binding["decision"]));
        assert_eq!(call(binding)["error"]["code"], "relay_refresh_invalid");
    }

    #[test]
    fn pairing_enrollment_signature_matches_server_transcript_vector() {
        let _guard = state_test_guard();
        let identity = result(call(json!({
            "op": "register_identity",
            "handleId": "keyh:v1:abcdefghijkl",
            "rootSeed": seed(),
            "deviceId": "dev:v1:00000000-0000-4000-8000-000000000001",
            "keyEpoch": 1,
            "createdAt": 1_700_000_000_000_u64
        })));
        let enrollment = result(call(json!({
            "op": "sign_mobile_pairing_enrollment",
            "handleId": "keyh:v1:abcdefghijkl",
            "gatewayId": "gw:v1:00000000-0000-4000-8000-000000000002",
            "gatewayFingerprint": "2dc64d40e1d1fa6991446c5975520f366986bd552a006eec905861ff832fb6db",
            "intentId": "mpi:v1:00000000-0000-4000-8000-000000000003",
            "pairingCode": "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI",
            "requestedGrants": [{
                "capability": "sessions.read",
                "resource": {
                    "kind": "gateway",
                    "id": "gw:v1:00000000-0000-4000-8000-000000000002"
                },
                "constraints": {}
            }],
            "nonce": URL_SAFE_NO_PAD.encode([7_u8; 32]),
            "issuedAt": 1_800_000_000_000_u64
        })));
        assert_eq!(
            identity["publicBundle"]["ed25519PublicKey"],
            "kDO2eheeZeiNER9kWrm7srHwMt8z-fPyKY33TND7N3s"
        );
        assert_eq!(
            identity["publicBundle"]["x25519PublicKey"],
            "EwPU454Af7UFJ49u6jU88BKOFPwCpToth2EfVdWazz0"
        );
        assert_eq!(
            identity["keyFingerprint"],
            "87b9c739f8655f9bf4ee178df711d3a72790b49e5e64ee0b9005fd76463b7ed4"
        );
        assert_eq!(
            enrollment["signature"],
            "Hx-lTW8wuwcd7qulW2bgXhc8CQ_9kkUcHseTEpOrGLAXFNIrKDi92YnePVrHaZb5_7IPVjI_QmEy8SelRicvDA"
        );
        let multi_grant = result(call(json!({
            "op": "sign_mobile_pairing_enrollment",
            "handleId": "keyh:v1:abcdefghijkl",
            "gatewayId": "gw:v1:00000000-0000-4000-8000-000000000002",
            "gatewayFingerprint": "2dc64d40e1d1fa6991446c5975520f366986bd552a006eec905861ff832fb6db",
            "intentId": "mpi:v1:00000000-0000-4000-8000-000000000003",
            "pairingCode": "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI",
            "requestedGrants": [
                {
                    "capability": "tasks.read",
                    "resource": {
                        "kind": "gateway",
                        "id": "gw:v1:00000000-0000-4000-8000-000000000002"
                    },
                    "constraints": {}
                },
                {
                    "capability": "sessions.read",
                    "resource": {
                        "kind": "gateway",
                        "id": "gw:v1:00000000-0000-4000-8000-000000000002"
                    },
                    "constraints": {}
                }
            ],
            "nonce": URL_SAFE_NO_PAD.encode([7_u8; 32]),
            "issuedAt": 1_800_000_000_000_u64
        })));
        assert_eq!(
            multi_grant["signature"],
            "XSM6jyvYMQUT_kbs-o6saJfKvkkXI0h0sszU7QGezF1-w6sKwOhW778NkYqAlOUv9bmR6ZZK6UEXaI6tZzygBg"
        );
        let grants_digest = result(call(json!({
            "op": "hash_mobile_grants",
            "grants": [
                {
                    "capability": "tasks.read",
                    "resource": {
                        "kind": "gateway",
                        "id": "gw:v1:00000000-0000-4000-8000-000000000002"
                    },
                    "constraints": {}
                },
                {
                    "capability": "sessions.read",
                    "resource": {
                        "kind": "gateway",
                        "id": "gw:v1:00000000-0000-4000-8000-000000000002"
                    },
                    "constraints": {}
                }
            ]
        })));
        assert_eq!(
            grants_digest["digest"],
            "75d7426006fdc0aa18bcc31633c3cb713780f5f76764525da18358ab76a3f60f"
        );
    }

    #[test]
    fn gateway_signed_decision_enforces_binding_scope_and_one_way_transitions() {
        let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
        let public_key = URL_SAFE_NO_PAD.encode(signing_key.verifying_key().to_bytes());
        let requested_grant = json!({
            "capability": "sessions.read",
            "resource": { "kind": "gateway", "id": "gw:v1:11111111-1111-4111-8111-111111111111" },
            "constraints": { "readOnly": true }
        });
        let requested_route = json!({
            "kind": "relay",
            "origin": "wss://relay.example.com",
            "routeId": "route_0123456789abcd"
        });
        let capability_digest =
            crate::identity::mobile_grant_set_digest(&json!([requested_grant.clone()])).unwrap();
        let decision = json!({
            "v": 1,
            "type": "mobile-pairing-decision",
            "decisionId": "mpd:v1:33333333-3333-4333-8333-333333333333",
            "gatewayId": "gw:v1:11111111-1111-4111-8111-111111111111",
            "requestId": "mpr:v1:33333333-3333-4333-8333-333333333333",
            "bootstrapDigest": "b".repeat(64),
            "deviceId": "dev:v1:44444444-4444-4444-8444-444444444444",
            "deviceKeyEpoch": 1,
            "status": "approved",
            "issuedAt": 1_800_000_000_000_u64,
            "expiresAt": 1_800_000_010_000_u64,
            "grantRevision": 1,
            "capabilitySetDigest": capability_digest,
            "approvedGrants": [requested_grant],
            "approvedRoutes": [requested_route],
            "credentialExpiresAt": 1_800_000_005_000_u64
        });
        let mut transcript = b"ai-agent-workspace/mobile-pairing-decision/v1\0".to_vec();
        transcript.extend_from_slice(crate::identity::canonical_json(&decision).as_bytes());
        let signature = URL_SAFE_NO_PAD.encode(signing_key.sign(&transcript).to_bytes());
        let base_request = json!({
            "op": "verify_pairing_decision",
            "gatewayEd25519PublicKey": public_key,
            "decision": decision,
            "signature": signature,
            "currentStatus": "pending_owner_confirmation",
            "requestedGrants": [requested_grant],
            "requestedRoutes": [requested_route],
            "expectedGatewayId": "gw:v1:11111111-1111-4111-8111-111111111111",
            "expectedRequestId": "mpr:v1:33333333-3333-4333-8333-333333333333",
            "expectedBootstrapDigest": "b".repeat(64),
            "expectedDeviceId": "dev:v1:44444444-4444-4444-8444-444444444444",
            "expectedDeviceKeyEpoch": 1_u64,
            "now": 1_800_000_001_000_u64
        });
        let verified = result(call(base_request.clone()));
        assert_eq!(verified["verified"], true);
        assert_eq!(verified["idempotent"], false);

        let mut bound = base_request.clone();
        bound["expectedDeviceId"] = json!("dev:v1:55555555-5555-4555-8555-555555555555");
        assert_eq!(
            call(bound)["error"]["code"],
            "pairing_decision_binding_invalid"
        );

        let mut wrong_digest = base_request.clone();
        wrong_digest["decision"]["capabilitySetDigest"] = json!("d".repeat(64));
        let mut wrong_digest_transcript =
            b"ai-agent-workspace/mobile-pairing-decision/v1\0".to_vec();
        wrong_digest_transcript.extend_from_slice(
            crate::identity::canonical_json(&wrong_digest["decision"]).as_bytes(),
        );
        wrong_digest["signature"] =
            json!(URL_SAFE_NO_PAD.encode(signing_key.sign(&wrong_digest_transcript).to_bytes()));
        assert_eq!(call(wrong_digest)["error"]["code"], "pairing_scope_invalid");

        let mut revoked = base_request.clone();
        revoked["decision"]["status"] = json!("revoked");
        for key in [
            "grantRevision",
            "capabilitySetDigest",
            "approvedGrants",
            "approvedRoutes",
            "credentialExpiresAt",
        ] {
            revoked["decision"].as_object_mut().unwrap().remove(key);
        }
        let mut revoked_transcript = b"ai-agent-workspace/mobile-pairing-decision/v1\0".to_vec();
        revoked_transcript
            .extend_from_slice(crate::identity::canonical_json(&revoked["decision"]).as_bytes());
        revoked["signature"] =
            json!(URL_SAFE_NO_PAD.encode(signing_key.sign(&revoked_transcript).to_bytes()));
        revoked["currentStatus"] = json!("approved");
        assert_eq!(result(call(revoked.clone()))["verified"], true);

        let mut forbidden = revoked;
        forbidden["decision"]["status"] = json!("approved");
        forbidden["decision"]["grantRevision"] = json!(1);
        forbidden["decision"]["capabilitySetDigest"] = json!(capability_digest);
        forbidden["decision"]["approvedGrants"] = json!([requested_grant]);
        forbidden["decision"]["approvedRoutes"] = json!([requested_route]);
        forbidden["decision"]["credentialExpiresAt"] = json!(1_800_000_005_000_u64);
        let mut forbidden_transcript = b"ai-agent-workspace/mobile-pairing-decision/v1\0".to_vec();
        forbidden_transcript
            .extend_from_slice(crate::identity::canonical_json(&forbidden["decision"]).as_bytes());
        forbidden["signature"] =
            json!(URL_SAFE_NO_PAD.encode(signing_key.sign(&forbidden_transcript).to_bytes()));
        forbidden["currentStatus"] = json!("revoked");
        let transition_error = call(forbidden.clone());
        assert_eq!(
            transition_error["error"]["code"],
            "pairing_state_transition_rejected"
        );

        forbidden["currentStatus"] = json!("pending_owner_confirmation");
        forbidden["requestedGrants"] = json!([]);
        let scope_error = call(forbidden);
        assert_eq!(scope_error["error"]["code"], "pairing_scope_invalid");
    }

    #[test]
    fn canonical_hash_ignores_object_key_order_and_revocation_drops_identity() {
        let _guard = state_test_guard();
        let first = result(call(json!({
            "op": "hash_canonical",
            "value": { "b": [2, 1], "a": { "y": true, "x": "value" } }
        })));
        let second = result(call(json!({
            "op": "hash_canonical",
            "value": { "a": { "x": "value", "y": true }, "b": [2, 1] }
        })));
        assert_eq!(first["digest"], second["digest"]);

        result(call(json!({
            "op": "register_identity",
            "handleId": "keyh:v1:revocationtest",
            "rootSeed": seed(),
            "deviceId": "dev:v1:00000000-0000-4000-8000-000000000001",
            "keyEpoch": 1,
            "createdAt": 1_700_000_000_000_u64
        })));
        assert_eq!(
            result(call(json!({ "op": "revoke_identity" })))["revoked"],
            true
        );
        let response = call(json!({
            "op": "sign_payload",
            "handleId": "keyh:v1:revocationtest",
            "payload": URL_SAFE_NO_PAD.encode(b"blocked")
        }));
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"]["code"], "identity_unavailable");
    }

    #[test]
    fn native_noise_state_completes_ik_and_transfers_records() {
        let _guard = state_test_guard();
        let identity = result(call(json!({
            "op": "register_identity",
            "handleId": "keyh:v1:noiseprototype",
            "rootSeed": seed(),
            "deviceId": "dev:v1:00000000-0000-4000-8000-000000000001",
            "keyEpoch": 1,
            "createdAt": 1_700_000_000_000_u64
        })));
        let mobile_x25519 = URL_SAFE_NO_PAD
            .decode(
                identity["publicBundle"]["x25519PublicKey"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap();
        let gateway = StaticKeypair::generate().unwrap();
        let fingerprint = format!("SHA256:{}", "A".repeat(43));
        let binding = ChannelBinding::new(
            "gw:v1:00000000-0000-4000-8000-000000000002".to_owned(),
            "dev:v1:00000000-0000-4000-8000-000000000001".to_owned(),
            1,
            1,
            [3_u8; 32],
            RouteBinding::Ssh {
                host: "win-gw.example.test".to_owned(),
                port: 22_222,
                username: "sovrel-mobile-test".to_owned(),
                host_key_fingerprint: fingerprint.clone(),
                mobile_protocol_port: 19_443,
            },
            [4_u8; 32],
            [5_u8; 32],
        )
        .unwrap();
        let missing_fields = call(json!({
            "op": "e2ee_start",
            "keyHandle": "keyh:v1:noiseprototype",
            "gatewayX25519PublicKey": URL_SAFE_NO_PAD.encode(gateway.public_key().as_bytes()),
            "binding": {
                "protocol": "Noise_IK_25519_ChaChaPoly_BLAKE2s",
                "protocolVersion": 1,
                "gatewayId": binding.gateway_id,
                "deviceId": binding.device_id,
                "gatewayKeyEpoch": binding.gateway_key_epoch,
                "deviceKeyEpoch": binding.device_key_epoch,
                "capabilitySetDigest": URL_SAFE_NO_PAD.encode(binding.capability_set_digest),
                "route": {
                    "kind": "ssh",
                    "hostKeyFingerprint": fingerprint.clone()
                },
                "bootstrapDigest": URL_SAFE_NO_PAD.encode(binding.bootstrap_digest),
                "connectionNonce": URL_SAFE_NO_PAD.encode(binding.connection_nonce)
            }
        }));
        assert_eq!(missing_fields["ok"], false);
        assert_eq!(missing_fields["error"]["code"], "invalid_binding");
        let started = result(call(json!({
            "op": "e2ee_start",
            "keyHandle": "keyh:v1:noiseprototype",
            "gatewayX25519PublicKey": URL_SAFE_NO_PAD.encode(gateway.public_key().as_bytes()),
            "binding": {
                "protocol": "Noise_IK_25519_ChaChaPoly_BLAKE2s",
                "protocolVersion": 1,
                "gatewayId": binding.gateway_id,
                "deviceId": binding.device_id,
                "gatewayKeyEpoch": binding.gateway_key_epoch,
                "deviceKeyEpoch": binding.device_key_epoch,
                "capabilitySetDigest": URL_SAFE_NO_PAD.encode(binding.capability_set_digest),
                "route": {
                    "kind": "ssh",
                    "host": "win-gw.example.test",
                    "port": 22_222,
                    "username": "sovrel-mobile-test",
                    "hostKeyFingerprint": fingerprint,
                    "mobileProtocolPort": 19_443
                },
                "bootstrapDigest": URL_SAFE_NO_PAD.encode(binding.bootstrap_digest),
                "connectionNonce": URL_SAFE_NO_PAD.encode(binding.connection_nonce)
            }
        })));
        let handle = started["handleId"].as_str().unwrap();
        let m1 = result(call(json!({
            "op": "e2ee_create_initiator_message",
            "handleId": handle
        })));
        let mut responder = ResponderHandshake::start(&binding, &gateway).unwrap();
        responder
            .read_frame(
                &URL_SAFE_NO_PAD
                    .decode(m1["bytes"].as_str().unwrap())
                    .unwrap(),
            )
            .unwrap();
        let m2 = responder.write_frame(&[]).unwrap();
        result(call(json!({
            "op": "e2ee_accept_responder_message",
            "handleId": handle,
            "frame": URL_SAFE_NO_PAD.encode(m2)
        })));
        result(call(json!({ "op": "e2ee_finish", "handleId": handle })));
        let mut responder_session = responder
            .finish(&StaticPublicKey::from_bytes(mobile_x25519.try_into().unwrap()).unwrap())
            .unwrap();

        let sealed = result(call(json!({
            "op": "e2ee_seal",
            "handleId": handle,
            "payload": URL_SAFE_NO_PAD.encode(b"native-only-secret-frame")
        })));
        let ciphertext = URL_SAFE_NO_PAD
            .decode(sealed["bytes"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            responder_session.open(&ciphertext).unwrap(),
            b"native-only-secret-frame"
        );
    }

    #[test]
    fn native_p2p_noise_route_completes_ik_and_transfers_both_directions() {
        let _guard = state_test_guard();
        let identity = result(call(json!({
            "op": "register_identity",
            "handleId": "keyh:v1:noisep2pprototype",
            "rootSeed": seed(),
            "deviceId": "dev:v1:00000000-0000-4000-8000-000000000001",
            "keyEpoch": 1,
            "createdAt": 1_700_000_000_000_u64
        })));
        let mobile_x25519 = URL_SAFE_NO_PAD
            .decode(
                identity["publicBundle"]["x25519PublicKey"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap();
        let gateway = StaticKeypair::generate().unwrap();
        let digest = [0xa5_u8; 32];
        let binding = ChannelBinding::new(
            "gw:v1:00000000-0000-4000-8000-000000000002".to_owned(),
            "dev:v1:00000000-0000-4000-8000-000000000001".to_owned(),
            1,
            1,
            [3_u8; 32],
            RouteBinding::P2p {
                p2p_binding_digest: digest,
            },
            [4_u8; 32],
            [5_u8; 32],
        )
        .unwrap();
        let start_request = |route: Value| {
            json!({
                "op": "e2ee_start",
                "keyHandle": "keyh:v1:noisep2pprototype",
                "gatewayX25519PublicKey": URL_SAFE_NO_PAD.encode(gateway.public_key().as_bytes()),
                "binding": {
                    "protocol": "Noise_IK_25519_ChaChaPoly_BLAKE2s",
                    "protocolVersion": 1,
                    "gatewayId": binding.gateway_id,
                    "deviceId": binding.device_id,
                    "gatewayKeyEpoch": binding.gateway_key_epoch,
                    "deviceKeyEpoch": binding.device_key_epoch,
                    "capabilitySetDigest": URL_SAFE_NO_PAD.encode(binding.capability_set_digest),
                    "route": route,
                    "bootstrapDigest": URL_SAFE_NO_PAD.encode(binding.bootstrap_digest),
                    "connectionNonce": URL_SAFE_NO_PAD.encode(binding.connection_nonce)
                }
            })
        };

        for invalid_route in [
            json!({ "kind": "p2p" }),
            json!({ "kind": "p2p", "p2pBindingDigest": "not-base64" }),
            json!({
                "kind": "p2p",
                "p2pBindingDigest": URL_SAFE_NO_PAD.encode([0_u8; 32])
            }),
            json!({ "kind": "unsupported" }),
        ] {
            let response = call(start_request(invalid_route));
            assert_eq!(response["ok"], false);
            assert_eq!(response["error"]["code"], "invalid_binding");
        }

        let started = result(call(start_request(json!({
            "kind": "p2p",
            "p2pBindingDigest": URL_SAFE_NO_PAD.encode(digest)
        }))));
        let handle = started["handleId"].as_str().unwrap();
        let m1 = result(call(json!({
            "op": "e2ee_create_initiator_message",
            "handleId": handle
        })));
        let mut responder = ResponderHandshake::start(&binding, &gateway).unwrap();
        responder
            .read_frame(
                &URL_SAFE_NO_PAD
                    .decode(m1["bytes"].as_str().unwrap())
                    .unwrap(),
            )
            .unwrap();
        let m2 = responder.write_frame(&[]).unwrap();
        result(call(json!({
            "op": "e2ee_accept_responder_message",
            "handleId": handle,
            "frame": URL_SAFE_NO_PAD.encode(m2)
        })));
        result(call(json!({ "op": "e2ee_finish", "handleId": handle })));
        let mut responder_session = responder
            .finish(&StaticPublicKey::from_bytes(mobile_x25519.try_into().unwrap()).unwrap())
            .unwrap();

        let sealed = result(call(json!({
            "op": "e2ee_seal",
            "handleId": handle,
            "payload": URL_SAFE_NO_PAD.encode(b"p2p-mobile-to-gateway")
        })));
        let ciphertext = URL_SAFE_NO_PAD
            .decode(sealed["bytes"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            responder_session.open(&ciphertext).unwrap(),
            b"p2p-mobile-to-gateway"
        );

        let reply = responder_session.seal(b"p2p-gateway-to-mobile").unwrap();
        let opened = result(call(json!({
            "op": "e2ee_open",
            "handleId": handle,
            "frame": URL_SAFE_NO_PAD.encode(reply)
        })));
        assert_eq!(
            URL_SAFE_NO_PAD
                .decode(opened["bytes"].as_str().unwrap())
                .unwrap(),
            b"p2p-gateway-to-mobile"
        );
    }

    #[test]
    fn ssh_authorized_key_proof_signer_is_domain_separated_and_device_bound() {
        let _guard = state_test_guard();
        let identity = result(call(json!({
            "op": "register_identity",
            "handleId": "keyh:v1:abcdefghijkl",
            "rootSeed": seed(),
            "deviceId": "dev:v1:00000000-0000-4000-8000-000000000001",
            "keyEpoch": 1,
            "createdAt": 1_700_000_000_000_u64
        })));
        let payload = json!({
            "v": 1,
            "type": "mobile-ssh-authorized-key",
            "action": "upsert",
            "gatewayId": "gw:v1:00000000-0000-4000-8000-000000000002",
            "deviceId": "dev:v1:00000000-0000-4000-8000-000000000001",
            "bootstrapDigest": "a".repeat(64),
            "route": {
                "kind": "ssh",
                "host": "win-gw.example.test",
                "port": 22222,
                "username": "sovrel-mobile-test",
                "hostKeyFingerprint": format!("SHA256:{}", "A".repeat(43)),
                "mobileProtocolPort": 19443
            },
            "routeHandle": "sshroute:v1:11111111-1111-4111-8111-111111111111",
            "keyHandle": "sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "publicKey": format!("ssh-ed25519 {}", "A".repeat(68)),
            "issuedAt": 1_800_000_000_000_u64,
            "nonce": URL_SAFE_NO_PAD.encode([7_u8; 32])
        });
        let response = result(call(json!({
            "op": "sign_ssh_authorized_key_mutation",
            "handleId": "keyh:v1:abcdefghijkl",
            "payload": payload.clone()
        })));
        let public_bytes: [u8; 32] = URL_SAFE_NO_PAD
            .decode(
                identity["publicBundle"]["ed25519PublicKey"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap()
            .try_into()
            .unwrap();
        let signature_bytes: [u8; 64] = URL_SAFE_NO_PAD
            .decode(response["signature"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let mut transcript =
            b"ai-agent-workspace/mobile-ssh-authorized-key/v1\0".to_vec();
        transcript.extend_from_slice(crate::identity::canonical_json(&payload).as_bytes());
        VerifyingKey::from_bytes(&public_bytes)
            .unwrap()
            .verify(&transcript, &Signature::from_bytes(&signature_bytes))
            .unwrap();

        let mut wrong_device = json!({
            "op": "sign_ssh_authorized_key_mutation",
            "handleId": "keyh:v1:abcdefghijkl",
            "payload": payload.clone()
        });
        wrong_device["payload"]["deviceId"] =
            json!("dev:v1:00000000-0000-4000-8000-000000000009");
        assert_eq!(
            call(wrong_device)["error"]["code"],
            "invalid_ssh_authorized_key_proof"
        );
        let mut extra_field = json!({
            "op": "sign_ssh_authorized_key_mutation",
            "handleId": "keyh:v1:abcdefghijkl",
            "payload": payload.clone()
        });
        extra_field["payload"]["unexpected"] = json!("rejected");
        assert_eq!(
            call(extra_field)["error"]["code"],
            "invalid_ssh_authorized_key_proof"
        );
    }
}
