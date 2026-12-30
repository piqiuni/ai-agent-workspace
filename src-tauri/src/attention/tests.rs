use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpListener},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::Value;

use super::{
    AttentionSnapshot, AttentionState, POLL_INTERVAL,
    cookie::{JsonRead, KeepAliveClient, get_json, is_safe_cookie_value, response_status},
    memory::{COMPLETION_TTL, MAX_COMPLETION_KEYS, MonitorMemory},
    snapshot::{
        APPROVAL_METHODS, MAX_COUNT, actionable_request_keys, completion_keys, completion_sources,
        failure_key, running_count,
    },
    tray::{activity_label, tooltip_text},
    wait_for_monitor,
};

fn approval(host_id: &str, request_id: u64) -> Value {
    serde_json::json!({
        "id": request_id,
        "method": APPROVAL_METHODS[0],
        "params": { "threadId": "thread-1" },
        "hostId": host_id,
    })
}

fn failure(host_id: &str, turn_id: &str) -> Value {
    serde_json::json!({
        "hostId": host_id,
        "threadId": "thread-1",
        "turnId": turn_id,
    })
}

#[test]
fn activity_open_pending_is_consumed_exactly_once() {
    let state = AttentionState::default();
    assert_eq!(state.take_activity_open(), false);
    state.mark_activity_open();
    assert_eq!(state.take_activity_open(), true);
    assert_eq!(state.take_activity_open(), false);
}

#[test]
fn repeated_snapshot_reads_are_idempotent() {
    let state = AttentionState::default();
    let first = state.last();
    let second = state.last();
    assert_eq!(first, second);
    assert_eq!(state.completion_ack_version(), 0);
}

#[test]
fn approval_badge_uses_readable_hosts_without_forgetting_dead_hosts() {
    let mut memory = MonitorMemory::new();
    let first = actionable_request_keys(
        &serde_json::json!({
            "connected": true,
            "hostStatus": "online",
            "requests": [approval("host-a", 1), approval("host-b", 2)],
        }),
        "host-a",
    );
    assert_eq!(memory.observe_approvals(first), 0);
    assert_eq!(memory.approvals(), 2);

    let partial = actionable_request_keys(
        &serde_json::json!({
            "connected": true,
            "hostStatus": "online",
            "requests": [approval("host-a", 1)],
        }),
        "host-a",
    );
    assert_eq!(memory.observe_approvals(partial), 0);
    assert_eq!(memory.approvals(), 1);

    let reconnected = actionable_request_keys(
        &serde_json::json!({
            "connected": true,
            "hostStatus": "online",
            "requests": [approval("host-a", 1), approval("host-b", 2)],
        }),
        "host-a",
    );
    assert_eq!(memory.observe_approvals(reconnected), 0);
    assert_eq!(memory.approvals(), 2);
}

#[test]
fn approval_identity_replacement_alerts_even_when_count_is_unchanged() {
    let mut memory = MonitorMemory::new();
    assert_eq!(
        memory.observe_approvals(actionable_request_keys(
            &serde_json::json!({
                "connected": true,
                "hostStatus": "online",
                "requests": [approval("host-a", 1)],
            }),
            "host-a",
        )),
        0
    );
    assert_eq!(
        memory.observe_approvals(actionable_request_keys(
            &serde_json::json!({
                "connected": true,
                "hostStatus": "online",
                "requests": [approval("host-a", 2)],
            }),
            "host-a",
        )),
        1
    );
    assert_eq!(memory.approvals(), 1);
}

