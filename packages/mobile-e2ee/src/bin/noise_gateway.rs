use serde_json::{Map, Value, json};
use sovrel_mobile_e2ee::{
    ChannelBinding, InitiatorHandshake, ResponderHandshake, RouteBinding, SecureSession,
    StaticKeypair, StaticPublicKey,
};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};

const BUILD_TARGET: &str = env!("SOVREL_BUILD_TARGET");

enum HandshakeSlot {
    Responder(Box<ResponderHandshake>),
    Initiator(Box<InitiatorHandshake>),
}

enum Slot {
    Handshake(HandshakeSlot),
    Session(SecureSession),
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut output = stdout.lock();
    let mut slots: HashMap<String, Slot> = HashMap::new();
    let mut next_id = 0_u64;
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let request = serde_json::from_str::<Value>(&line)
            .ok()
            .and_then(|value| value.as_object().cloned());
        let id = request
            .as_ref()
            .and_then(|value| value.get("id").and_then(Value::as_u64))
            .unwrap_or(0);
        let response = match request {
            Some(value) => handle(&value, &mut slots, &mut next_id),
            None => Err("invalid_json".to_owned()),
        };
        let message = match response {
            Ok(result) => json!({ "id": id, "ok": true, "result": result }),
            Err(error) => json!({ "id": id, "ok": false, "error": error }),
        };
        if writeln!(output, "{}", message).is_err() || output.flush().is_err() {
            break;
        }
    }
}

