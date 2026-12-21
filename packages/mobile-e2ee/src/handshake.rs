use crate::binding::{ChannelBinding, NOISE_PROTOCOL};
use crate::error::{E2eeError, Result};
use crate::framing::{MAX_HANDSHAKE_FRAME_BYTES, Role, decode_outer_frame, encode_outer_frame};
use crate::keys::{StaticKeypair, StaticPublicKey};
use crate::session::SecureSession;
use snow::params::NoiseParams;
use snow::{Builder, HandshakeState};

const MAX_HANDSHAKE_PAYLOAD_BYTES: usize = MAX_HANDSHAKE_FRAME_BYTES - 256;

pub struct InitiatorHandshake {
    state: HandshakeState,
    expected_gateway: StaticPublicKey,
}

impl InitiatorHandshake {
    pub fn start(
        binding: &ChannelBinding,
        mobile_static: &StaticKeypair,
        gateway_static: &StaticPublicKey,
    ) -> Result<Self> {
        Self::start_internal(binding, mobile_static, gateway_static, None)
    }

    #[cfg(test)]
    pub fn start_with_fixed_ephemeral_for_testing_only(
        binding: &ChannelBinding,
        mobile_static: &StaticKeypair,
        gateway_static: &StaticPublicKey,
        ephemeral: &[u8; 32],
    ) -> Result<Self> {
        Self::start_internal(binding, mobile_static, gateway_static, Some(ephemeral))
    }

    fn start_internal(
        binding: &ChannelBinding,
        mobile_static: &StaticKeypair,
        gateway_static: &StaticPublicKey,
        ephemeral: Option<&[u8; 32]>,
    ) -> Result<Self> {
        let prologue = binding.encode_prologue()?;
        let params: NoiseParams = NOISE_PROTOCOL.parse().map_err(|_| E2eeError::NoiseInit)?;
        let mut builder = Builder::new(params);
        builder = builder
            .prologue(&prologue)
            .map_err(|_| E2eeError::NoiseInit)?;
        builder = builder
            .local_private_key(mobile_static.private_bytes())
            .map_err(|_| E2eeError::NoiseInit)?;
        builder = builder
            .remote_public_key(gateway_static.as_bytes())
            .map_err(|_| E2eeError::NoiseInit)?;
        if let Some(key) = ephemeral {
            builder = builder.fixed_ephemeral_key_for_testing_only(key);
        }
        let state = builder
            .build_initiator()
            .map_err(|_| E2eeError::NoiseInit)?;
        Ok(Self {
            state,
            expected_gateway: gateway_static.clone(),
        })
    }

    pub fn write_frame(&mut self, payload: &[u8]) -> Result<Vec<u8>> {
        if !self.state.is_my_turn() {
            return Err(E2eeError::HandshakeState);
        }
        write_handshake_message(&mut self.state, payload)
    }

    pub fn read_frame(&mut self, frame: &[u8]) -> Result<Vec<u8>> {
        if self.state.is_my_turn() {
            return Err(E2eeError::HandshakeState);
        }
        read_handshake_message(&mut self.state, frame)
    }

    pub fn finish(self) -> Result<SecureSession> {
        finish_handshake(self.state, Role::Mobile, &self.expected_gateway)
    }
}

pub struct ResponderHandshake {
    state: HandshakeState,
    binding: ChannelBinding,
}

impl ResponderHandshake {
    pub fn start(binding: &ChannelBinding, gateway_static: &StaticKeypair) -> Result<Self> {
        Self::start_internal(binding, gateway_static, None)
    }

    #[cfg(test)]
    pub fn start_with_fixed_ephemeral_for_testing_only(
        binding: &ChannelBinding,
        gateway_static: &StaticKeypair,
        ephemeral: &[u8; 32],
    ) -> Result<Self> {
        Self::start_internal(binding, gateway_static, Some(ephemeral))
    }