#[test]
fn detailed_observers_return_fresh_keys_only_once() {
    let mut memory = MonitorMemory::new();
    assert_eq!(
        memory
            .observe_approvals_detailed(vec!["host-a:1".to_string()])
            .keys
            .len(),
        0
    );
    let fresh = memory.observe_approvals_detailed(vec!["host-a:1".to_string()]);
    assert_eq!(fresh.count, 0);
    assert!(fresh.keys.is_empty());

    memory.observe_failures_detailed(vec!["host-a:thread-1:turn-1".to_string()]);
    let failures = memory.observe_failures_detailed(vec![
        "host-a:thread-1:turn-1".to_string(),
        "host-a:thread-1:turn-2".to_string(),
    ]);
    assert_eq!(failures.count, 1);
    assert_eq!(failures.keys, vec!["host-a:thread-1:turn-2"]);
    let repeated = memory.observe_failures_detailed(vec![
        "host-a:thread-1:turn-1".to_string(),
        "host-a:thread-1:turn-2".to_string(),
    ]);
    assert_eq!(repeated.count, 0);

    memory.observe_completions_detailed_at(Vec::new(), Instant::now());
    let completions = memory.observe_completions_detailed_at(
        vec!["host-a:thread-1:turn-3".to_string()],
        Instant::now(),
    );
    assert_eq!(completions.count, 1);
    assert_eq!(completions.keys, vec!["host-a:thread-1:turn-3"]);
}

#[test]
fn failure_baseline_is_not_reported_again() {
    let mut memory = MonitorMemory::new();
    assert_eq!(
        memory.observe_failures(vec![failure_key(&failure("host-a", "turn-1")).unwrap()]),
        0
    );
    assert_eq!(
        memory.observe_failures(vec![
            failure_key(&failure("host-a", "turn-1")).unwrap(),
            failure_key(&failure("host-a", "turn-2")).unwrap(),
        ]),
        1
    );
    assert_eq!(memory.failures(), 1);
}

fn activity(host_id: &str, turn_id: &str, status: &str) -> Value {
    serde_json::json!({
        "hostId": host_id,
        "threadId": "thread-1",
        "turnId": turn_id,
        "status": status,
    })
}

fn provider_activity(provider: &str, turn_id: &str) -> Value {
    serde_json::json!({
        "provider": provider,
        "hostId": "host-a",
        "threadId": "thread-1",
        "turnId": turn_id,
        "status": "completed",
    })
}

#[test]
fn completion_baseline_alerts_only_for_new_successful_turns() {
    let mut memory = MonitorMemory::new();
    let initial = serde_json::json!({
        "completions": [
            activity("host-a", "turn-1", "completed"),
            activity("host-a", "turn-2", "failed"),
        ],
    });
    assert_eq!(memory.observe_completions(completion_keys(&initial)), 0);
    assert_eq!(memory.completions(), 0);

    let later = serde_json::json!({
        "completions": [
            activity("host-a", "turn-1", "completed"),
            activity("host-a", "turn-3", "completed"),
            activity("host-b", "turn-4", "completed"),
        ],
    });
    assert_eq!(memory.observe_completions(completion_keys(&later)), 2);
    assert_eq!(memory.completions(), 2);
    assert_eq!(memory.observe_completions(completion_keys(&later)), 0);
}

#[test]
fn acknowledged_completions_do_not_reappear_as_new() {
    let mut memory = MonitorMemory::new();
    assert_eq!(memory.observe_completions(Vec::new()), 0);
    let value = serde_json::json!({
        "completions": [
            activity("host-a", "turn-2", "completed"),
            activity("host-b", "turn-3", "completed"),
        ],
    });
    assert_eq!(memory.observe_completions(completion_keys(&value)), 2);
    assert_eq!(memory.completions(), 2);

    memory.acknowledge_completions();
    assert_eq!(memory.completions(), 0);
    assert_eq!(memory.observe_completions(completion_keys(&value)), 0);

    let newer = serde_json::json!({
        "completions": [
            activity("host-a", "turn-2", "completed"),
            activity("host-b", "turn-3", "completed"),
            activity("host-c", "turn-4", "completed"),
        ],
    });
    assert_eq!(memory.observe_completions(completion_keys(&newer)), 1);
    assert_eq!(memory.completions(), 1);
}

