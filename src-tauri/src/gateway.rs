use crate::desktop_diagnostics::QuickComposeShortcutStatus;
pub use crate::desktop_diagnostics::{LogsDirOutcome, open_logs_dir};
use crate::gateway_resources::{mobile_noise_platform_key, packaged_sidecar_valid};
use crate::job::ManagedProcessJob;
use serde::Serialize;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, RwLock},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use url::Url;

const DEFAULT_PORT: u16 = 8060;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
// Leave time for the Gateway's own seven-second shutdown deadline.
const STOP_TIMEOUT: Duration = Duration::from_secs(9);
const MAX_GATEWAY_LOG_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayStatus {
    pub phase: String,
    pub message: Option<String>,
    pub log_path: String,
    pub base_url: Option<String>,
    pub managed: bool,
    /// Version reported by the Gateway `/api/health` endpoint.
    pub version: Option<String>,
    /// Desktop shell product version, independent of the Gateway process.
    pub product_version: String,
    /// Quick Compose global shortcut registration status.
    pub quick_compose_shortcut: Option<QuickComposeShortcutStatus>,
}

impl GatewayStatus {
    fn starting(log_path: &str, base_url: &str) -> Self {
        Self {
            phase: "starting".to_string(),
            message: None,
            log_path: log_path.to_string(),
            base_url: Some(base_url.to_string()),
            managed: false,
            version: None,
            product_version: product_version(),
            quick_compose_shortcut: None,
        }
    }

    fn failed(message: String, log_path: &str, base_url: Option<String>) -> Self {
        Self {
            phase: "failed".to_string(),
            message: Some(message),
            log_path: log_path.to_string(),
            base_url,
            managed: false,
            version: None,
            product_version: product_version(),
            quick_compose_shortcut: None,
        }
    }
}

fn product_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

pub struct GatewayManager {
    child: Option<Child>,
    job: Option<ManagedProcessJob>,
    port: u16,
    status: GatewayStatus,
}

impl Default for GatewayManager {
    fn default() -> Self {
        Self {
            child: None,
            job: None,
            port: DEFAULT_PORT,
            status: GatewayStatus::starting("", &format!("http://127.0.0.1:{DEFAULT_PORT}")),
        }
    }
}

impl GatewayManager {
    pub fn start(&mut self, app: &AppHandle) -> GatewayStatus {
        let result = self.start_inner(app);
        if let Err(message) = result {
            append_log(
                &self.status.log_path,
                &format!("Gateway start failed: {message}"),
            );
            self.status = GatewayStatus::failed(
                format!("{message}. Log: {}", self.status.log_path),
                &self.status.log_path,
                Some(format!("http://127.0.0.1:{}", self.port)),
            );
        }
        self.status.clone()
    }

    fn start_inner(&mut self, app: &AppHandle) -> Result<(), String> {
        self.port = configured_port()?;
        let base_url = format!("http://127.0.0.1:{}", self.port);
        let app_data_dir = app
            .path()
            .app_local_data_dir()
            .map_err(|error| format!("Cannot resolve app data directory: {error}"))?;
        let log_path = app_data_dir.join("logs").join("gateway.log");
        self.status = GatewayStatus::starting(&log_path.to_string_lossy(), &base_url);
        fs::create_dir_all(log_path.parent().expect("log path has parent"))
            .map_err(|error| format!("Cannot create Gateway log directory: {error}"))?;

        match probe_gateway(self.port) {
            ProbeResult::Healthy { version } => {
                self.status = GatewayStatus {
                    phase: "ready".to_string(),
                    message: Some("Using an already-running local Gateway.".to_string()),
                    log_path: log_path.to_string_lossy().into_owned(),
                    base_url: Some(base_url),
                    managed: false,
                    version,
                    product_version: product_version(),
                    quick_compose_shortcut: None,
                };
                return Ok(());
            }
            ProbeResult::Conflict(message) => return Err(message),
            ProbeResult::Unavailable => {}
        }

        let paths = RuntimePaths::resolve(app, app_data_dir)?;
        fs::create_dir_all(&paths.data_dir)
            .map_err(|error| format!("Cannot create Gateway data directory: {error}"))?;
        rotate_log_if_needed(&log_path, MAX_GATEWAY_LOG_BYTES);
        append_log(
            &log_path.to_string_lossy(),
            &format!(
                "Gateway runtime: node={} entry={} noise={:?} args={:?} cwd={}",
                paths.node.display(),
                paths.entry.display(),
                paths.mobile_e2ee,
                paths.args,
                paths.working_dir.display()
            ),
        );

        let log_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|error| format!("Cannot open Gateway log file: {error}"))?;
        let stderr = log_file
            .try_clone()
            .map_err(|error| format!("Cannot open Gateway log stream: {error}"))?;

