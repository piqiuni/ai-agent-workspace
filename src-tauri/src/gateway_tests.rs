use super::*;
use std::{
    net::TcpListener,
    sync::atomic::{AtomicU64, Ordering},
};

fn temp_log_path(label: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir()
        .join(format!("sovrel-gateway-tests-{}-{seq}", std::process::id()))
        .join(format!("{label}.log"))
}

fn cleanup_temp_log(path: &PathBuf) {
    if let Some(dir) = path.parent() {
        let _ = fs::remove_dir_all(dir);
    }
}

fn spawn_exiting_child(code: i32) -> Child {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", &format!("exit {code}")]);
        c.creation_flags(0x08000000);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", &format!("exit {code}")]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("must spawn short-lived child")
}

fn spawn_stdin_shutdown_child() -> Child {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "set /p _line= & exit /b 0"]);
        c.creation_flags(0x08000000);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "read _line; exit 0"]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("must spawn stdin-reading child")
}

fn spawn_stubborn_child() -> Child {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("ping");
        c.args(["-n", "15", "127.0.0.1"]);
        c.creation_flags(0x08000000);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sleep");
        c.arg("15");
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("must spawn stubborn sleeping child")
}

fn wait_until_exited(child: &mut Child) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        thread::sleep(Duration::from_millis(10));
    }
    panic!("short-lived child did not exit within timeout");
}

fn serve_raw_once(raw_response: &'static [u8]) -> (u16, thread::JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("must bind loopback port");
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut req = [0u8; 2048];
            let _ = stream.read(&mut req);
            if !raw_response.is_empty() {
                let _ = stream.write_all(raw_response);
            }
        }
    });
    (port, handle)
}

#[test]
fn gateway_status_exposes_diagnostics_fields() {
    let shortcut = QuickComposeShortcutStatus::from_registration_result::<&str>(Ok(()));
    let status = GatewayStatus {
        phase: "ready".to_string(),
        message: None,
        log_path: "logs/gateway.log".to_string(),
        base_url: Some("http://127.0.0.1:8060".to_string()),
        managed: true,
        version: Some("0.1.22".to_string()),
        product_version: product_version(),
        quick_compose_shortcut: Some(shortcut),
    };
    let value = serde_json::to_value(&status).expect("GatewayStatus must serialize");
    assert_eq!(value["version"], "0.1.22");
    assert_eq!(value["productVersion"], product_version());
    assert_eq!(
        value["quickComposeShortcut"]["shortcut"],
        "Ctrl+Shift+Space"
    );
    assert_eq!(value["quickComposeShortcut"]["registered"], true);
    assert_eq!(value["quickComposeShortcut"]["status"], "registered");
    assert!(value["quickComposeShortcut"]["error"].is_null());
}

#[test]
fn bounded_backoff_doubles_and_caps_at_max_without_overflow() {
    let mut backoff =
        BoundedBackoff::new(Duration::from_millis(25), Duration::from_millis(80), None);
    assert_eq!(backoff.next_delay(), Some(Duration::from_millis(25)));
    assert_eq!(backoff.next_delay(), Some(Duration::from_millis(50)));
    assert_eq!(backoff.next_delay(), Some(Duration::from_millis(80)));
    assert_eq!(backoff.next_delay(), Some(Duration::from_millis(80)));

    // max < initial clamps to initial and saturating_mul never panics on Duration::MAX.
    let mut saturating = BoundedBackoff::new(Duration::MAX, Duration::from_millis(10), None);
    assert_eq!(saturating.next_delay(), Some(Duration::MAX));
    assert_eq!(saturating.next_delay(), Some(Duration::MAX));
}

#[test]
fn bounded_backoff_enforces_max_attempts_boundary() {
    let mut zero = BoundedBackoff::new(
        Duration::from_millis(10),
        Duration::from_millis(50),
        Some(0),
    );
    assert_eq!(zero.next_delay(), None);

    let mut bounded = BoundedBackoff::new(
        Duration::from_millis(10),
        Duration::from_millis(50),
        Some(3),
    );
    assert_eq!(bounded.next_delay(), Some(Duration::from_millis(10)));
    assert_eq!(bounded.next_delay(), Some(Duration::from_millis(20)));
    assert_eq!(bounded.next_delay(), Some(Duration::from_millis(40)));
    assert_eq!(bounded.next_delay(), None);
    assert_eq!(bounded.next_delay(), None);
}

#[test]
fn bounded_backoff_clamps_sleep_to_remaining_deadline_budget() {
    let mut backoff =
        BoundedBackoff::new(Duration::from_millis(50), Duration::from_millis(150), None);
    let now = Instant::now();
    let deadline = now + Duration::from_millis(120);

    assert_eq!(
        backoff.next_sleep_until(deadline, now),
        Some(Duration::from_millis(50))
    );
    // Next backoff step is 100ms, but only 30ms remains before deadline.
    assert_eq!(
        backoff.next_sleep_until(deadline, now + Duration::from_millis(90)),
        Some(Duration::from_millis(30))
    );
    // At or past the deadline, backoff stops immediately.
    assert_eq!(backoff.next_sleep_until(deadline, deadline), None);
    assert_eq!(
        backoff.next_sleep_until(deadline, deadline + Duration::from_millis(5)),
        None
    );
}