    fn start_internal(
        binding: &ChannelBinding,
        gateway_static: &StaticKeypair,
        ephemeral: Option<&[u8; 32]>,
    ) -> Result<Self> {
        let prologue = binding.encode_prologue()?;
        let params: NoiseParams = NOISE_PROTOCOL.parse().map_err(|_| E2eeError::NoiseInit)?;
        let mut builder = Builder::new(params);
        builder = builder
            .prologue(&prologue)
            .map_err(|_| E2eeError::NoiseInit)?;
        builder = builder
            .local_private_key(gateway_static.private_bytes())
            .map_err(|_| E2eeError::NoiseInit)?;
        if let Some(key) = ephemeral {
            builder = builder.fixed_ephemeral_key_for_testing_only(key);
        }
        let state = builder
            .build_responder()
            .map_err(|_| E2eeError::NoiseInit)?;
        Ok(Self {
            state,
            binding: binding.clone(),
        })
    }

    pub fn read_frame(&mut self, frame: &[u8]) -> Result<Vec<u8>> {
        if self.state.is_my_turn() {
            return Err(E2eeError::HandshakeState);
        }
        read_handshake_message(&mut self.state, frame)
    }

    pub fn write_frame(&mut self, payload: &[u8]) -> Result<Vec<u8>> {
        if !self.state.is_my_turn() {
            return Err(E2eeError::HandshakeState);
        }
        write_handshake_message(&mut self.state, payload)
    }

    pub fn finish(self, expected_mobile: &StaticPublicKey) -> Result<SecureSession> {
        let _binding_validated = self.binding.encode_prologue()?;
        finish_handshake(self.state, Role::Gateway, expected_mobile)
    }
}

fn write_handshake_message(state: &mut HandshakeState, payload: &[u8]) -> Result<Vec<u8>> {
    if payload.len() > MAX_HANDSHAKE_PAYLOAD_BYTES {
        return Err(E2eeError::FrameTooLarge);
    }
    let mut output = vec![0_u8; MAX_HANDSHAKE_FRAME_BYTES];
    let written = state.write_message(payload, &mut output).map_err(|error| {
        if matches!(error, snow::Error::Input) {
            E2eeError::FrameTooLarge
        } else {
            E2eeError::HandshakeState
        }
    })?;
    encode_outer_frame(&output[..written], MAX_HANDSHAKE_FRAME_BYTES)
}

fn read_handshake_message(state: &mut HandshakeState, frame: &[u8]) -> Result<Vec<u8>> {
    let message = decode_outer_frame(frame, MAX_HANDSHAKE_FRAME_BYTES)
        .map_err(|_| E2eeError::InvalidHandshakeFrame)?;
    if message.len() > MAX_HANDSHAKE_FRAME_BYTES {
        return Err(E2eeError::InvalidHandshakeFrame);
    }
    let mut output = vec![0_u8; MAX_HANDSHAKE_FRAME_BYTES];
    let written = state
        .read_message(message, &mut output)
        .map_err(|_| E2eeError::HandshakeState)?;
    output.truncate(written);
    Ok(output)
}

fn finish_handshake(
    state: HandshakeState,
    role: Role,
    expected_remote: &StaticPublicKey,
) -> Result<SecureSession> {
    if !state.is_handshake_finished() {
        return Err(E2eeError::HandshakeNotFinished);
    }
    let remote = state
        .get_remote_static()
        .ok_or(E2eeError::PeerStaticUnavailable)?;
    if remote != expected_remote.as_bytes() {
        return Err(E2eeError::RemoteStaticMismatch);
    }
    let mut handshake_hash = [0_u8; 32];
    let hash = state.get_handshake_hash();
    if hash.len() != handshake_hash.len() {
        return Err(E2eeError::NoiseInit);
    }
    handshake_hash.copy_from_slice(hash);
    let transport = state
        .into_transport_mode()
        .map_err(|_| E2eeError::HandshakeState)?;
    Ok(SecureSession::new(role, transport, handshake_hash))
}
