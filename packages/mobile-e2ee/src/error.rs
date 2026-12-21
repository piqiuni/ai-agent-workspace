use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum E2eeError {
    InvalidParameter(&'static str),
    RandomSourceUnavailable,
    NoiseInit,
    HandshakeState,
    HandshakeNotFinished,
    PeerStaticUnavailable,
    RemoteStaticMismatch,
    InvalidHandshakeFrame,
    InvalidRecordFrame,
    FrameTooLarge,
    EncryptFailed,
    DecryptFailed,
    InvalidRecord,
    DirectionMismatch,
    SequenceMismatch,
    SequenceExhausted,
    SessionClosed,
}

impl E2eeError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::InvalidParameter(_) => "invalid_parameter",
            Self::RandomSourceUnavailable => "random_source_unavailable",
            Self::NoiseInit => "noise_init_failed",
            Self::HandshakeState => "handshake_state_invalid",
            Self::HandshakeNotFinished => "handshake_not_finished",
            Self::PeerStaticUnavailable => "peer_static_unavailable",
            Self::RemoteStaticMismatch => "remote_static_mismatch",
            Self::InvalidHandshakeFrame => "invalid_handshake_frame",
            Self::InvalidRecordFrame => "invalid_record_frame",
            Self::FrameTooLarge => "frame_too_large",
            Self::EncryptFailed => "record_encrypt_failed",
            Self::DecryptFailed => "record_decrypt_failed",
            Self::InvalidRecord => "invalid_record",
            Self::DirectionMismatch => "record_direction_mismatch",
            Self::SequenceMismatch => "record_sequence_mismatch",
            Self::SequenceExhausted => "record_sequence_exhausted",
            Self::SessionClosed => "session_closed",
        }
    }
}

impl fmt::Display for E2eeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidParameter(detail) => write!(f, "invalid parameter: {detail}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for E2eeError {}

pub type Result<T> = std::result::Result<T, E2eeError>;