        let mut command = Command::new(&paths.node);
        command
            .args(gateway_node_extra_args(&paths.node))
            .arg(&paths.entry)
            .args(&paths.args)
            .current_dir(&paths.working_dir)
            .env("HOST", "127.0.0.1")
            .env("PORT", self.port.to_string())
            .env("CODEX_HUB_DATA", &paths.data_dir)
            .env("CODEX_HUB_WEB", &paths.web_dir)
            .env("CODEX_HUB_ALLOW_INITIAL_SETUP", "1")
            .env("CODEX_HUB_MANAGED", "1")
            .env_remove("CODEX_HUB_ADMIN_USER")
            .env_remove("CODEX_HUB_ADMIN_PASSWORD")
            .env_remove("CODEX_HUB_SECRET")
            .env_remove("CODEX_HUB_ALLOW_REGISTRATION")
            .env_remove("NODE_OPTIONS")
            .stdin(Stdio::piped())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(stderr));
        if let Some(mobile_e2ee) = &paths.mobile_e2ee {
            command.env("SOVREL_MOBILE_E2EE_BIN", mobile_e2ee);
        }

        #[cfg(target_os = "windows")]
        command.creation_flags(0x08000000);

        let child = command
            .spawn()
            .map_err(|error| format!("Cannot start the bundled Node Gateway: {error}"))?;
        let pid = child.id();
        self.child = Some(child);
        // Best effort: a missing job weakens forced-kill cleanup but must not
        // prevent an otherwise usable Gateway from starting.
        self.job = match ManagedProcessJob::attach(pid) {
            Ok(job) => {
                append_log(
                    &self.status.log_path,
                    &format!("Gateway process job attached for pid {pid}"),
                );
                Some(job)
            }
            Err(error) => {
                append_log(
                    &self.status.log_path,
                    &format!("Gateway process job unavailable: {error}"),
                );
                None
            }
        };
        append_log(
            &self.status.log_path,
            &format!("Started Gateway on {base_url}"),
        );

        let deadline = Instant::now() + STARTUP_TIMEOUT;
        let mut poll_backoff =
            BoundedBackoff::new(Duration::from_millis(50), Duration::from_millis(150), None);
        loop {
            if let Some(child) = self.child.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        self.child = None;
                        self.job = None;
                        return Err(format!(
                            "Gateway exited during startup with status {status}"
                        ));
                    }
                    Err(error) => {
                        self.stop();
                        return Err(format!("Cannot inspect Gateway process: {error}"));
                    }
                    Ok(None) => {}
                }
            }

            match probe_gateway(self.port) {
                ProbeResult::Healthy { version } => {
                    self.status = GatewayStatus {
                        phase: "ready".to_string(),
                        message: None,
                        log_path: self.status.log_path.clone(),
                        base_url: Some(base_url),
                        managed: true,
                        version,
                        product_version: product_version(),
                        quick_compose_shortcut: None,
                    };
                    append_log(&self.status.log_path, "Gateway health check passed");
                    return Ok(());
                }
                ProbeResult::Conflict(message) => {
                    self.stop();
                    return Err(message);
                }
                ProbeResult::Unavailable => {}
            }

            let Some(delay) = poll_backoff.next_sleep_until(deadline, Instant::now()) else {
                self.stop();
                return Err(format!(
                    "Gateway did not become healthy within {} seconds",
                    STARTUP_TIMEOUT.as_secs()
                ));
            };
            thread::sleep(delay);
        }
    }

    pub fn status(&self) -> GatewayStatus {
        self.status.clone()
    }

    pub fn navigate_to_gateway(&self, app: &AppHandle) -> Result<(), String> {
        let base_url = self.status.base_url.as_deref().ok_or_else(|| "Gateway URL is unavailable".to_string())?;
        let url = Url::parse(base_url).map_err(|error| error.to_string())?;
        let window = app.get_webview_window("main").ok_or_else(|| "Main application window is unavailable".to_string())?;
        if window.eval(&gateway_replace_navigation_script(&url)).is_err() { window.navigate(url).map_err(|error| error.to_string())?; }
        crate::webview_memory::disable_webview2_swipe_navigation(&window);
        crate::window_chrome::sync_webview_bounds(&window);
        Ok(())
    }

    pub fn stop(&mut self) {
        self.stop_with_timeout(STOP_TIMEOUT);
    }

    fn stop_with_timeout(&mut self, timeout: Duration) {
        if let Some(mut child) = self.child.take() {
            self.status.phase = "stopped".to_string();
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(b"shutdown\n");
                let _ = stdin.flush();
            }

            let deadline = Instant::now() + timeout;
            let mut poll_backoff =
                BoundedBackoff::new(Duration::from_millis(25), Duration::from_millis(50), None);
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        if !status.success() {
                            append_log(
                                &self.status.log_path,
                                &format!("Gateway shutdown: {status}"),
                            );
                        }
                        break;
                    }
                    Err(_) => break,
                    Ok(None) => {
                        let Some(delay) = poll_backoff.next_sleep_until(deadline, Instant::now())
                        else {
                            let _ = child.kill();
                            let _ = child.wait();
                            append_log(&self.status.log_path, "Gateway required forced shutdown");
                            break;
                        };
                        thread::sleep(delay);
                    }
                }
            }
            append_log(&self.status.log_path, "Gateway stopped");
        }
        // Closing the job handle terminates any descendants the Gateway left
        // behind during its own shutdown.
        self.job = None;
    }

    fn observe_exit(&mut self) -> bool {
        let Some(child) = self.child.as_mut() else {
            return false;
        };
        let outcome = match child.try_wait() {
            Ok(Some(status)) => format!("Gateway exited unexpectedly with status {status}"),
            Err(error) => format!("Cannot monitor Gateway process: {error}"),
            Ok(None) => return true,
        };

        self.child = None;
        self.job = None;
        if self.status.phase == "stopped" {
            return false;
        }

        let log_path = self.status.log_path.clone();
        append_log(&log_path, &outcome);
        self.status = GatewayStatus::failed(
            format!("{outcome}. Log: {log_path}"),
            &log_path,
            Some(format!("http://127.0.0.1:{}", self.port)),
        );
        false
    }
}