#[test]
fn completion_alerts_expire_after_ttl_without_reappearing() {
    let mut memory = MonitorMemory::new();
    let started = Instant::now();
    assert_eq!(memory.observe_completions_at(Vec::new(), started), 0);

    let value = serde_json::json!({
        "completions": [activity("host-a", "turn-2", "completed")],
    });
    assert_eq!(
        memory.observe_completions_at(completion_keys(&value), started + Duration::from_secs(1)),
        1
    );
    assert_eq!(memory.completions(), 1);

    let expired = started + Duration::from_secs(1) + COMPLETION_TTL + Duration::from_secs(1);
    memory.prune_expired_completions(expired);
    assert_eq!(memory.completions(), 0);
    assert_eq!(
        memory.observe_completions_at(completion_keys(&value), expired),
        0
    );

    let newer = serde_json::json!({
        "completions": [activity("host-b", "turn-3", "completed")],
    });
    assert_eq!(
        memory.observe_completions_at(completion_keys(&newer), expired),
        1
    );
}

#[test]
fn completion_attention_memory_is_capped() {
    let mut memory = MonitorMemory::new();
    assert_eq!(memory.observe_completions(Vec::new()), 0);
    let keys = (0..MAX_COMPLETION_KEYS + 20)
        .map(|index| format!("host-a:thread-1:turn-{index}"))
        .collect();
    assert_eq!(
        memory.observe_completions(keys),
        (MAX_COMPLETION_KEYS + 20) as u32
    );
    assert_eq!(memory.completions(), MAX_COMPLETION_KEYS as u32);
}

#[test]
fn completion_sources_gate_provider_evidence() {
    let value = serde_json::json!({
        "completions": [
            activity("host-a", "turn-codex", "completed"),
            provider_activity("codex", "turn-codex-explicit"),
            provider_activity("agy", "turn-agy"),
            provider_activity("claude-code", "turn-claude"),
        ],
    });
    let keys = completion_keys(&value);
    assert_eq!(keys.len(), 2);
    assert!(keys.contains(&"host-a:thread-1:turn-codex".to_string()));
    assert!(keys.contains(&"host-a:thread-1:turn-codex-explicit".to_string()));

    let sources = completion_sources();
    assert_eq!(
        sources
            .iter()
            .filter(|source| source.reliable)
            .map(|source| source.provider)
            .collect::<Vec<_>>(),
        vec!["codex"]
    );
    assert_eq!(
        sources
            .iter()
            .filter(|source| !source.reliable)
            .map(|source| source.provider)
            .collect::<Vec<_>>(),
        vec!["agy", "claude-code"]
    );
}

#[test]
fn snapshot_serializes_provider_completion_evidence() {
    let value = serde_json::to_value(AttentionSnapshot::default()).unwrap();
    let sources = value["completionSources"].as_array().unwrap();
    assert_eq!(sources.len(), 3);
    assert!(sources.iter().any(|source| {
        source["provider"] == "codex"
            && source["source"] == "codex-turn-event"
            && source["reliable"] == true
    }));
    assert!(
        sources
            .iter()
            .any(|source| { source["provider"] == "agy" && source["source"] == "unknown" })
    );
}

#[test]
fn running_count_uses_the_exact_server_total_not_the_bounded_list() {
    let value = serde_json::json!({
        "runningCount": 250,
        "running": [
            activity("host-a", "turn-1", "running"),
            activity("host-b", "turn-3", "completed"),
        ],
    });
    assert_eq!(running_count(&value), 250);
    let mut memory = MonitorMemory::new();
    memory.observe_running(running_count(&value));
    assert_eq!(memory.running(), 250);
}