fn handle(
    request: &Map<String, Value>,
    slots: &mut HashMap<String, Slot>,
    next_id: &mut u64,
) -> Result<Value, String> {
    match text(request, "op")? {
        "begin" => {
            let binding = parse_binding(field(request, "binding")?)?;
            let mut private = decode_hex_fixed::<32>(text(request, "gatewayPrivateKey")?)?;
            let keypair =
                StaticKeypair::from_private_bytes(private).map_err(|_| "e2ee_key_invalid")?;
            private.fill(0);
            let handshake =
                ResponderHandshake::start(&binding, &keypair).map_err(|_| "e2ee_begin_failed")?;
            *next_id += 1;
            let handle = format!("noise-{next_id}");
            slots.insert(
                handle.clone(),
                Slot::Handshake(HandshakeSlot::Responder(Box::new(handshake))),
            );
            Ok(json!({ "handleId": handle }))
        }
        "beginInitiator" => {
            let binding = parse_binding(field(request, "binding")?)?;
            let mut private = decode_hex_fixed::<32>(text(request, "mobilePrivateKey")?)?;
            let keypair =
                StaticKeypair::from_private_bytes(private).map_err(|_| "e2ee_key_invalid")?;
            private.fill(0);
            let gateway = StaticPublicKey::from_bytes(decode_hex_fixed::<32>(text(
                request,
                "gatewayPublicKey",
            )?)?)
            .map_err(|_| "e2ee_public_key_invalid")?;
            let handshake = InitiatorHandshake::start(&binding, &keypair, &gateway)
                .map_err(|_| "e2ee_begin_failed")?;
            *next_id += 1;
            let handle = format!("noise-{next_id}");
            slots.insert(
                handle.clone(),
                Slot::Handshake(HandshakeSlot::Initiator(Box::new(handshake))),
            );
            Ok(json!({ "handleId": handle }))
        }
        "readHandshake" => {
            let handle = text(request, "handleId")?;
            let frame = decode_hex(text(request, "frame")?)?;
            let slot = slots
                .get_mut(handle)
                .ok_or_else(|| "e2ee_handle_missing".to_owned())?;
            match slot {
                Slot::Handshake(HandshakeSlot::Responder(state)) => state
                    .read_frame(&frame)
                    .map(|payload| json!({ "payload": encode_hex(&payload) }))
                    .map_err(|_| "e2ee_handshake_failed".to_owned()),
                Slot::Handshake(HandshakeSlot::Initiator(state)) => state
                    .read_frame(&frame)
                    .map(|payload| json!({ "payload": encode_hex(&payload) }))
                    .map_err(|_| "e2ee_handshake_failed".to_owned()),
                Slot::Session(_) => Err("e2ee_handshake_finished".to_owned()),
            }
        }
        "writeHandshake" => {
            let handle = text(request, "handleId")?;
            let slot = slots
                .get_mut(handle)
                .ok_or_else(|| "e2ee_handle_missing".to_owned())?;
            match slot {
                Slot::Handshake(HandshakeSlot::Responder(state)) => state
                    .write_frame(&[])
                    .map(|frame| json!({ "frame": encode_hex(&frame) }))
                    .map_err(|_| "e2ee_handshake_failed".to_owned()),
                Slot::Handshake(HandshakeSlot::Initiator(state)) => state
                    .write_frame(&[])
                    .map(|frame| json!({ "frame": encode_hex(&frame) }))
                    .map_err(|_| "e2ee_handshake_failed".to_owned()),
                Slot::Session(_) => Err("e2ee_handshake_finished".to_owned()),
            }
        }
        "finish" => {
            let handle = text(request, "handleId")?.to_owned();
            let expected = StaticPublicKey::from_bytes(decode_hex_fixed::<32>(text(
                request,
                "expectedMobilePublicKey",
            )?)?)
            .map_err(|_| "e2ee_public_key_invalid")?;
            let slot = slots
                .remove(&handle)
                .ok_or_else(|| "e2ee_handle_missing".to_owned())?;
            let Slot::Handshake(HandshakeSlot::Responder(handshake)) = slot else {
                return Err("e2ee_handshake_finished".to_owned());
            };
            let session = (*handshake)
                .finish(&expected)
                .map_err(|_| "e2ee_handshake_failed")?;
            let hash = encode_hex(session.handshake_hash());
            slots.insert(handle.clone(), Slot::Session(session));
            Ok(json!({ "handleId": handle, "handshakeHash": hash }))
        }
        "finishInitiator" => {
            let handle = text(request, "handleId")?.to_owned();
            let slot = slots
                .remove(&handle)
                .ok_or_else(|| "e2ee_handle_missing".to_owned())?;
            let Slot::Handshake(HandshakeSlot::Initiator(handshake)) = slot else {
                return Err("e2ee_handshake_finished".to_owned());
            };
            let session = (*handshake).finish().map_err(|_| "e2ee_handshake_failed")?;
            let hash = encode_hex(session.handshake_hash());
            slots.insert(handle.clone(), Slot::Session(session));
            Ok(json!({ "handleId": handle, "handshakeHash": hash }))
        }
        "seal" => {
            let handle = text(request, "handleId")?;
            let payload = decode_hex(text(request, "payload")?)?;
            let slot = slots
                .get_mut(handle)
                .ok_or_else(|| "e2ee_handle_missing".to_owned())?;
            match slot {
                Slot::Session(state) => state
                    .seal(&payload)
                    .map(|frame| json!({ "frame": encode_hex(&frame) }))
                    .map_err(|_| "e2ee_seal_failed".to_owned()),
                Slot::Handshake(_) => Err("e2ee_handshake_incomplete".to_owned()),
            }
        }
        "open" => {
            let handle = text(request, "handleId")?;
            let frame = decode_hex(text(request, "frame")?)?;
            let slot = slots
                .get_mut(handle)
                .ok_or_else(|| "e2ee_handle_missing".to_owned())?;
            match slot {
                Slot::Session(state) => state
                    .open(&frame)
                    .map(|payload| json!({ "payload": encode_hex(&payload) }))
                    .map_err(|_| "e2ee_open_failed".to_owned()),
                Slot::Handshake(_) => Err("e2ee_handshake_incomplete".to_owned()),
            }
        }
        "close" => {
            if let Some(handle) = request.get("handleId").and_then(Value::as_str) {
                slots.remove(handle);
            }
            Ok(json!({}))
        }
        "ping" => Ok(json!({ "pong": true, "buildTarget": BUILD_TARGET })),
        _ => Err("invalid_operation".to_owned()),
    }
}