#[derive(Clone)]
pub struct GatewayState {
    inner: Arc<GatewayControl>,
}

struct GatewayControl {
    manager: Mutex<GatewayManager>,
    status: RwLock<GatewayStatus>,
    quick_compose_shortcut: RwLock<Option<QuickComposeShortcutStatus>>,
}

impl Default for GatewayState {
    fn default() -> Self {
        let manager = GatewayManager::default();
        Self {
            inner: Arc::new(GatewayControl {
                status: RwLock::new(manager.status()),
                manager: Mutex::new(manager),
                quick_compose_shortcut: RwLock::new(None),
            }),
        }
    }
}

impl GatewayState {
    pub fn hide_quick_compose(&self, app: &AppHandle) -> Result<(), String> {
        crate::quick_window::hide_quick_window(app)
    }

    pub fn start_background(&self, app: AppHandle) {
        let state = self.clone();
        thread::spawn(move || {
            let status = state.start_managed(&app);
            if status.phase == "ready" {
                navigate_when_ready(&state, &app);
                if std::env::var("SOVREL_PREWARM_QUICK_WINDOW").ok().as_deref() == Some("1") {
                    schedule_quick_window_prewarm(app.clone());
                }
                monitor(state);
            }
        });
    }

    pub fn status(&self) -> GatewayStatus {
        self.inner.status.read().map(|s| s.clone()).unwrap_or_else(|_| {
            GatewayStatus::failed("Gateway status lock is unavailable".to_string(), "", None)
        })
    }

