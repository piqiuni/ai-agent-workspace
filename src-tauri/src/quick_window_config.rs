use crate::desktop_diagnostics::{QUICK_COMPOSE_SHORTCUT_LABEL, QuickComposeShortcutStatus};
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf};
use tauri::{AppHandle, Manager};

const CONFIG_FILE_NAME: &str = "quick-window.json";
pub const MIN_WIDTH: f64 = 380.0;
pub const MIN_HEIGHT: f64 = 140.0;
pub const DEFAULT_COMPACT_WIDTH: f64 = 640.0;
pub const DEFAULT_COMPACT_HEIGHT: f64 = 196.0;
pub const DEFAULT_EXPANDED_WIDTH: f64 = 660.0;
pub const DEFAULT_EXPANDED_HEIGHT: f64 = 580.0;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickWindowBounds {
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub compact_width: f64,
    pub compact_height: f64,
    pub expanded_width: f64,
    pub expanded_height: f64,
    #[serde(default)]
    pub compact_aspect_ratio: Option<f64>,
    #[serde(default)]
    pub expanded_aspect_ratio: Option<f64>,
}

impl Default for QuickWindowBounds {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            compact_width: DEFAULT_COMPACT_WIDTH,
            compact_height: DEFAULT_COMPACT_HEIGHT,
            expanded_width: DEFAULT_EXPANDED_WIDTH,
            expanded_height: DEFAULT_EXPANDED_HEIGHT,
            compact_aspect_ratio: compute_aspect_ratio(DEFAULT_COMPACT_WIDTH, DEFAULT_COMPACT_HEIGHT),
            expanded_aspect_ratio: compute_aspect_ratio(
                DEFAULT_EXPANDED_WIDTH,
                DEFAULT_EXPANDED_HEIGHT,
            ),
        }
    }
}

pub fn compute_aspect_ratio(width: f64, height: f64) -> Option<f64> {
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return None;
    }
    let ratio = width / height;
    if !(0.25..=6.0).contains(&ratio) {
        return None;
    }
    Some((ratio * 1000.0).round() / 1000.0)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickWindowRuntimeConfig {
    pub enabled: bool,
    pub shortcut: String,
    pub always_on_top: bool,
    pub hide_on_blur_when_unpinned: bool,
    pub remember_bounds: bool,
    pub start_compact: bool,
    pub bounds: QuickWindowBounds,
}

