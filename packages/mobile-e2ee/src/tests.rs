use crate::binding::{
    ChannelBinding, DIGEST_BYTES, NOISE_PROTOCOL, P2P_PROTOCOL_DOMAIN, PROTOCOL_DOMAIN,
    RouteBinding,
};
use crate::error::E2eeError;
use crate::framing::{
    Direction, MAX_APPLICATION_PAYLOAD_BYTES, MAX_NOISE_MESSAGE_BYTES, decode_inner_record,
    decode_outer_frame, encode_inner_record, encode_outer_frame,
};
use crate::handshake::{InitiatorHandshake, ResponderHandshake};
use crate::keys::{StaticKeypair, StaticPublicKey};
use crate::session::SecureSession;

const GATEWAY_ID: &str = "gw:v1:11111111-1111-4111-8111-111111111111";
const DEVICE_ID: &str = "dev:v1:22222222-2222-4222-8222-222222222222";
const ROUTE_ID: &str = "route_0123456789abcdef0123456789abcdef";

fn binding(connection_nonce: [u8; 32]) -> ChannelBinding {
    ChannelBinding::new(
        GATEWAY_ID.to_string(),
        DEVICE_ID.to_string(),
        7,
        11,
        [0x31; DIGEST_BYTES],
        RouteBinding::Relay {
            route_id: ROUTE_ID.to_string(),
        },
        [0x52; DIGEST_BYTES],
        connection_nonce,
    )
    .expect("valid binding")
}

fn ssh_binding(
    connection_nonce: [u8; 32],
    host: &str,
    port: u16,
    username: &str,
    host_key_fingerprint: &str,
    mobile_protocol_port: u16,
) -> ChannelBinding {
    ChannelBinding::new(
        GATEWAY_ID.to_string(),
        DEVICE_ID.to_string(),
        7,
        11,
        [0x31; DIGEST_BYTES],
        RouteBinding::Ssh {
            host: host.to_string(),
            port,
            username: username.to_string(),
            host_key_fingerprint: host_key_fingerprint.to_string(),
            mobile_protocol_port,
        },
        [0x52; DIGEST_BYTES],
        connection_nonce,
    )
    .expect("valid SSH binding")
}

fn p2p_binding(connection_nonce: [u8; 32], p2p_binding_digest: [u8; 32]) -> ChannelBinding {
    ChannelBinding::new(
        GATEWAY_ID.to_string(),
        DEVICE_ID.to_string(),
        7,
        11,
        [0x31; DIGEST_BYTES],
        RouteBinding::P2p { p2p_binding_digest },
        [0x52; DIGEST_BYTES],
        connection_nonce,
    )
    .expect("valid P2P binding")
}

fn keypair(byte: u8) -> StaticKeypair {
    StaticKeypair::from_private_bytes([byte; 32]).expect("valid fixed key")
}

fn deterministic_sessions() -> (SecureSession, SecureSession, Vec<u8>, Vec<u8>) {
    let mobile_keys = keypair(0x11);
    let gateway_keys = keypair(0x22);
    let binding = binding([0x66; 32]);
    let mut initiator = InitiatorHandshake::start_with_fixed_ephemeral_for_testing_only(
        &binding,
        &mobile_keys,
        &gateway_keys.public_key(),
        &[0x33; 32],
    )
    .expect("initiator");
    let mut responder = ResponderHandshake::start_with_fixed_ephemeral_for_testing_only(
        &binding,
        &gateway_keys,
        &[0x44; 32],
    )
    .expect("responder");
    let first = initiator.write_frame(b"").expect("first handshake frame");
    assert!(responder.read_frame(&first).expect("read first").is_empty());
    let second = responder.write_frame(b"").expect("second handshake frame");
    assert!(
        initiator
            .read_frame(&second)
            .expect("read second")
            .is_empty()
    );
    let mobile = initiator.finish().expect("mobile session");
    let gateway = responder
        .finish(&mobile_keys.public_key())
        .expect("gateway session");
    (mobile, gateway, first, second)
}