    pub fn restart(&self, app: &AppHandle) -> GatewayStatus {
        if let Ok(mut manager) = self.inner.manager.lock() {
            manager.stop();
        }
        let status = self.start_managed(app);
        if status.phase == "ready" {
            navigate_when_ready(self, app);
            monitor(self.clone());
        }
        status
    }

    pub fn stop(&self) {
        if let Ok(mut manager) = self.inner.manager.lock() {
            manager.stop();
            self.publish(manager.status());
        }
    }

    fn start_managed(&self, app: &AppHandle) -> GatewayStatus {
        let status = match self.inner.manager.lock() {
            Ok(mut manager) => manager.start(app),
            Err(_) => {
                GatewayStatus::failed("Gateway process lock is unavailable".to_string(), "", None)
            }
        };
        self.publish(status.clone());
        status
    }

    pub fn set_quick_compose_shortcut(&self, shortcut: QuickComposeShortcutStatus) {
        if let Ok(mut slot) = self.inner.quick_compose_shortcut.write() { *slot = Some(shortcut.clone()); }
        if let Ok(mut current) = self.inner.status.write() { current.quick_compose_shortcut = Some(shortcut); }
    }

    pub fn quick_compose_shortcut(&self) -> Option<QuickComposeShortcutStatus> {
        self.inner.quick_compose_shortcut.read().ok().and_then(|s| s.clone())
    }

    fn publish(&self, mut status: GatewayStatus) {
        status.quick_compose_shortcut = self.quick_compose_shortcut();
        if let Ok(mut current) = self.inner.status.write() { *current = status; }
    }

    fn observe_exit(&self) -> bool {
        let Ok(mut manager) = self.inner.manager.lock() else {
            return false;
        };
        let is_running = manager.observe_exit();
        self.publish(manager.status());
        is_running
    }
}