impl Default for QuickWindowRuntimeConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            shortcut: QUICK_COMPOSE_SHORTCUT_LABEL.to_string(),
            always_on_top: true,
            hide_on_blur_when_unpinned: true,
            remember_bounds: true,
            start_compact: true,
            bounds: QuickWindowBounds::default(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickWindowState {
    pub shortcut_status: QuickComposeShortcutStatus,
    pub enabled: bool,
    pub shortcut: String,
    /// Last background summon result. Cleared after a successful summon.
    pub last_hotkey_error: Option<String>,
    pub last_hotkey_at: Option<i64>,
    pub pinned: bool,
    pub visible: bool,
    pub expanded: bool,
    pub hide_on_blur_when_unpinned: bool,
    pub remember_bounds: bool,
    pub start_compact: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickWindowOpenSessionPayload {
    pub host_id: String,
    pub session_id: String,
}

/// Normalizes a user-supplied shortcut into `(tauri_spec, display_label)`.
/// Requires at least one modifier key and a non-modifier trigger key so OS-wide
/// single-key bindings are rejected cleanly.
pub fn normalize_and_validate_hotkey(raw: &str) -> Result<(String, String), String> {
    normalize_and_validate_hotkey_for(raw, cfg!(target_os = "windows"))
}

pub(crate) fn normalize_and_validate_hotkey_for(
    raw: &str,
    is_windows: bool,
) -> Result<(String, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Shortcut cannot be empty".to_string());
    }
    let parts: Vec<&str> = trimmed
        .split('+')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if parts.len() < 2 {
        return Err("Global shortcut must include at least one modifier key".to_string());
    }

    let mut has_ctrl = false;
    let mut has_alt = false;
    let mut has_shift = false;
    let mut has_super = false;
    let mut key_pair: Option<(&'static str, String)> = None;

    for token in parts {
        match token.to_ascii_lowercase().as_str() {
            "ctrl" | "control" | "cmdorctrl" | "commandorcontrol" => has_ctrl = true,
            "alt" | "option" => has_alt = true,
            "shift" => has_shift = true,
            "super" | "meta" | "win" | "cmd" | "command" => has_super = true,
            _ => {
                if key_pair.is_some() {
                    return Err("Global shortcut can specify only one trigger key".to_string());
                }
                key_pair = Some(normalize_trigger_key(token)?);
            }
        }
    }

    if !(has_ctrl || has_alt || has_shift || has_super) {
        return Err("Global shortcut requires Ctrl, Alt, Shift, or Super".to_string());
    }
    let (spec_key, label_key) =
        key_pair.ok_or_else(|| "Global shortcut requires a non-modifier trigger key".to_string())?;

    let mut spec_tokens: Vec<&str> = Vec::new();
    let mut label_tokens: Vec<String> = Vec::new();
    if has_ctrl {
        spec_tokens.push("CTRL");
        label_tokens.push("Ctrl".to_string());
    }
    if has_alt {
        spec_tokens.push("ALT");
        label_tokens.push("Alt".to_string());
    }
    if has_super {
        spec_tokens.push("SUPER");
        label_tokens.push(if is_windows { "Win" } else { "Super" }.to_string());
    }
    if has_shift {
        spec_tokens.push("SHIFT");
        label_tokens.push("Shift".to_string());
    }
    spec_tokens.push(spec_key);
    label_tokens.push(label_key);
    Ok((spec_tokens.join("+"), label_tokens.join("+")))
}

/// Returns true when the shortcut matches the Windows 11 Copilot hardware key
/// chord (`Win+Shift+F23` / `Super+Shift+F23`).
pub fn is_windows_copilot_shortcut(raw: &str) -> bool {
    matches!(
        normalize_and_validate_hotkey_for(raw, true),
        Ok((spec, _)) if spec == "SUPER+SHIFT+F23"
    )
}

/// Enriches OS registration errors for the Windows 11 Copilot key chord with
/// actionable context about OS-level reservation and remapping options.
pub fn annotate_shortcut_registration_error(label: &str, err: String) -> String {
    if is_windows_copilot_shortcut(label) {
        return format!(
            "{err} — Windows 11 reserves Win+Shift+F23 for the Copilot key (ERROR_HOTKEY_ALREADY_REGISTERED / 1409). Remap the Copilot key (e.g. via PowerToys Keyboard Manager) to Ctrl+Shift+F23 or Ctrl+Shift+Space."
        );
    }
    err
}

fn normalize_trigger_key(token: &str) -> Result<(&'static str, String), String> {
    let lower = token.to_ascii_lowercase();
    if lower.len() == 1 {
        let ch = lower.chars().next().unwrap();
        if let Some(static_alpha) = single_ascii_key(ch) {
            return Ok(static_alpha);
        }
    }
    match lower.as_str() {
        "space" | " " => Ok(("SPACE", "Space".to_string())),
        "enter" | "return" => Ok(("ENTER", "Enter".to_string())),
        "tab" => Ok(("TAB", "Tab".to_string())),
        "escape" | "esc" => Ok(("ESCAPE", "Escape".to_string())),
        "backspace" => Ok(("BACKSPACE", "Backspace".to_string())),
        "backquote" | "`" => Ok(("BACKQUOTE", "`".to_string())),
        "minus" | "-" => Ok(("MINUS", "-".to_string())),
        "equal" | "=" => Ok(("EQUAL", "=".to_string())),
        "bracketleft" | "[" => Ok(("BRACKETLEFT", "[".to_string())),
        "bracketright" | "]" => Ok(("BRACKETRIGHT", "]".to_string())),
        "backslash" | "\\" => Ok(("BACKSLASH", "\\".to_string())),
        "semicolon" | ";" => Ok(("SEMICOLON", ";".to_string())),
        "quote" | "'" => Ok(("QUOTE", "'".to_string())),
        "comma" | "," => Ok(("COMMA", ",".to_string())),
        "period" | "." => Ok(("PERIOD", ".".to_string())),
        "slash" | "/" => Ok(("SLASH", "/".to_string())),
        "up" | "arrowup" => Ok(("UP", "Up".to_string())),
        "down" | "arrowdown" => Ok(("DOWN", "Down".to_string())),
        "left" | "arrowleft" => Ok(("LEFT", "Left".to_string())),
        "right" | "arrowright" => Ok(("RIGHT", "Right".to_string())),
        "f1" => Ok(("F1", "F1".to_string())),
        "f2" => Ok(("F2", "F2".to_string())),
        "f3" => Ok(("F3", "F3".to_string())),
        "f4" => Ok(("F4", "F4".to_string())),
        "f5" => Ok(("F5", "F5".to_string())),
        "f6" => Ok(("F6", "F6".to_string())),
        "f7" => Ok(("F7", "F7".to_string())),
        "f8" => Ok(("F8", "F8".to_string())),
        "f9" => Ok(("F9", "F9".to_string())),
        "f10" => Ok(("F10", "F10".to_string())),
        "f11" => Ok(("F11", "F11".to_string())),
        "f12" => Ok(("F12", "F12".to_string())),
        "f13" => Ok(("F13", "F13".to_string())),
        "f14" => Ok(("F14", "F14".to_string())),
        "f15" => Ok(("F15", "F15".to_string())),
        "f16" => Ok(("F16", "F16".to_string())),
        "f17" => Ok(("F17", "F17".to_string())),
        "f18" => Ok(("F18", "F18".to_string())),
        "f19" => Ok(("F19", "F19".to_string())),
        "f20" => Ok(("F20", "F20".to_string())),
        "f21" => Ok(("F21", "F21".to_string())),
        "f22" => Ok(("F22", "F22".to_string())),
        "f23" => Ok(("F23", "F23".to_string())),
        "f24" => Ok(("F24", "F24".to_string())),
        _ => Err(format!("Unsupported shortcut key: {token}")),
    }
}

fn single_ascii_key(ch: char) -> Option<(&'static str, String)> {
    const TABLE: &[(char, &str)] = &[
        ('a', "A"), ('b', "B"), ('c', "C"), ('d', "D"), ('e', "E"), ('f', "F"), ('g', "G"),
        ('h', "H"), ('i', "I"), ('j', "J"), ('k', "K"), ('l', "L"), ('m', "M"), ('n', "N"),
        ('o', "O"), ('p', "P"), ('q', "Q"), ('r', "R"), ('s', "S"), ('t', "T"), ('u', "U"),
        ('v', "V"), ('w', "W"), ('x', "X"), ('y', "Y"), ('z', "Z"), ('0', "0"), ('1', "1"),
        ('2', "2"), ('3', "3"), ('4', "4"), ('5', "5"), ('6', "6"), ('7', "7"), ('8', "8"),
        ('9', "9"),
    ];
    TABLE
        .iter()
        .find(|(c, _)| *c == ch)
        .map(|(_, s)| (*s, (*s).to_string()))
}

pub fn clamp_bounds_to_work_area(
    x: Option<i32>,
    y: Option<i32>,
    w: f64,
    h: f64,
    wx: i32,
    wy: i32,
    ww: i32,
    wh: i32,
) -> (i32, i32, f64, f64) {
    let max_w = (ww as f64).max(MIN_WIDTH);
    let max_h = (wh as f64).max(MIN_HEIGHT);
    let clamped_w = w.clamp(MIN_WIDTH, max_w);
    let clamped_h = h.clamp(MIN_HEIGHT, max_h);
    let w_i32 = clamped_w.round() as i32;
    let h_i32 = clamped_h.round() as i32;

    let max_x = wx + (ww - w_i32).max(0);
    let max_y = wy + (wh - h_i32).max(0);
    let default_x = wx + ((ww - w_i32).max(0) / 2);
    let default_y = wy + ((wh - h_i32).max(0) / 3);

    let clamped_x = x.unwrap_or(default_x).clamp(wx, max_x.max(wx));
    let clamped_y = y.unwrap_or(default_y).clamp(wy, max_y.max(wy));
    (clamped_x, clamped_y, clamped_w, clamped_h)
}

pub fn compute_resized_position(
    old_x: i32,
    old_y: i32,
    old_w: f64,
    old_h: f64,
    new_w: f64,
    new_h: f64,
    anchor: &str,
) -> (i32, i32) {
    if anchor == "top-left" {
        return (old_x, old_y);
    }
    let nx = old_x + ((old_w - new_w) / 2.0).round() as i32;
    let ny = if anchor == "center" {
        old_y + ((old_h - new_h) / 2.0).round() as i32
    } else {
        old_y
    };
    (nx, ny)
}

pub fn should_hide_on_blur(pinned: bool, hide_on_blur_when_unpinned: bool, suppressed: bool) -> bool {
    !pinned && hide_on_blur_when_unpinned && !suppressed
}

pub fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join(CONFIG_FILE_NAME))
}

