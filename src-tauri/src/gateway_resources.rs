use std::path::Path;

pub(crate) fn mobile_noise_platform_key() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => "win32-x64",
        ("windows", "aarch64") => "win32-arm64",
        ("macos", "x86_64") => "darwin-x64",
        ("macos", "aarch64") => "darwin-arm64",
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        _ => "unsupported",
    }
}

pub(crate) fn packaged_sidecar_valid(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return path
            .metadata()
            .map(|metadata| metadata.permissions().mode() & 0o111 != 0)
            .unwrap_or(false);
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{mobile_noise_platform_key, packaged_sidecar_valid};
    use std::path::Path;

    #[test]
    fn current_build_target_maps_to_a_bundled_noise_platform() {
        assert_ne!(mobile_noise_platform_key(), "unsupported");
    }

    #[test]
    fn missing_packaged_sidecar_is_rejected() {
        assert!(!packaged_sidecar_valid(Path::new(
            "definitely-missing-noise-sidecar"
        )));
    }
}
