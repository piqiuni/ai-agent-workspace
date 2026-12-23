#![forbid(unsafe_code)]

mod binding;
mod error;
mod framing;
mod handshake;
mod keys;
mod session;

#[cfg(test)]
mod tests;

pub use binding::{
    ChannelBinding, CipherSuite, DIGEST_BYTES, HandshakePrelude, NOISE_PROTOCOL,
    P2P_PROTOCOL_DOMAIN, PRELUDE_BYTES, PROTOCOL_DOMAIN, PROTOCOL_VERSION, RouteBinding,
    decode_handshake_prelude,
};
pub use error::{E2eeError, Result};
pub use framing::{
    AEAD_TAG_BYTES, Direction, MAX_APPLICATION_PAYLOAD_BYTES, MAX_HANDSHAKE_FRAME_BYTES,
    MAX_NOISE_MESSAGE_BYTES, RECORD_HEADER_BYTES, RecordHeader, Role, decode_inner_record,
    decode_outer_frame, encode_inner_record, encode_outer_frame,
};
pub use handshake::{InitiatorHandshake, ResponderHandshake};
pub use keys::{StaticKeypair, StaticPublicKey, X25519_KEY_BYTES};
pub use session::SecureSession;