fn random_sessions() -> (SecureSession, SecureSession) {
    let mobile_keys = keypair(0x41);
    let gateway_keys = keypair(0x42);
    let binding = binding([0x77; 32]);
    let mut initiator =
        InitiatorHandshake::start(&binding, &mobile_keys, &gateway_keys.public_key())
            .expect("initiator");
    let mut responder = ResponderHandshake::start(&binding, &gateway_keys).expect("responder");
    let first = initiator.write_frame(b"").expect("first handshake frame");
    responder.read_frame(&first).expect("read first");
    let second = responder.write_frame(b"").expect("second handshake frame");
    initiator.read_frame(&second).expect("read second");
    let mobile = initiator.finish().expect("mobile session");
    let gateway = responder
        .finish(&mobile_keys.public_key())
        .expect("gateway session");
    (mobile, gateway)
}

#[test]
fn deterministic_noise_ik_vector_matches_frozen_fixture() {
    let (mut mobile, mut gateway, first, second) = deterministic_sessions();
    assert_eq!(mobile.handshake_hash(), gateway.handshake_hash());
    let client_payload = b"hello through relay";
    let client_frame = mobile.seal(client_payload).expect("client seal");
    assert_eq!(
        gateway.open(&client_frame).expect("gateway open"),
        client_payload
    );
    let gateway_payload = b"ack";
    let gateway_frame = gateway.seal(gateway_payload).expect("gateway seal");
    assert_eq!(
        mobile.open(&gateway_frame).expect("mobile open"),
        gateway_payload
    );
    let b = binding([0x66; 32]);
    let actual = serde_json::json!({
        "protocol_version": 1,
        "noise_protocol": NOISE_PROTOCOL,
        "suite": 1,
        "prelude_hex": hex(&b.handshake_prelude()),
        "prologue_hex": hex(&b.encode_prologue().expect("prologue")),
        "handshake_hash_hex": hex(mobile.handshake_hash()),
        "handshake_m1_hex": hex(&first),
        "handshake_m2_hex": hex(&second),
        "client_payload_hex": hex(client_payload),
        "client_frame_hex": hex(&client_frame),
        "gateway_payload_hex": hex(gateway_payload),
        "gateway_frame_hex": hex(&gateway_frame)
    });
    let expected: serde_json::Value =
        serde_json::from_str(include_str!("../vectors/noise-ik-v1.json")).unwrap();
    assert_eq!(actual, expected);
}

#[test]
fn handshake_rejects_tamper_wrong_identity_and_binding_drift() {
    let mobile_keys = keypair(0x11);
    let gateway_keys = keypair(0x22);
    let wrong_device = keypair(0x23).public_key();
    let base = binding([0x66; 32]);

    let mut initiator = InitiatorHandshake::start(&base, &mobile_keys, &gateway_keys.public_key())
        .expect("initiator");
    let mut responder = ResponderHandshake::start(&base, &gateway_keys).expect("responder");
    let mut first = initiator.write_frame(b"").expect("first frame");
    let last = first.len() - 1;
    first[last] ^= 1;
    assert!(matches!(
        responder.read_frame(&first),
        Err(E2eeError::HandshakeState)
    ));

    let mut initiator = InitiatorHandshake::start(&base, &mobile_keys, &gateway_keys.public_key())
        .expect("initiator");
    let mut responder = ResponderHandshake::start(&base, &gateway_keys).expect("responder");
    let first = initiator.write_frame(b"").expect("first frame");
    responder.read_frame(&first).expect("valid first");
    let second = responder.write_frame(b"").expect("second frame");
    initiator.read_frame(&second).expect("valid second");
    let _mobile = initiator.finish().expect("session");
    assert!(matches!(
        responder.finish(&wrong_device),
        Err(E2eeError::RemoteStaticMismatch)
    ));

    let mut changed = binding([0x67; 32]);
    changed.gateway_key_epoch += 1;
    let mut initiator = InitiatorHandshake::start(&base, &mobile_keys, &gateway_keys.public_key())
        .expect("initiator");
    let mut responder = ResponderHandshake::start(&changed, &gateway_keys).expect("responder");
    let first = initiator.write_frame(b"").expect("first frame");
    assert!(matches!(
        responder.read_frame(&first),
        Err(E2eeError::HandshakeState)
    ));
}