pub fn load_persisted_config(app: &AppHandle) -> QuickWindowRuntimeConfig {
    let Some(path) = config_path(app) else {
        return QuickWindowRuntimeConfig::default();
    };
    load_config_from_path(&path).unwrap_or_default()
}

pub fn persist_config(app: &AppHandle, config: &QuickWindowRuntimeConfig) {
    let Some(path) = config_path(app) else {
        return;
    };
    if let Err(error) = persist_config_to_path(&path, config) {
        log::warn!("Could not persist Quick Window config: {error}");
    }
}

pub fn load_config_from_path(path: &std::path::Path) -> Result<QuickWindowRuntimeConfig, String> {
    let raw = fs::read_to_string(path).map_err(|error| error.to_string())?;
    serde_json::from_str::<QuickWindowRuntimeConfig>(&raw)
        .map_err(|error| format!("Quick Window config is invalid: {error}"))
}

pub fn persist_config_to_path(
    path: &std::path::Path,
    config: &QuickWindowRuntimeConfig,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let json = serde_json::to_string_pretty(config).map_err(|error| error.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|error| error.to_string())?;
    fs::rename(&tmp, path).map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hotkey_normalizes_and_rejects_bare_keys() {
        assert_eq!(
            normalize_and_validate_hotkey("Ctrl+Shift+Space"),
            Ok(("CTRL+SHIFT+SPACE".to_string(), "Ctrl+Shift+Space".to_string()))
        );
        assert_eq!(
            normalize_and_validate_hotkey("alt + k"),
            Ok(("ALT+K".to_string(), "Alt+K".to_string()))
        );
        assert_eq!(
            normalize_and_validate_hotkey("Alt+`"),
            Ok(("ALT+BACKQUOTE".to_string(), "Alt+`".to_string()))
        );
        assert!(normalize_and_validate_hotkey("Space").is_err());
        assert!(normalize_and_validate_hotkey("Ctrl").is_err());
        assert!(normalize_and_validate_hotkey("").is_err());
    }

    #[test]
    fn hotkey_supports_f13_through_f24_and_copilot_chord_normalization() {
        for n in 13..=24 {
            let input = format!("Ctrl+Shift+f{n}");
            let expected = (format!("CTRL+SHIFT+F{n}"), format!("Ctrl+Shift+F{n}"));
            assert_eq!(normalize_and_validate_hotkey(&input), Ok(expected));
        }
        assert_eq!(
            normalize_and_validate_hotkey_for("shift + win + f23", true),
            Ok(("SUPER+SHIFT+F23".to_string(), "Win+Shift+F23".to_string()))
        );
        assert_eq!(
            normalize_and_validate_hotkey_for("Win+Shift+F23", false),
            Ok(("SUPER+SHIFT+F23".to_string(), "Super+Shift+F23".to_string()))
        );
        assert!(is_windows_copilot_shortcut("Win+Shift+F23"));
        assert!(is_windows_copilot_shortcut("super+shift+f23"));
        assert!(is_windows_copilot_shortcut("Meta+Shift+F23"));
        assert!(!is_windows_copilot_shortcut("Ctrl+Shift+F23"));
        assert!(!is_windows_copilot_shortcut("Win+Shift+F24"));

        let annotated = annotate_shortcut_registration_error(
            "Win+Shift+F23",
            "HotKey already registered".to_string(),
        );
        assert!(annotated.contains("Copilot"));
        assert!(annotated.contains("PowerToys"));
        assert!(annotated.contains("1409"));
        assert_eq!(
            annotate_shortcut_registration_error("Ctrl+Shift+F23", "err".to_string()),
            "err"
        );
    }

    #[test]
    fn clamp_bounds_enforces_work_area_and_minimum_size() {
        let (x, y, w, h) =
            clamp_bounds_to_work_area(Some(2000), Some(1200), 100.0, 50.0, 0, 0, 1280, 720);
        assert_eq!(w, MIN_WIDTH);
        assert_eq!(h, MIN_HEIGHT);
        assert!(x <= 1280 - 380);
        assert!(y <= 720 - 140);
    }

    #[test]
    fn blur_hide_respects_pin_and_grace_period() {
        assert!(!should_hide_on_blur(true, true, false));
        assert!(!should_hide_on_blur(false, false, false));
        assert!(!should_hide_on_blur(false, true, true));
        assert!(should_hide_on_blur(false, true, false));
    }

    #[test]
    fn top_anchor_keeps_y_and_centers_x() {
        let (x, y) = compute_resized_position(100, 180, 640.0, 196.0, 660.0, 580.0, "top");
        assert_eq!(x, 90);
        assert_eq!(y, 180);
        let (cx, cy) = compute_resized_position(100, 180, 640.0, 200.0, 640.0, 500.0, "center");
        assert_eq!(cx, 100);
        assert_eq!(cy, 30);
        let (lx, ly) = compute_resized_position(100, 180, 640.0, 200.0, 720.0, 480.0, "top-left");
        assert_eq!(lx, 100);
        assert_eq!(ly, 180);
    }

    #[test]
    fn aspect_ratio_helper_guards_invalid_and_extreme_values() {
        assert_eq!(compute_aspect_ratio(640.0, 320.0), Some(2.0));
        assert_eq!(compute_aspect_ratio(0.0, 320.0), None);
        assert_eq!(compute_aspect_ratio(f64::NAN, 320.0), None);
        assert_eq!(compute_aspect_ratio(1000.0, 50.0), None);
    }

    #[test]
    fn config_round_trips_through_atomic_file_persistence() {
        let dir = std::env::temp_dir().join(format!(
            "sovrel-quick-window-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join(CONFIG_FILE_NAME);
        let mut config = QuickWindowRuntimeConfig::default();
        config.shortcut = "Ctrl+Alt+Space".to_string();
        config.always_on_top = false;
        config.start_compact = false;

        persist_config_to_path(&path, &config).expect("config should persist");
        let loaded = load_config_from_path(&path).expect("config should load");
        assert_eq!(loaded, config);
        assert!(!path.with_extension("json.tmp").exists());

        fs::write(&path, "{not-json").expect("write invalid config");
        assert!(load_config_from_path(&path).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