#[test]
fn parse_port_defaults_and_rejects_invalid_values() {
    assert_eq!(parse_port(None), Ok(DEFAULT_PORT));
    assert_eq!(parse_port(Some("8060")), Ok(8060));
    assert_eq!(parse_port(Some("65535")), Ok(65535));
    assert!(parse_port(Some("0")).is_err());
    assert!(parse_port(Some("65536")).is_err());
    assert!(parse_port(Some("")).is_err());
    assert!(parse_port(Some("abc")).is_err());
}

#[test]
fn probe_gateway_reports_unavailable_on_closed_port() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("must bind ephemeral port");
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    assert!(matches!(probe_gateway(port), ProbeResult::Unavailable));
}

#[test]
fn probe_gateway_accepts_valid_gateway_health_payload_with_version() {
    let (port, handle) = serve_raw_once(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"ok\":true,\"product\":\"ai-agent-workspace\",\"version\":\"0.1.30\"}",
    );
    match probe_gateway(port) {
        ProbeResult::Healthy { version } => assert_eq!(version.as_deref(), Some("0.1.30")),
        ProbeResult::Unavailable => panic!("expected Healthy, got Unavailable"),
        ProbeResult::Conflict(msg) => panic!("expected Healthy, got Conflict({msg})"),
    }
    handle.join().unwrap();
}