#[test]
fn ssh_route_binding_binds_full_route_identity() {
    let mobile_keys = keypair(0x11);
    let gateway_keys = keypair(0x22);
    let fingerprint = format!("SHA256:{}", "A".repeat(43));
    let base = ssh_binding(
        [0x66; 32],
        "win-gw.example.test",
        22_222,
        "sovrel-mobile",
        &fingerprint,
        19_443,
    );
    let canonical_case = ssh_binding(
        [0x66; 32],
        "WIN-GW.EXAMPLE.TEST",
        22_222,
        "sovrel-mobile",
        &fingerprint,
        19_443,
    );
    assert_eq!(
        base.encode_prologue().expect("base prologue"),
        canonical_case
            .encode_prologue()
            .expect("canonical prologue")
    );

    let variants = [
        ssh_binding(
            [0x66; 32],
            "other-gw.example.test",
            22_222,
            "sovrel-mobile",
            &fingerprint,
            19_443,
        ),
        ssh_binding(
            [0x66; 32],
            "win-gw.example.test",
            22_223,
            "sovrel-mobile",
            &fingerprint,
            19_443,
        ),
        ssh_binding(
            [0x66; 32],
            "win-gw.example.test",
            22_222,
            "sovrel-other",
            &fingerprint,
            19_443,
        ),
        ssh_binding(
            [0x66; 32],
            "win-gw.example.test",
            22_222,
            "sovrel-mobile",
            &format!("SHA256:{}", "B".repeat(43)),
            19_443,
        ),
        ssh_binding(
            [0x66; 32],
            "win-gw.example.test",
            22_222,
            "sovrel-mobile",
            &fingerprint,
            19_444,
        ),
    ];
    for changed in variants {
        let mut initiator =
            InitiatorHandshake::start(&base, &mobile_keys, &gateway_keys.public_key())
                .expect("initiator");
        let mut responder = ResponderHandshake::start(&changed, &gateway_keys).expect("responder");
        let first = initiator.write_frame(b"").expect("initiator frame");
        assert!(matches!(
            responder.read_frame(&first),
            Err(E2eeError::HandshakeState)
        ));
    }

    assert!(
        ChannelBinding::new(
            GATEWAY_ID.to_string(),
            DEVICE_ID.to_string(),
            7,
            11,
            [0x31; DIGEST_BYTES],
            RouteBinding::Ssh {
                host: "win-gw.example.test".to_string(),
                port: 22_222,
                username: "sovrel-mobile".to_string(),
                host_key_fingerprint: fingerprint,
                mobile_protocol_port: 8060,
            },
            [0x52; DIGEST_BYTES],
            [0x66; 32],
        )
        .is_err()
    );
}

