use crate::error::{E2eeError, Result};
use std::fmt;

pub const PROTOCOL_VERSION: u8 = 1;
pub const PROTOCOL_DOMAIN: &[u8] = b"SovrelMobileE2EE/v1\0";
pub const P2P_PROTOCOL_DOMAIN: &[u8] = b"SovrelMobileE2EE/p2p/v1\0";
pub const NOISE_PROTOCOL: &str = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
pub const PRELUDE_MAGIC: &[u8; 4] = b"SME1";
pub const PRELUDE_BYTES: usize = 40;
pub const MAX_ID_BYTES: usize = 72;
pub const MAX_ROUTE_BYTES: usize = 256;
pub const MAX_SSH_HOST_BYTES: usize = 253;
pub const MAX_SSH_USERNAME_BYTES: usize = 64;
pub const MAX_SSH_FINGERPRINT_BYTES: usize = 256;
pub const DIGEST_BYTES: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CipherSuite {
    Ik25519ChaChaPolyBlake2s = 1,
}

impl CipherSuite {
    pub const fn noise_protocol(self) -> &'static str {
        NOISE_PROTOCOL
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteBinding {
    Relay {
        route_id: String,
    },
    Ssh {
        host: String,
        port: u16,
        username: String,
        host_key_fingerprint: String,
        mobile_protocol_port: u16,
    },
    P2p {
        p2p_binding_digest: [u8; DIGEST_BYTES],
    },
}

impl RouteBinding {
    fn protocol_domain(&self) -> &'static [u8] {
        match self {
            Self::P2p { .. } => P2P_PROTOCOL_DOMAIN,
            Self::Relay { .. } | Self::Ssh { .. } => PROTOCOL_DOMAIN,
        }
    }