#[test]
fn running_count_stays_exact_above_the_alert_count_cap() {
    let value = serde_json::json!({
        "runningCount": 1234,
        "running": [activity("host-a", "turn-1", "running")],
    });
    assert_eq!(running_count(&value), 1234);

    let mut memory = MonitorMemory::new();
    memory.observe_running(running_count(&value));
    assert_eq!(memory.running(), 1234);

    let snapshot = AttentionSnapshot {
        approvals: MAX_COUNT + 1,
        failures: MAX_COUNT + 1,
        completed: MAX_COUNT + 1,
        running: 1234,
        muted: false,
        completion_sources: completion_sources(),
    }
    .bounded();
    assert_eq!(snapshot.approvals, MAX_COUNT);
    assert_eq!(snapshot.failures, MAX_COUNT);
    assert_eq!(snapshot.completed, MAX_COUNT);
    assert_eq!(snapshot.running, 1234);
    assert_eq!(activity_label(snapshot.running), "Running (1234)");
    let tooltip = tooltip_text(&snapshot);
    assert!(tooltip.starts_with("Sovrel - "));
    assert!(tooltip.contains("1234 turn running"));
    assert!(tooltip.contains("codex: codex-turn-event"));
    assert!(tooltip.contains("completion unknown: agy, claude-code"));
    assert_eq!(tooltip_text(&AttentionSnapshot::default()), "Sovrel");
    assert_eq!(
        tooltip_text(&AttentionSnapshot {
            muted: true,
            ..AttentionSnapshot::default()
        }),
        "Sovrel - tray alerts muted"
    );
}

#[test]
fn monitor_wait_wakes_for_stop() {
    let stop = Arc::new(AtomicBool::new(false));
    let started = Instant::now();
    let thread_stop = Arc::clone(&stop);
    let handle = thread::spawn(move || wait_for_monitor(&thread_stop, POLL_INTERVAL));
    thread::sleep(Duration::from_millis(20));
    stop.store(true, Ordering::Release);
    handle.thread().unpark();
    handle.join().unwrap();
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn response_status_is_strict() {
    assert_eq!(response_status("HTTP/1.1 200 OK\r\n"), Some(200));
    assert_eq!(response_status("HTTP/1.0 401 Unauthorized\r\n"), Some(401));
    assert_eq!(response_status("HTTP/1.1 403 Forbidden\r\n"), Some(403));
    assert_eq!(response_status("not http"), None);
}

#[test]
fn cookie_values_are_bounded_and_printable_without_spaces() {
    assert!(is_safe_cookie_value("abc_123-XYZ.~+/="));
    assert!(!is_safe_cookie_value(""));
    assert!(!is_safe_cookie_value("has space"));
    assert!(!is_safe_cookie_value("semi;colon"));
    assert!(!is_safe_cookie_value(&"a".repeat(4097)));
}

fn serve_once(status: &'static str, body: &'static str) -> (SocketAddr, mpsc::Receiver<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let _ = stream.read(&mut request);
        let response = format!(
            "{status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = done_tx.send(());
    });
    (address, done_rx)
}

fn wait_for_server(done: mpsc::Receiver<()>) {
    done.recv_timeout(Duration::from_secs(2))
        .expect("local HTTP fixture did not receive a request");
}

#[test]
fn http_fixture_distinguishes_success_and_session_expiry() {
    let (address, done) = serve_once("HTTP/1.1 200 OK", "{\"ok\":true}");
    assert!(matches!(
        get_json(address, "/api/hosts", "session"),
        JsonRead::Ok(value) if value["ok"] == true
    ));
    wait_for_server(done);

    let (address, done) = serve_once("HTTP/1.1 401 Unauthorized", "{}");
    assert!(matches!(
        get_json(address, "/api/hosts", "session"),
        JsonRead::Unauthorized
    ));
    wait_for_server(done);

    let (address, done) = serve_once("HTTP/1.1 403 Forbidden", "{}");
    assert!(matches!(
        get_json(address, "/api/hosts", "session"),
        JsonRead::Unauthorized
    ));
    wait_for_server(done);
}

