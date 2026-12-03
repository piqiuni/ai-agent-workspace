//! Fixed-shape server challenge validation.
//!
//! No challenge endpoint exists yet. This command validates the complete shape
//! and then fails closed without loading keys or returning signature bytes.

use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use tauri::WebviewWindow;

use crate::device_pairing::{DeviceCommandError, loopback_origin_allowed};

pub(crate) const DEVICE_CHALLENGE_DOMAIN: &str = "ai-agent-workspace/device-challenge/v1";
pub(crate) const DEVICE_CHALLENGE_PURPOSE: &str = "device-authentication";
pub(crate) const DEVICE_CHALLENGE_AUDIENCE: &str = "ai-agent-workspace-hub";
const MAX_CHALLENGE_LIFETIME_MS: u64 = 10 * 60 * 1000;

type CommandResult<T> = Result<T, DeviceCommandError>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceChallenge {
    pub domain: String,
    pub purpose: String,
    pub audience: String,
    pub nonce: String,
    pub expires_at: u64,
}

#[derive(Debug, Clone)]
struct ChallengeInvalid;

impl ChallengeInvalid {
    fn into_error(self) -> DeviceCommandError {
        DeviceCommandError::new("challenge_invalid")
    }
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn device_sign_challenge(
    window: WebviewWindow,
    challenge: DeviceChallenge,
) -> CommandResult<()> {
    let url = window
        .url()
        .map_err(|_| DeviceCommandError::new("ipc_origin_rejected"))?;
    if !loopback_origin_allowed(&url) {
        return Err(DeviceCommandError::new("ipc_origin_rejected"));
    }
    challenge_result(&challenge, now_millis()?)
}

fn challenge_result(challenge: &DeviceChallenge, now: u64) -> CommandResult<()> {
    validate_challenge(challenge, now).map_err(ChallengeInvalid::into_error)?;
    Err(DeviceCommandError::new("challenge_endpoint_unavailable"))
}

fn validate_challenge(challenge: &DeviceChallenge, now: u64) -> Result<(), ChallengeInvalid> {
    if challenge.domain != DEVICE_CHALLENGE_DOMAIN
        || challenge.purpose != DEVICE_CHALLENGE_PURPOSE
        || challenge.audience != DEVICE_CHALLENGE_AUDIENCE
        || !valid_nonce(&challenge.nonce)
        || challenge.expires_at <= now
        || challenge.expires_at > now + MAX_CHALLENGE_LIFETIME_MS
    {
        return Err(ChallengeInvalid);
    }
    Ok(())
}

fn valid_nonce(value: &str) -> bool {
    value.len() >= 16
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

fn now_millis() -> CommandResult<u64> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| DeviceCommandError::new("clock_unavailable"))?
        .as_millis();
    if millis == 0 || millis > 9_007_199_254_740_991 {
        return Err(DeviceCommandError::new("clock_unavailable"));
    }
    Ok(millis as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(now: u64) -> DeviceChallenge {
        DeviceChallenge {
            domain: DEVICE_CHALLENGE_DOMAIN.to_string(),
            purpose: DEVICE_CHALLENGE_PURPOSE.to_string(),
            audience: DEVICE_CHALLENGE_AUDIENCE.to_string(),
            nonce: "nonce-0123456789abcdef".to_string(),
            expires_at: now + 60_000,
        }
    }

    #[test]
    fn fixed_challenge_shape_validates() {
        let now = 1_700_000_000_000;
        assert!(validate_challenge(&fixture(now), now).is_ok());
        assert_eq!(
            challenge_result(&fixture(now), now).unwrap_err().code,
            "challenge_endpoint_unavailable"
        );
    }

    #[test]
    fn challenge_rejects_wrong_domain_purpose_audience_nonce_and_expiry() {
        let now = 1_700_000_000_000;
        let mut wrong_domain = fixture(now);
        wrong_domain.domain = "other-domain".to_string();
        assert!(validate_challenge(&wrong_domain, now).is_err());

        let mut wrong_purpose = fixture(now);
        wrong_purpose.purpose = "other-purpose".to_string();
        assert!(validate_challenge(&wrong_purpose, now).is_err());

        let mut wrong_audience = fixture(now);
        wrong_audience.audience = "other-audience".to_string();
        assert!(validate_challenge(&wrong_audience, now).is_err());

        let mut short_nonce = fixture(now);
        short_nonce.nonce = "short".to_string();
        assert!(validate_challenge(&short_nonce, now).is_err());

        let mut unsafe_nonce = fixture(now);
        unsafe_nonce.nonce = "nonce with spaces 0123456789".to_string();
        assert!(validate_challenge(&unsafe_nonce, now).is_err());

        let mut expired = fixture(now);
        expired.expires_at = now;
        assert!(validate_challenge(&expired, now).is_err());

        let mut too_long = fixture(now);
        too_long.expires_at = now + MAX_CHALLENGE_LIFETIME_MS + 1;
        assert!(validate_challenge(&too_long, now).is_err());
    }
}