#[test]
fn p2p_route_uses_p2p_domain_and_binds_final_digest() {
    assert_eq!(P2P_PROTOCOL_DOMAIN, b"SovrelMobileE2EE/p2p/v1\0");
    let digest = [0xa5; DIGEST_BYTES];
    let p2p = p2p_binding([0x66; DIGEST_BYTES], digest);
    let prologue = p2p.encode_prologue().expect("P2P prologue");
    assert!(prologue.starts_with(P2P_PROTOCOL_DOMAIN));
    let route_offset = prologue.len() - DIGEST_BYTES - (1 + DIGEST_BYTES);
    assert_eq!(&prologue[route_offset..route_offset + 1], &[3]);
    assert_eq!(
        &prologue[route_offset + 1..route_offset + 1 + DIGEST_BYTES],
        &digest
    );

    let changed = p2p_binding([0x66; DIGEST_BYTES], [0xa6; DIGEST_BYTES]);
    assert_ne!(
        prologue,
        changed.encode_prologue().expect("changed P2P prologue")
    );
    assert_ne!(
        prologue,
        binding([0x66; DIGEST_BYTES])
            .encode_prologue()
            .expect("relay prologue")
    );
    assert!(
        ChannelBinding::new(
            GATEWAY_ID.to_string(),
            DEVICE_ID.to_string(),
            7,
            11,
            [0x31; DIGEST_BYTES],
            RouteBinding::P2p {
                p2p_binding_digest: [0; DIGEST_BYTES],
            },
            [0x52; DIGEST_BYTES],
            [0x66; DIGEST_BYTES],
        )
        .is_err()
    );

    let mobile_keys = keypair(0x11);
    let gateway_keys = keypair(0x22);
    let mut initiator = InitiatorHandshake::start(&p2p, &mobile_keys, &gateway_keys.public_key())
        .expect("P2P initiator");
    let mut wrong_responder =
        ResponderHandshake::start(&changed, &gateway_keys).expect("changed responder");
    let first = initiator.write_frame(b"").expect("P2P first frame");
    assert!(matches!(
        wrong_responder.read_frame(&first),
        Err(E2eeError::HandshakeState)
    ));

    let mut initiator = InitiatorHandshake::start(&p2p, &mobile_keys, &gateway_keys.public_key())
        .expect("P2P initiator");
    let mut responder = ResponderHandshake::start(&p2p, &gateway_keys).expect("P2P responder");
    let first = initiator.write_frame(b"").expect("P2P first frame");
    assert!(responder.read_frame(&first).expect("read first").is_empty());
    let second = responder.write_frame(b"").expect("P2P second frame");
    assert!(
        initiator
            .read_frame(&second)
            .expect("read second")
            .is_empty()
    );
    let mut mobile = initiator.finish().expect("P2P mobile session");
    let mut gateway = responder
        .finish(&mobile_keys.public_key())
        .expect("P2P gateway session");
    let client_payload = b"hello through p2p noise";
    let frame = mobile.seal(client_payload).expect("P2P seal");
    assert_eq!(gateway.open(&frame).expect("P2P open"), client_payload);
    let reply = gateway.seal(b"p2p ack").expect("P2P reply seal");
    assert_eq!(mobile.open(&reply).expect("P2P reply open"), b"p2p ack");
}

#[test]
fn record_layer_rejects_tamper_replay_reorder_and_cross_role() {
    let (mut mobile, mut gateway, _, _) = deterministic_sessions();
    let frame = mobile.seal(b"one").expect("seal");
    assert_eq!(gateway.open(&frame).expect("open"), b"one");
    assert!(matches!(
        gateway.open(&frame),
        Err(E2eeError::DecryptFailed | E2eeError::SequenceMismatch)
    ));
    assert!(gateway.is_closed());

    let (mut mobile, mut gateway, _, _) = deterministic_sessions();
    let first = mobile.seal(b"first").expect("seal first");
    let second = mobile.seal(b"second").expect("seal second");
    assert!(gateway.open(&second).is_err());
    assert!(gateway.is_closed());

    let (mut mobile, mut gateway, _, _) = deterministic_sessions();
    let mut tampered = mobile.seal(b"integrity").expect("seal");
    let last = tampered.len() - 1;
    tampered[last] ^= 0x80;
    assert_eq!(gateway.open(&tampered), Err(E2eeError::DecryptFailed));
    assert!(gateway.is_closed());

    let (mut mobile, _, _, _) = deterministic_sessions();
    let frame = mobile.seal(b"wrong receiver").expect("seal");
    let (_, mut wrong_receiver) = random_sessions();
    assert!(matches!(
        wrong_receiver.open(&frame),
        Err(E2eeError::DecryptFailed)
    ));
    let _ = first;
}

