use crate::error::{E2eeError, Result};
pub const OUTER_LENGTH_BYTES: usize = 4;
pub const MAX_NOISE_MESSAGE_BYTES: usize = 65_535;
pub const AEAD_TAG_BYTES: usize = 16;
pub const MAX_HANDSHAKE_FRAME_BYTES: usize = 4096;
pub const RECORD_VERSION: u8 = 1;
pub const RECORD_HEADER_BYTES: usize = 12;
pub const MAX_APPLICATION_PAYLOAD_BYTES: usize =
    MAX_NOISE_MESSAGE_BYTES - AEAD_TAG_BYTES - RECORD_HEADER_BYTES;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Mobile,
    Gateway,
}

impl Role {
    pub(crate) const fn send_direction(self) -> Direction {
        match self {
            Self::Mobile => Direction::MobileToGateway,
            Self::Gateway => Direction::GatewayToMobile,
        }
    }

    pub(crate) const fn receive_direction(self) -> Direction {
        match self {
            Self::Mobile => Direction::GatewayToMobile,
            Self::Gateway => Direction::MobileToGateway,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Direction {
    MobileToGateway = 1,
    GatewayToMobile = 2,
}

impl Direction {
    fn from_wire(value: u8) -> Result<Self> {
        match value {
            1 => Ok(Self::MobileToGateway),
            2 => Ok(Self::GatewayToMobile),
            _ => Err(E2eeError::InvalidRecord),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecordHeader {
    pub direction: Direction,
    pub sequence: u64,
}

pub fn encode_outer_frame(payload: &[u8], max_payload: usize) -> Result<Vec<u8>> {
    if payload.is_empty() {
        return Err(E2eeError::InvalidRecordFrame);
    }
    if payload.len() > max_payload || payload.len() > (u32::MAX as usize) {
        return Err(E2eeError::FrameTooLarge);
    }
    let mut output = Vec::with_capacity(OUTER_LENGTH_BYTES + payload.len());
    output.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    output.extend_from_slice(payload);
    Ok(output)
}

pub fn decode_outer_frame(input: &[u8], max_payload: usize) -> Result<&[u8]> {
    if input.len() <= OUTER_LENGTH_BYTES {
        return Err(E2eeError::InvalidRecordFrame);
    }
    let mut length_bytes = [0_u8; OUTER_LENGTH_BYTES];
    length_bytes.copy_from_slice(&input[..OUTER_LENGTH_BYTES]);
    let declared = u32::from_be_bytes(length_bytes) as usize;
    if declared == 0 || declared > max_payload {
        return Err(if declared > max_payload {
            E2eeError::FrameTooLarge
        } else {
            E2eeError::InvalidRecordFrame
        });
    }
    if input.len() != OUTER_LENGTH_BYTES + declared {
        return Err(E2eeError::InvalidRecordFrame);
    }
    Ok(&input[OUTER_LENGTH_BYTES..])
}

pub fn encode_inner_record(direction: Direction, sequence: u64, payload: &[u8]) -> Result<Vec<u8>> {
    if payload.len() > MAX_APPLICATION_PAYLOAD_BYTES {
        return Err(E2eeError::FrameTooLarge);
    }
    let mut output = Vec::with_capacity(RECORD_HEADER_BYTES + payload.len());
    output.push(RECORD_VERSION);
    output.push(direction as u8);
    output.extend_from_slice(&0_u16.to_be_bytes());
    output.extend_from_slice(&sequence.to_be_bytes());
    output.extend_from_slice(payload);
    Ok(output)
}

pub fn decode_inner_record(input: &[u8]) -> Result<(RecordHeader, &[u8])> {
    if input.len() < RECORD_HEADER_BYTES || input[0] != RECORD_VERSION {
        return Err(E2eeError::InvalidRecord);
    }
    if input[2] != 0 || input[3] != 0 {
        return Err(E2eeError::InvalidRecord);
    }
    let direction = Direction::from_wire(input[1])?;
    let mut sequence_bytes = [0_u8; 8];
    sequence_bytes.copy_from_slice(&input[4..12]);
    Ok((
        RecordHeader {
            direction,
            sequence: u64::from_be_bytes(sequence_bytes),
        },
        &input[RECORD_HEADER_BYTES..],
    ))
}
