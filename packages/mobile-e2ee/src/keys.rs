use crate::error::{E2eeError, Result};
use std::fmt;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

pub const X25519_KEY_BYTES: usize = 32;

#[derive(Clone, PartialEq, Eq)]
pub struct StaticPublicKey([u8; X25519_KEY_BYTES]);

impl StaticPublicKey {
    pub fn from_bytes(bytes: [u8; X25519_KEY_BYTES]) -> Result<Self> {
        if bytes.iter().all(|byte| *byte == 0) {
            return Err(E2eeError::InvalidParameter("X25519 public key is zero"));
        }
        Ok(Self(bytes))
    }

    pub const fn as_bytes(&self) -> &[u8; X25519_KEY_BYTES] {
        &self.0
    }
}

impl fmt::Debug for StaticPublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "StaticPublicKey({})", hex(&self.0))
    }
}

pub struct StaticKeypair {
    private: Zeroizing<[u8; X25519_KEY_BYTES]>,
    public: StaticPublicKey,
}

impl StaticKeypair {
    pub fn from_private_bytes(private: [u8; X25519_KEY_BYTES]) -> Result<Self> {
        let secret = Zeroizing::new(private);
        if secret.iter().all(|byte| *byte == 0) {
            return Err(E2eeError::InvalidParameter("X25519 private key is zero"));
        }
        let dalek_secret = StaticSecret::from(*secret);
        let public = PublicKey::from(&dalek_secret).to_bytes();
        drop(dalek_secret);
        Ok(Self {
            private: secret,
            public: StaticPublicKey::from_bytes(public)?,
        })
    }

    pub fn generate() -> Result<Self> {
        let mut private = [0_u8; X25519_KEY_BYTES];
        getrandom::fill(&mut private).map_err(|_| E2eeError::RandomSourceUnavailable)?;
        let keypair = Self::from_private_bytes(private);
        private.fill(0);
        keypair
    }

    pub fn public_key(&self) -> StaticPublicKey {
        self.public.clone()
    }

    pub(crate) fn private_bytes(&self) -> &[u8; X25519_KEY_BYTES] {
        &self.private
    }
}

impl fmt::Debug for StaticKeypair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("StaticKeypair(<redacted>)")
    }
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