#[test]
fn record_layer_honors_noise_size_limit_and_closes_on_oversize() {
    let (mut mobile, mut gateway, _, _) = deterministic_sessions();
    assert_eq!(MAX_NOISE_MESSAGE_BYTES, 65_535);
    assert_eq!(MAX_APPLICATION_PAYLOAD_BYTES, 65_507);
    let maximum = vec![0x5a; MAX_APPLICATION_PAYLOAD_BYTES];
    let frame = mobile.seal(&maximum).expect("seal maximum");
    assert_eq!(frame.len(), MAX_NOISE_MESSAGE_BYTES + 4);
    assert_eq!(frame.len(), 65_539);
    assert_eq!(gateway.open(&frame).expect("open maximum"), maximum);
    let too_large = vec![0_u8; MAX_APPLICATION_PAYLOAD_BYTES + 1];
    assert_eq!(mobile.seal(&too_large), Err(E2eeError::FrameTooLarge));
    assert!(mobile.is_closed());
    assert_eq!(
        encode_outer_frame(
            &vec![0_u8; MAX_NOISE_MESSAGE_BYTES + 1],
            MAX_NOISE_MESSAGE_BYTES
        ),
        Err(E2eeError::FrameTooLarge)
    );
}

#[test]
fn framing_and_binding_validation_fail_closed() {
    let inner = encode_inner_record(Direction::MobileToGateway, 42, b"payload").unwrap();
    let (header, payload) = decode_inner_record(&inner).unwrap();
    assert_eq!(header.direction, Direction::MobileToGateway);
    assert_eq!(header.sequence, 42);
    assert_eq!(payload, b"payload");
    let mut malformed = inner;
    malformed[0] = 2;
    assert_eq!(
        decode_inner_record(&malformed),
        Err(E2eeError::InvalidRecord)
    );

    let outer = encode_outer_frame(b"abc", 10).unwrap();
    assert_eq!(decode_outer_frame(&outer, 10).unwrap(), b"abc");
    assert_eq!(decode_outer_frame(&outer, 2), Err(E2eeError::FrameTooLarge));
    assert_eq!(
        encode_outer_frame(&[0; 4], 3),
        Err(E2eeError::FrameTooLarge)
    );

    assert!(
        ChannelBinding::new(
            GATEWAY_ID.to_string(),
            DEVICE_ID.to_string(),
            0,
            1,
            [0; 32],
            RouteBinding::Relay {
                route_id: ROUTE_ID.to_string()
            },
            [0; 32],
            [1; 32]
        )
        .is_err()
    );
    assert!(matches!(
        StaticPublicKey::from_bytes([0; 32]),
        Err(E2eeError::InvalidParameter(_))
    ));
    assert_eq!(format!("{:?}", keypair(0x11)), "StaticKeypair(<redacted>)");
    assert_eq!(
        format!("{:?}", keypair(0x11).public_key()),
        format!(
            "StaticPublicKey({})",
            hex(keypair(0x11).public_key().as_bytes())
        )
    );
    assert!(PROTOCOL_DOMAIN.starts_with(b"SovrelMobileE2EE"));
}

#[test]
fn close_invalidates_session_without_rekey_or_reuse() {
    let (mut mobile, mut gateway, _, _) = deterministic_sessions();
    let frame = mobile.seal(b"before close").expect("seal");
    mobile.close();
    assert_eq!(mobile.seal(b"after close"), Err(E2eeError::SessionClosed));
    assert!(gateway.open(&frame).is_ok());
    assert_eq!(gateway.open(&frame), Err(E2eeError::DecryptFailed));
}

fn hex(bytes: &[u8]) -> String {
    const TABLE: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(TABLE[(byte >> 4) as usize] as char);
        output.push(TABLE[(byte & 0x0f) as usize] as char);
    }
    output
}