fn navigate_when_ready(state: &GatewayState, app: &AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    let mut backoff = BoundedBackoff::new(
        Duration::from_millis(150),
        Duration::from_millis(150),
        Some(19),
    );
    loop {
        let result = state
            .inner
            .manager
            .lock()
            .map_err(|_| "Gateway process lock is unavailable".to_string())
            .and_then(|manager| manager.navigate_to_gateway(app));
        if result.is_ok() {
            return;
        }
        if let Some(delay) = backoff.next_delay() {
            thread::sleep(delay);
        } else {
            if let Err(error) = result {
                append_log(
                    &state.status().log_path,
                    &format!("Could not open Gateway window: {error}"),
                );
            }
            return;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BoundedBackoff {
    current: Duration,
    max: Duration,
    attempts: u32,
    max_attempts: Option<u32>,
}

impl BoundedBackoff {
    fn new(initial: Duration, max: Duration, max_attempts: Option<u32>) -> Self {
        Self {
            current: initial,
            max: max.max(initial),
            attempts: 0,
            max_attempts,
        }
    }

    fn next_delay(&mut self) -> Option<Duration> {
        if matches!(self.max_attempts, Some(limit) if self.attempts >= limit) {
            return None;
        }
        let delay = self.current;
        self.attempts = self.attempts.saturating_add(1);
        self.current = self.current.saturating_mul(2).min(self.max);
        Some(delay)
    }

    fn next_sleep_until(&mut self, deadline: Instant, now: Instant) -> Option<Duration> {
        let remaining = deadline
            .checked_duration_since(now)
            .filter(|d| !d.is_zero())?;
        Some(self.next_delay()?.min(remaining))
    }
}

struct RuntimePaths {
    node: PathBuf,
    entry: PathBuf,
    mobile_e2ee: Option<PathBuf>,
    args: Vec<PathBuf>,
    working_dir: PathBuf,
    web_dir: PathBuf,
    data_dir: PathBuf,
}

impl RuntimePaths {
    fn resolve(app: &AppHandle, app_data_dir: PathBuf) -> Result<Self, String> {
        if cfg!(debug_assertions) {
            let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .ok_or_else(|| "Cannot resolve the repository root".to_string())?
                .to_path_buf();
            let entry = repo_root
                .join("node_modules")
                .join("tsx")
                .join("dist")
                .join("cli.mjs");
            if !entry.is_file() {
                return Err(format!(
                    "Development runner not found at {}",
                    entry.display()
                ));
            }
            return Ok(Self {
                node: std::env::var_os("AI_AGENT_WORKSPACE_NODE")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("node")),
                entry,
                mobile_e2ee: None,
                args: vec![repo_root.join("server").join("src").join("index.ts")],
                working_dir: repo_root.clone(),
                web_dir: repo_root.join("web").join("dist"),
                data_dir: app_data_dir.join("dev-hub"),
            });
        }

        let resource_root = normal_process_path(
            app.path()
                .resource_dir()
                .map_err(|error| format!("Cannot resolve app resources: {error}"))?
                .join("gateway"),
        );
        let runtime_name = if cfg!(target_os = "windows") {
            "node.exe"
        } else {
            "node"
        };
        let mobile_noise_name = if cfg!(target_os = "windows") {
            "noise_gateway.exe"
        } else {
            "noise_gateway"
        };
        let node = resource_root.join("runtime").join(runtime_name);
        let entry = resource_root.join("server").join("dist").join("index.js");
        let web_dir = resource_root.join("web");
        let mobile_e2ee = resource_root
            .join("bin")
            .join(mobile_noise_platform_key())
            .join(mobile_noise_name);
        if !node.is_file()
            || !entry.is_file()
            || !web_dir.join("index.html").is_file()
            || !packaged_sidecar_valid(&mobile_e2ee)
        {
            return Err(format!(
                "Packaged Gateway resources are incomplete at {}",
                resource_root.display()
            ));
        }
        Ok(Self {
            node,
            entry,
            mobile_e2ee: Some(normal_process_path(mobile_e2ee)),
            args: Vec::new(),
            working_dir: normal_process_path(resource_root),
            web_dir,
            data_dir: normal_process_path(app_data_dir).join("hub"),
        })
    }
}

pub(crate) fn gateway_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| format!("Cannot resolve app data directory: {e}"))?;
    Ok(if cfg!(debug_assertions) { dir.join("dev-hub") } else { normal_process_path(dir).join("hub") })
}

fn normal_process_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let value = path.to_string_lossy();
        if let Some(stripped) = value.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

enum ProbeResult {
    Healthy { version: Option<String> },
    Unavailable,
    Conflict(String),
}

