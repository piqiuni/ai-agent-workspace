use crate::error::{E2eeError, Result};
use crate::framing::{
    MAX_APPLICATION_PAYLOAD_BYTES, MAX_NOISE_MESSAGE_BYTES, RECORD_HEADER_BYTES, Role,
    decode_inner_record, decode_outer_frame, encode_inner_record, encode_outer_frame,
};
use snow::TransportState;
use std::fmt;

use crate::framing::AEAD_TAG_BYTES as TAGLEN;

pub struct SecureSession {
    role: Role,
    transport: Option<TransportState>,
    handshake_hash: [u8; 32],
    send_sequence: u64,
    receive_sequence: u64,
    closed: bool,
}

impl SecureSession {
    pub(crate) fn new(role: Role, transport: TransportState, handshake_hash: [u8; 32]) -> Self {
        Self {
            role,
            transport: Some(transport),
            handshake_hash,
            send_sequence: 0,
            receive_sequence: 0,
            closed: false,
        }
    }

    pub const fn role(&self) -> Role {
        self.role
    }

    pub fn handshake_hash(&self) -> &[u8; 32] {
        &self.handshake_hash
    }

    pub const fn send_sequence(&self) -> u64 {
        self.send_sequence
    }

    pub const fn receive_sequence(&self) -> u64 {
        self.receive_sequence
    }

    pub const fn is_closed(&self) -> bool {
        self.closed
    }

    pub const fn max_application_payload_bytes(&self) -> usize {
        MAX_APPLICATION_PAYLOAD_BYTES
    }

    pub fn seal(&mut self, payload: &[u8]) -> Result<Vec<u8>> {
        if self.closed || self.transport.is_none() {
            return Err(E2eeError::SessionClosed);
        }
        if payload.len() > MAX_APPLICATION_PAYLOAD_BYTES {
            self.close();
            return Err(E2eeError::FrameTooLarge);
        }
        if self.send_sequence == u64::MAX {
            self.close();
            return Err(E2eeError::SequenceExhausted);
        }
        let inner = encode_inner_record(self.role.send_direction(), self.send_sequence, payload)?;
        let mut ciphertext = vec![0_u8; inner.len() + TAGLEN];
        let transport = self.transport.as_mut().ok_or(E2eeError::SessionClosed)?;
        let written = transport
            .write_message(&inner, &mut ciphertext)
            .map_err(|_| {
                self.close();
                E2eeError::EncryptFailed
            })?;
        ciphertext.truncate(written);
        let frame = match encode_outer_frame(&ciphertext, MAX_NOISE_MESSAGE_BYTES) {
            Ok(frame) => frame,
            Err(error) => {
                self.close();
                return Err(error);
            }
        };
        self.send_sequence += 1;
        Ok(frame)
    }

    pub fn open(&mut self, frame: &[u8]) -> Result<Vec<u8>> {
        if self.closed || self.transport.is_none() {
            return Err(E2eeError::SessionClosed);
        }
        let ciphertext = match decode_outer_frame(frame, MAX_NOISE_MESSAGE_BYTES) {
            Ok(value) if value.len() >= RECORD_HEADER_BYTES + TAGLEN => value,
            Ok(_) => {
                self.close();
                return Err(E2eeError::InvalidRecordFrame);
            }
            Err(error) => {
                self.close();
                return Err(error);
            }
        };
        let mut inner = vec![0_u8; ciphertext.len()];
        let transport = self.transport.as_mut().ok_or(E2eeError::SessionClosed)?;
        let plaintext_len = transport
            .read_message(ciphertext, &mut inner)
            .map_err(|_| {
                self.close();
                E2eeError::DecryptFailed
            })?;
        inner.truncate(plaintext_len);
        let (header, payload) = match decode_inner_record(&inner) {
            Ok(value) => value,
            Err(error) => {
                self.close();
                return Err(error);
            }
        };
        if header.direction != self.role.receive_direction() {
            self.close();
            return Err(E2eeError::DirectionMismatch);
        }
        if header.sequence != self.receive_sequence {
            self.close();
            return Err(E2eeError::SequenceMismatch);
        }
        if self.receive_sequence == u64::MAX {
            self.close();
            return Err(E2eeError::SequenceExhausted);
        }
        self.receive_sequence += 1;
        Ok(payload.to_vec())
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.transport = None;
    }
}

impl Drop for SecureSession {
    fn drop(&mut self) {
        self.close();
    }
}

impl fmt::Debug for SecureSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecureSession")
            .field("role", &self.role)
            .field("send_sequence", &self.send_sequence)
            .field("receive_sequence", &self.receive_sequence)
            .field("closed", &self.closed)
            .field("state", &"<redacted>")
            .finish()
    }
}