#[test]
fn probe_gateway_reports_conflict_for_non_gateway_empty_and_malformed_responses() {
    let cases: [&'static [u8]; 4] = [
        b"",
        b"not-http-at-all",
        b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n{\"ok\":true,\"product\":\"ai-agent-workspace\"}",
        b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"ok\":true,\"product\":\"other-service\"}",
    ];
    for raw in cases {
        let (port, handle) = serve_raw_once(raw);
        assert!(
            matches!(probe_gateway(port), ProbeResult::Conflict(_)),
            "expected Conflict for payload {:?}",
            String::from_utf8_lossy(raw)
        );
        handle.join().unwrap();
    }
}

#[test]
fn observe_exit_without_child_returns_false_without_mutating_status() {
    let mut manager = GatewayManager::default();
    let before = manager.status().phase;
    assert!(!manager.observe_exit());
    assert_eq!(manager.status().phase, before);
}

#[test]
fn observe_exit_marks_unexpected_child_exit_failed_and_clears_handles() {
    let log_path = temp_log_path("unexpected-exit");
    let mut child = spawn_exiting_child(7);
    wait_until_exited(&mut child);

    let mut manager = GatewayManager {
        child: Some(child),
        job: None,
        port: 18060,
        status: GatewayStatus {
            phase: "ready".to_string(),
            message: None,
            log_path: log_path.to_string_lossy().into_owned(),
            base_url: Some("http://127.0.0.1:18060".to_string()),
            managed: true,
            version: Some("0.1.30".to_string()),
            product_version: product_version(),
            quick_compose_shortcut: None,
        },
    };

    assert!(!manager.observe_exit());
    assert!(manager.child.is_none());
    assert!(manager.job.is_none());
    let status = manager.status();
    assert_eq!(status.phase, "failed");
    assert_eq!(status.base_url.as_deref(), Some("http://127.0.0.1:18060"));
    assert!(
        status
            .message
            .as_deref()
            .is_some_and(|msg| msg.contains("Gateway exited unexpectedly"))
    );

    let log_contents = fs::read_to_string(&log_path).expect("failure must be logged");
    assert!(log_contents.contains("Gateway exited unexpectedly"));
    assert!(!manager.observe_exit());
    cleanup_temp_log(&log_path);
}

#[test]
fn observe_exit_preserves_stopped_phase_after_intentional_stop() {
    let log_path = temp_log_path("stopped-exit");
    let mut child = spawn_exiting_child(0);
    wait_until_exited(&mut child);

    let mut manager = GatewayManager {
        child: Some(child),
        job: None,
        port: 18061,
        status: GatewayStatus {
            phase: "stopped".to_string(),
            message: None,
            log_path: log_path.to_string_lossy().into_owned(),
            base_url: Some("http://127.0.0.1:18061".to_string()),
            managed: true,
            version: None,
            product_version: product_version(),
            quick_compose_shortcut: None,
        },
    };

    assert!(!manager.observe_exit());
    assert!(manager.child.is_none());
    assert_eq!(manager.status().phase, "stopped");
    assert!(manager.status().message.is_none());
    assert!(!log_path.exists());
    cleanup_temp_log(&log_path);
}

#[test]
fn stop_sends_graceful_shutdown_and_is_idempotent() {
    let log_path = temp_log_path("graceful-stop");
    let child = spawn_stdin_shutdown_child();
    let mut manager = GatewayManager {
        child: Some(child),
        job: None,
        port: 18062,
        status: GatewayStatus {
            phase: "ready".to_string(),
            message: None,
            log_path: log_path.to_string_lossy().into_owned(),
            base_url: Some("http://127.0.0.1:18062".to_string()),
            managed: true,
            version: None,
            product_version: product_version(),
            quick_compose_shortcut: None,
        },
    };

    manager.stop();
    assert!(manager.child.is_none());
    assert!(manager.job.is_none());
    assert_eq!(manager.status().phase, "stopped");

    // Repeated stop must remain a safe no-op.
    manager.stop();
    assert_eq!(manager.status().phase, "stopped");

    let log_contents = fs::read_to_string(&log_path).expect("stop must be logged");
    assert!(log_contents.contains("Gateway stopped"));
    assert!(!log_contents.contains("Gateway required forced shutdown"));
    cleanup_temp_log(&log_path);
}

#[test]
fn stop_with_timeout_forces_kill_when_child_ignores_shutdown() {
    let log_path = temp_log_path("forced-stop");
    let child = spawn_stubborn_child();
    let job = ManagedProcessJob::attach(child.id()).ok();
    let mut manager = GatewayManager {
        child: Some(child),
        job,
        port: 18063,
        status: GatewayStatus {
            phase: "ready".to_string(),
            message: None,
            log_path: log_path.to_string_lossy().into_owned(),
            base_url: Some("http://127.0.0.1:18063".to_string()),
            managed: true,
            version: None,
            product_version: product_version(),
            quick_compose_shortcut: None,
        },
    };

    let started = Instant::now();
    manager.stop_with_timeout(Duration::from_millis(120));
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(manager.child.is_none());
    assert!(manager.job.is_none());
    assert_eq!(manager.status().phase, "stopped");

    let log_contents = fs::read_to_string(&log_path).expect("forced stop must be logged");
    assert!(log_contents.contains("Gateway required forced shutdown"));
    assert!(log_contents.contains("Gateway stopped"));
    cleanup_temp_log(&log_path);
}

#[test]
fn gateway_state_observe_exit_publishes_failure_while_preserving_shortcut_status() {
    let log_path = temp_log_path("state-observe-exit");
    let state = GatewayState::default();
    let shortcut = QuickComposeShortcutStatus::from_registration_result::<&str>(Ok(()));
    state.set_quick_compose_shortcut(shortcut.clone());

    let mut child = spawn_exiting_child(3);
    wait_until_exited(&mut child);
    {
        let mut manager = state.inner.manager.lock().expect("manager lock");
        manager.child = Some(child);
        manager.status.phase = "ready".to_string();
        manager.status.log_path = log_path.to_string_lossy().into_owned();
    }

    assert!(!state.observe_exit());
    let status = state.status();
    assert_eq!(status.phase, "failed");
    assert_eq!(status.quick_compose_shortcut, Some(shortcut));
    cleanup_temp_log(&log_path);
}

#[test]
fn rotate_log_if_needed_rotates_only_when_above_threshold() {
    let log_path = temp_log_path("rotate-log");
    let dir = log_path.parent().expect("temp log must have parent");
    fs::create_dir_all(dir).expect("create temp log dir");
    let backup_path = log_path.with_file_name("rotate-log.log.1");

    // Below threshold: keep original file untouched.
    fs::write(&log_path, vec![b'a'; 16]).expect("write small log");
    rotate_log_if_needed(&log_path, 32);
    assert!(log_path.exists());
    assert!(!backup_path.exists());

    // Above threshold: rotate to .1 and replace any older .1 backup.
    fs::write(&backup_path, b"stale").expect("write stale backup");
    fs::write(&log_path, vec![b'b'; 64]).expect("write large log");
    rotate_log_if_needed(&log_path, 32);
    assert!(!log_path.exists());
    assert_eq!(fs::read(&backup_path).expect("read backup").len(), 64);

    // Missing file: no-op without panic.
    rotate_log_if_needed(&log_path, 32);
    cleanup_temp_log(&log_path);
}

#[test]
fn gateway_node_extra_args_caps_heap_only_for_node_binaries() {
    assert_eq!(
        gateway_node_extra_args(Path::new(r"C:\Program Files\Sovrel\node.exe")),
        &["--max-old-space-size=256"]
    );
    assert_eq!(
        gateway_node_extra_args(Path::new("/usr/local/bin/node")),
        &["--max-old-space-size=256"]
    );
    assert!(gateway_node_extra_args(Path::new("/usr/bin/mock-gateway")).is_empty());
}

#[test]
fn gateway_replace_navigation_script_replaces_history_and_escapes_url() {
    let url = Url::parse("http://127.0.0.1:8060/?a=1&b=\"x\"").expect("valid url");
    let script = gateway_replace_navigation_script(&url);
    assert!(script.starts_with("window.location.replace(\"http://127.0.0.1:8060/"));
    assert!(script.ends_with(");"));
    assert!(script.contains("%22x%22") || script.contains("\\\"x\\\""));
}