#[test]
fn optional_cookie_client_omits_cookie_header_for_local_owner_mode() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut req_buf = [0u8; 4096];
        let n = stream.read(&mut req_buf).unwrap();
        let raw_req = String::from_utf8_lossy(&req_buf[..n]).to_string();
        let body = "{\"hosts\":[]}";
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = tx.send(raw_req);
    });
    let mut client = KeepAliveClient::new();
    assert!(matches!(
        client.get_json_with_optional_cookie(address, "/api/hosts", None),
        JsonRead::Ok(value) if value["hosts"].is_array()
    ));
    let captured = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(
        !captured.to_ascii_lowercase().contains("\ncookie:"),
        "expected no Cookie header when cookie is None, got: {captured}"
    );

    let (address, done) = serve_once("HTTP/1.1 401 Unauthorized", "{}");
    assert!(matches!(
        client.get_json_with_optional_cookie(address, "/api/hosts", None),
        JsonRead::Unauthorized
    ));
    wait_for_server(done);
}

#[test]
fn http_fixture_treats_other_failures_as_transient() {
    let (address, done) = serve_once("HTTP/1.1 500 Internal Server Error", "{}");
    assert!(matches!(
        get_json(address, "/api/hosts", "session"),
        JsonRead::Error
    ));
    wait_for_server(done);
}

#[test]
fn http_request_times_out_without_hanging_the_worker() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let started = Instant::now();
    let handle = thread::spawn(move || {
        let (_stream, _) = listener.accept().unwrap();
        thread::sleep(Duration::from_millis(1700));
    });
    assert!(matches!(
        get_json(address, "/api/hosts", "session"),
        JsonRead::Error
    ));
    assert!(started.elapsed() < Duration::from_secs(2));
    handle.join().unwrap();
}

#[test]
fn keep_alive_client_reuses_socket_for_content_length_and_chunked() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut req_buf = [0u8; 4096];
        let _ = stream.read(&mut req_buf);
        let body1 = "{\"step\":1}";
        let resp1 = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body1}",
            body1.len()
        );
        stream.write_all(resp1.as_bytes()).unwrap();
        let _ = stream.read(&mut req_buf);
        let resp2 = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n8\r\n{\"step\":\r\n2\r\n2}\r\n0\r\n\r\n";
        stream.write_all(resp2.as_bytes()).unwrap();
        let _ = done_tx.send(());
    });

    let mut client = KeepAliveClient::new();
    assert!(matches!(
        client.get_json(address, "/api/one", "session"),
        JsonRead::Ok(value) if value["step"] == 1
    ));
    assert!(matches!(
        client.get_json(address, "/api/two", "session"),
        JsonRead::Ok(value) if value["step"] == 2
    ));
    wait_for_server(done_rx);
}

#[test]
fn keep_alive_client_reconnects_transparently_after_server_eof() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        // First connection responds and immediately closes.
        let (mut s1, _) = listener.accept().unwrap();
        let mut req_buf = [0u8; 4096];
        let _ = s1.read(&mut req_buf);
        let b1 = "{\"conn\":1}";
        s1.write_all(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{b1}",
                b1.len()
            )
            .as_bytes(),
        )
        .unwrap();
        drop(s1);

        // Second connection handles the transparent retry.
        let (mut s2, _) = listener.accept().unwrap();
        let _ = s2.read(&mut req_buf);
        let b2 = "{\"conn\":2}";
        s2.write_all(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{b2}",
                b2.len()
            )
            .as_bytes(),
        )
        .unwrap();
        let _ = done_tx.send(());
    });

    let mut client = KeepAliveClient::new();
    assert!(matches!(
        client.get_json(address, "/api/first", "session"),
        JsonRead::Ok(value) if value["conn"] == 1
    ));
    assert!(matches!(
        client.get_json(address, "/api/second", "session"),
        JsonRead::Ok(value) if value["conn"] == 2
    ));
    wait_for_server(done_rx);
}