fn probe_gateway(port: u16) -> ProbeResult {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&address, Duration::from_millis(400)) {
        Ok(stream) => stream,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionRefused
                    | std::io::ErrorKind::TimedOut
                    | std::io::ErrorKind::AddrNotAvailable
            ) =>
        {
            return ProbeResult::Unavailable;
        }
        Err(error) => return ProbeResult::Conflict(format!("Cannot probe Gateway port: {error}")),
    };

    let _ = stream.set_read_timeout(Some(Duration::from_millis(700)));
    let request =
        format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if let Err(error) = stream.write_all(request.as_bytes()) {
        return ProbeResult::Conflict(format!(
            "Port {port} is occupied by another service: {error}"
        ));
    }

    let mut response = Vec::new();
    let read_error = stream.read_to_end(&mut response).err();
    if response.is_empty() {
        return ProbeResult::Conflict(format!(
            "Port {port} is occupied by a service that did not answer the Gateway health check{}",
            read_error
                .map(|error| format!(": {error}"))
                .unwrap_or_default()
        ));
    }

    let response = String::from_utf8_lossy(&response);
    let Some((headers, body)) = response.split_once("\r\n\r\n") else {
        return ProbeResult::Conflict(format!(
            "Port {port} returned an invalid Gateway health response"
        ));
    };
    let status_ok = headers
        .lines()
        .next()
        .is_some_and(|line| line.starts_with("HTTP/1.1 200 ") || line.starts_with("HTTP/1.0 200 "));
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    let body_ok = parsed.as_ref().is_some_and(|value| {
        value.get("ok").and_then(serde_json::Value::as_bool) == Some(true)
            && value.get("product").and_then(serde_json::Value::as_str)
                == Some("ai-agent-workspace")
    });
    let version = parsed
        .as_ref()
        .and_then(|value| value.get("version"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    if status_ok && body_ok {
        ProbeResult::Healthy { version }
    } else {
        ProbeResult::Conflict(format!("Port {port} is occupied by a non-Gateway service"))
    }
}

pub(crate) fn gateway_replace_navigation_script(url: &Url) -> String {
    let encoded = serde_json::to_string(url.as_str()).unwrap_or_else(|_| "\"about:blank\"".to_string());
    format!("window.location.replace({encoded});")
}

#[cfg(test)]
#[path = "gateway_tests.rs"]
mod tests;

fn gateway_node_extra_args(node_path: &Path) -> &'static [&'static str] {
    let base = node_path
        .to_str()
        .and_then(|raw| raw.rsplit(['/', '\\']).next())
        .unwrap_or("");
    let stem = base
        .strip_suffix(".exe")
        .or_else(|| base.strip_suffix(".EXE"))
        .unwrap_or(base);
    if stem.eq_ignore_ascii_case("node") {
        &["--max-old-space-size=256"]
    } else {
        &[]
    }
}

fn parse_port(value: Option<&str>) -> Result<u16, String> {
    let Some(value) = value else {
        return Ok(DEFAULT_PORT);
    };
    value
        .parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
        .ok_or_else(|| "AI_AGENT_WORKSPACE_PORT must be between 1 and 65535".to_string())
}

fn configured_port() -> Result<u16, String> {
    let raw = std::env::var_os("AI_AGENT_WORKSPACE_PORT");
    parse_port(raw.as_ref().map(|v| v.to_string_lossy()).as_deref())
}

fn rotate_log_if_needed(log_path: &Path, max_bytes: u64) {
    let Ok(metadata) = fs::metadata(log_path) else {
        return;
    };
    if metadata.len() <= max_bytes {
        return;
    }
    let Some(file_name) = log_path.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    let backup_path = log_path.with_file_name(format!("{file_name}.1"));
    let _ = fs::remove_file(&backup_path);
    let _ = fs::rename(log_path, &backup_path);
}

fn append_log(path: &str, line: &str) {
    if path.is_empty() {
        return;
    }
    if let Some(parent) = PathBuf::from(path).parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
}

fn schedule_quick_window_prewarm(app: AppHandle) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(800));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let gw = handle.state::<GatewayState>();
            let quick = handle.state::<crate::quick_window::QuickWindowManager>();
            if let Ok(m) = gw.inner.manager.try_lock() {
                crate::quick_window::prewarm_quick_window(&handle, &m, &quick);
            }
        });
    });
}

fn monitor(state: GatewayState) {
    thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_millis(500));
            let is_running = state.observe_exit();
            if !is_running {
                break;
            }
        }
    });
}