fn parse_binding(value: &Value) -> Result<ChannelBinding, String> {
    let binding = value
        .as_object()
        .ok_or_else(|| "invalid_binding".to_owned())?;
    let route = binding
        .get("route")
        .and_then(Value::as_object)
        .ok_or_else(|| "invalid_binding".to_owned())?;
    let route = (|| -> Result<RouteBinding, String> {
        match text(route, "kind")? {
            "relay" => Ok(RouteBinding::Relay {
                route_id: text(route, "routeId")?.to_owned(),
            }),
            "ssh" => Ok(RouteBinding::Ssh {
                host: text(route, "host")?.to_owned(),
                port: u16_port(route, "port")?,
                username: text(route, "username")?.to_owned(),
                host_key_fingerprint: text(route, "hostKeyFingerprint")?.to_owned(),
                mobile_protocol_port: u16_port(route, "mobileProtocolPort")?,
            }),
            "p2p" => Ok(RouteBinding::P2p {
                p2p_binding_digest: decode_hex_fixed::<32>(text(route, "p2pBindingDigest")?)?,
            }),
            _ => Err("invalid_binding".to_owned()),
        }
    })()
    .map_err(|_| "invalid_binding".to_owned())?;
    ChannelBinding::new(
        text(binding, "gatewayId")?.to_owned(),
        text(binding, "deviceId")?.to_owned(),
        integer(binding, "gatewayKeyEpoch")?,
        integer(binding, "deviceKeyEpoch")?,
        decode_hex_fixed::<32>(text(binding, "capabilitySetDigest")?)?,
        route,
        decode_hex_fixed::<32>(text(binding, "bootstrapDigest")?)?,
        decode_hex_fixed::<32>(text(binding, "connectionNonce")?)?,
    )
    .map_err(|_| "invalid_binding".to_owned())
}

fn field<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a Value, String> {
    object
        .get(key)
        .ok_or_else(|| "invalid_parameter".to_owned())
}

fn text<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    field(object, key)?
        .as_str()
        .ok_or_else(|| "invalid_parameter".to_owned())
}

fn integer(object: &Map<String, Value>, key: &str) -> Result<u64, String> {
    field(object, key)?
        .as_u64()
        .ok_or_else(|| "invalid_parameter".to_owned())
}

fn u16_port(object: &Map<String, Value>, key: &str) -> Result<u16, String> {
    u16::try_from(integer(object, key)?).map_err(|_| "invalid_binding".to_owned())
}

fn decode_hex_fixed<const N: usize>(value: &str) -> Result<[u8; N], String> {
    let decoded = decode_hex(value)?;
    decoded
        .try_into()
        .map_err(|_| "invalid_parameter".to_owned())
}

fn decode_hex(value: &str) -> Result<Vec<u8>, String> {
    if !value.len().is_multiple_of(2) {
        return Err("invalid_parameter".to_owned());
    }
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len() / 2);
    for index in (0..bytes.len()).step_by(2) {
        let high = hex_nibble(bytes[index])?;
        let low = hex_nibble(bytes[index + 1])?;
        output.push((high << 4) | low);
    }
    Ok(output)
}

fn hex_nibble(value: u8) -> Result<u8, String> {
    match value {
        b'0'..=b'9' => Ok(value - b'0'),
        b'a'..=b'f' => Ok(value - b'a' + 10),
        b'A'..=b'F' => Ok(value - b'A' + 10),
        _ => Err("invalid_parameter".to_owned()),
    }
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::parse_binding;
    use serde_json::{Value, json};
    use sovrel_mobile_e2ee::{P2P_PROTOCOL_DOMAIN, RouteBinding};

    fn binding_value(route: Value) -> Value {
        json!({
            "gatewayId": "gw:v1:11111111-1111-4111-8111-111111111111",
            "deviceId": "dev:v1:22222222-2222-4222-8222-222222222222",
            "gatewayKeyEpoch": 7,
            "deviceKeyEpoch": 11,
            "capabilitySetDigest": "31".repeat(32),
            "route": route,
            "bootstrapDigest": "52".repeat(32),
            "connectionNonce": "66".repeat(32)
        })
    }

    #[test]
    fn parse_binding_accepts_p2p_domain_and_digest() {
        let parsed = parse_binding(&binding_value(json!({
            "kind": "p2p",
            "p2pBindingDigest": "ab".repeat(32)
        })))
        .expect("valid P2P binding");
        assert_eq!(
            parsed.route,
            RouteBinding::P2p {
                p2p_binding_digest: [0xab; 32]
            }
        );
        assert!(
            parsed
                .encode_prologue()
                .expect("P2P prologue")
                .starts_with(P2P_PROTOCOL_DOMAIN)
        );
    }

    #[test]
    fn parse_binding_rejects_invalid_p2p_routes() {
        for route in [
            json!({ "kind": "p2p" }),
            json!({ "kind": "p2p", "p2pBindingDigest": "zz".repeat(32) }),
            json!({ "kind": "p2p", "p2pBindingDigest": "00".repeat(32) }),
            json!({ "kind": "unsupported" }),
        ] {
            assert_eq!(
                parse_binding(&binding_value(route)),
                Err("invalid_binding".to_owned())
            );
        }
    }
}