    fn write_canonical(&self, output: &mut Vec<u8>) -> Result<()> {
        match self {
            Self::Relay { route_id } => {
                if !valid_relay_route_id(route_id) {
                    return Err(E2eeError::InvalidParameter("invalid relay route id"));
                }
                output.push(1);
                push_lp(output, route_id.as_bytes(), MAX_ROUTE_BYTES)?;
            }
            Self::Ssh {
                host,
                port,
                username,
                host_key_fingerprint,
                mobile_protocol_port,
            } => {
                if !valid_ssh_host(host)
                    || *port == 0
                    || *port == 8060
                    || !valid_ssh_username(username)
                    || !valid_ssh_fingerprint(host_key_fingerprint)
                    || *mobile_protocol_port < 1024
                    || *mobile_protocol_port == 8060
                    || mobile_protocol_port == port
                {
                    return Err(E2eeError::InvalidParameter("invalid SSH route binding"));
                }
                let canonical_host = host.to_ascii_lowercase();
                output.push(2);
                push_lp(output, canonical_host.as_bytes(), MAX_SSH_HOST_BYTES)?;
                output.extend_from_slice(&port.to_be_bytes());
                push_lp(output, username.as_bytes(), MAX_SSH_USERNAME_BYTES)?;
                push_lp(
                    output,
                    host_key_fingerprint.as_bytes(),
                    MAX_SSH_FINGERPRINT_BYTES,
                )?;
                output.extend_from_slice(&mobile_protocol_port.to_be_bytes());
            }
            Self::P2p { p2p_binding_digest } => {
                if p2p_binding_digest.iter().all(|byte| *byte == 0) {
                    return Err(E2eeError::InvalidParameter("invalid P2P route binding"));
                }
                output.push(3);
                output.extend_from_slice(p2p_binding_digest);
            }
        }
        Ok(())
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct ChannelBinding {
    pub gateway_id: String,
    pub device_id: String,
    pub gateway_key_epoch: u64,
    pub device_key_epoch: u64,
    pub capability_set_digest: [u8; DIGEST_BYTES],
    pub route: RouteBinding,
    pub bootstrap_digest: [u8; DIGEST_BYTES],
    pub connection_nonce: [u8; DIGEST_BYTES],
}

impl ChannelBinding {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        gateway_id: String,
        device_id: String,
        gateway_key_epoch: u64,
        device_key_epoch: u64,
        capability_set_digest: [u8; DIGEST_BYTES],
        route: RouteBinding,
        bootstrap_digest: [u8; DIGEST_BYTES],
        connection_nonce: [u8; DIGEST_BYTES],
    ) -> Result<Self> {
        validate_scoped_id(&gateway_id, "gw:v1:")?;
        validate_scoped_id(&device_id, "dev:v1:")?;
        if gateway_key_epoch == 0 || device_key_epoch == 0 {
            return Err(E2eeError::InvalidParameter("key epoch must be positive"));
        }
        if connection_nonce.iter().all(|byte| *byte == 0) {
            return Err(E2eeError::InvalidParameter(
                "connection nonce must not be zero",
            ));
        }
        // Validate the route before exposing the binding.
        let mut scratch = Vec::new();
        route.write_canonical(&mut scratch)?;
        Ok(Self {
            gateway_id,
            device_id,
            gateway_key_epoch,
            device_key_epoch,
            capability_set_digest,
            route,
            bootstrap_digest,
            connection_nonce,
        })
    }

    pub fn handshake_prelude(&self) -> [u8; PRELUDE_BYTES] {
        let mut output = [0_u8; PRELUDE_BYTES];
        output[0..4].copy_from_slice(PRELUDE_MAGIC);
        output[4] = PROTOCOL_VERSION;
        output[5] = CipherSuite::Ik25519ChaChaPolyBlake2s as u8;
        output[8..40].copy_from_slice(&self.connection_nonce);
        output
    }

    pub fn encode_prologue(&self) -> Result<Vec<u8>> {
        let mut output = Vec::with_capacity(512);
        output.extend_from_slice(self.route.protocol_domain());
        output.extend_from_slice(&self.handshake_prelude());
        push_lp(&mut output, self.gateway_id.as_bytes(), MAX_ID_BYTES)?;
        push_lp(&mut output, self.device_id.as_bytes(), MAX_ID_BYTES)?;
        output.extend_from_slice(&self.gateway_key_epoch.to_be_bytes());
        output.extend_from_slice(&self.device_key_epoch.to_be_bytes());
        output.extend_from_slice(&self.capability_set_digest);
        self.route.write_canonical(&mut output)?;
        output.extend_from_slice(&self.bootstrap_digest);
        Ok(output)
    }
}

impl fmt::Debug for ChannelBinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChannelBinding")
            .field("gateway_id", &self.gateway_id)
            .field("device_id", &self.device_id)
            .field("gateway_key_epoch", &self.gateway_key_epoch)
            .field("device_key_epoch", &self.device_key_epoch)
            .field("capability_set_digest", &"<digest>")
            .field("route", &self.route)
            .field("bootstrap_digest", &"<digest>")
            .field("connection_nonce", &"<nonce>")
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HandshakePrelude {
    pub suite: CipherSuite,
    pub connection_nonce: [u8; DIGEST_BYTES],
}

pub fn decode_handshake_prelude(input: &[u8]) -> Result<HandshakePrelude> {
    if input.len() != PRELUDE_BYTES
        || &input[0..4] != PRELUDE_MAGIC
        || input[4] != PROTOCOL_VERSION
        || input[6] != 0
        || input[7] != 0
    {
        return Err(E2eeError::InvalidParameter("invalid handshake prelude"));
    }
    if input[5] != CipherSuite::Ik25519ChaChaPolyBlake2s as u8 {
        return Err(E2eeError::InvalidParameter("unsupported E2EE cipher suite"));
    }
    let mut connection_nonce = [0_u8; DIGEST_BYTES];
    connection_nonce.copy_from_slice(&input[8..40]);
    if connection_nonce.iter().all(|byte| *byte == 0) {
        return Err(E2eeError::InvalidParameter(
            "connection nonce must not be zero",
        ));
    }
    Ok(HandshakePrelude {
        suite: CipherSuite::Ik25519ChaChaPolyBlake2s,
        connection_nonce,
    })
}

fn push_lp(output: &mut Vec<u8>, value: &[u8], max: usize) -> Result<()> {
    if value.is_empty() || value.len() > max || value.len() > usize::from(u16::MAX) {
        return Err(E2eeError::InvalidParameter("encoded binding field invalid"));
    }
    output.extend_from_slice(&(value.len() as u16).to_be_bytes());
    output.extend_from_slice(value);
    Ok(())
}

fn valid_relay_route_id(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn valid_ssh_host(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SSH_HOST_BYTES
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b':' | b'[' | b']' | b'-')
        })
}

fn valid_ssh_username(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SSH_USERNAME_BYTES
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn valid_ssh_fingerprint(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SSH_FINGERPRINT_BYTES
        && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

fn validate_scoped_id(value: &str, prefix: &str) -> Result<()> {
    let Some(suffix) = value.strip_prefix(prefix) else {
        return Err(E2eeError::InvalidParameter("invalid scoped identity"));
    };
    let bytes = suffix.as_bytes();
    let valid = bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()
            }
        });
    if !valid || value.len() > MAX_ID_BYTES {
        return Err(E2eeError::InvalidParameter("invalid scoped identity"));
    }
    Ok(())
}
