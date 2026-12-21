mod identity;
mod runtime;

use serde_json::{json, Value};
use std::slice;

pub fn call_json(input: &[u8]) -> Vec<u8> {
    let response = match serde_json::from_slice::<Value>(input) {
        Ok(request) => runtime::dispatch(&request),
        Err(_) => json!({
            "ok": false,
            "error": { "code": "invalid_json" }
        }),
    };
    serde_json::to_vec(&response)
        .unwrap_or_else(|_| br#"{"ok":false,"error":{"code":"serialization_failed"}}"#.to_vec())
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
    drop(Box::from_raw(slice as *mut [u8]));
}

#[cfg(target_os = "android")]
mod android_jni {
    use jni::objects::{JByteArray, JObject};
    use jni::sys::jbyteArray;
    use jni::JNIEnv;

    #[no_mangle]
    pub extern "system" fn Java_com_sovrel_mobile_security_SovrelCoreNative_callNative(
        mut env: JNIEnv,
        _receiver: JObject,
        input: JByteArray,
    ) -> jbyteArray {
        let Ok(bytes) = env.convert_byte_array(&input) else {
            return std::ptr::null_mut();
        };
        let response = crate::call_json(&bytes);
        match env.byte_array_from_slice(&response) {
            Ok(output) => output.into_raw(),
            Err(_) => std::ptr::null_mut(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::call_json;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use serde_json::{json, Value};
    use sovrel_mobile_e2ee::{
        ChannelBinding, ResponderHandshake, RouteBinding, StaticKeypair, StaticPublicKey,
    };
    use std::sync::{Mutex, MutexGuard};

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn state_test_guard() -> MutexGuard<'static, ()> {
        let guard = TEST_LOCK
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
        let binding = ChannelBinding::new(
            "gw:v1:00000000-0000-4000-8000-000000000002".to_owned(),
            "dev:v1:00000000-0000-4000-8000-000000000001".to_owned(),
            1,
            1,
            [3_u8; 32],
            RouteBinding::Relay {
                route_id: "route-1234567890abcdef".to_owned(),
            },
            [4_u8; 32],
            [5_u8; 32],
        )
        .unwrap();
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
                "route": { "kind": "relay", "routeId": "route-1234567890abcdef" },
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
}
