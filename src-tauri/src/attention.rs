use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, UserAttentionType, Wry, menu::MenuItem};
use url::Url;

use crate::gateway::GatewayState;

pub const TRAY_ID: &str = "attention-tray";
pub const INBOX_MENU_ID: &str = "inbox";
pub const ACTIVITY_MENU_ID: &str = "activity";
pub const ACTIVITY_EVENT_NAME: &str = "open-activity";
pub const EVENT_NAME: &str = "attention";

const MAX_COUNT: u32 = 999;
const POLL_INTERVAL: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(400);
const READ_TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
// Seen-set bounds. Pending approvals are bounded by the live scans (a few) but
// we still cap them; failure identities are capped with oldest-first eviction.
const MAX_APPROVAL_KEYS: usize = 512;
const MAX_FAILURE_KEYS: usize = 512;
// Completion alerts are a short-lived attention signal, not a history store.
// The API remains the source of the full activity history.
const MAX_COMPLETION_KEYS: usize = 64;
const MAX_COMPLETION_HISTORY_KEYS: usize = 512;
const COMPLETION_TTL: Duration = Duration::from_secs(15 * 60);
const MONITOR_SLEEP_SLICE: Duration = Duration::from_millis(250);
const MONITOR_STOP_TIMEOUT: Duration = Duration::from_secs(2);
// The Hub session cookie name (server/src/auth.ts). Only the value is read, in
// memory, from the WebView2 cookie store; it is never persisted or logged.
const SESSION_COOKIE: &str = "ch_session";

const APPROVAL_METHODS: [&str; 2] = [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
];

/// Provider-scoped completion evidence. `completed` only counts rows backed by
/// a reliable source; the other Providers remain explicitly unknown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionSource {
    pub provider: &'static str,
    pub source: &'static str,
    pub reliable: bool,
}

const COMPLETION_SOURCES: [CompletionSource; 3] = [
    CompletionSource {
        provider: "codex",
        source: "codex-turn-event",
        reliable: true,
    },
    CompletionSource {
        provider: "agy",
        source: "unknown",
        reliable: false,
    },
    CompletionSource {
        provider: "claude-code",
        source: "unknown",
        reliable: false,
    },
];

fn completion_sources() -> Vec<CompletionSource> {
    COMPLETION_SOURCES.to_vec()
}

/// Counts the shell renders on the tray. They are projections of Hub snapshots
/// and never of Provider state local to the shell.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionSnapshot {
    pub approvals: u32,
    pub failures: u32,
    pub completed: u32,
    pub running: u64,
    pub muted: bool,
    pub completion_sources: Vec<CompletionSource>,
}

impl Default for AttentionSnapshot {
    fn default() -> Self {
        Self {
            approvals: 0,
            failures: 0,
            completed: 0,
            running: 0,
            muted: false,
            completion_sources: completion_sources(),
        }
    }
}

impl AttentionSnapshot {
    fn bounded(self) -> Self {
        Self {
            approvals: self.approvals.min(MAX_COUNT),
            failures: self.failures.min(MAX_COUNT),
            completed: self.completed.min(MAX_COUNT),
            running: self.running,
            muted: self.muted,
            completion_sources: self.completion_sources,
        }
    }

    fn alert_total(&self) -> u32 {
        self.approvals + self.failures + self.completed
    }

    fn unknown_completion_providers(&self) -> Vec<&str> {
        self.completion_sources
            .iter()
            .filter(|source| !source.reliable)
            .map(|source| source.provider)
            .collect()
    }
}

struct AttentionInner {
    inbox_item: Option<MenuItem<Wry>>,
    activity_item: Option<MenuItem<Wry>>,
    last: AttentionSnapshot,
    muted: bool,
    activity_open_pending: bool,
    completion_ack_version: u64,
    monitor: Option<MonitorHandle>,
}

pub struct AttentionState {
    inner: Mutex<AttentionInner>,
}

impl Default for AttentionState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(AttentionInner {
                inbox_item: None,
                activity_item: None,
                last: AttentionSnapshot::default(),
                muted: false,
                activity_open_pending: false,
                completion_ack_version: 0,
                monitor: None,
            }),
        }
    }
}

impl AttentionState {
    pub fn attach_inbox_item(&self, item: MenuItem<Wry>) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.inbox_item = Some(item);
        }
    }

    pub fn attach_activity_item(&self, item: MenuItem<Wry>) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.activity_item = Some(item);
        }
    }

    pub fn mark_activity_open(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.activity_open_pending = true;
        }
    }

    fn take_activity_open(&self) -> bool {
        self.inner
            .lock()
            .map(|mut inner| std::mem::take(&mut inner.activity_open_pending))
            .unwrap_or(false)
    }

    fn muted(&self) -> bool {
        self.inner.lock().map(|inner| inner.muted).unwrap_or(false)
    }

    fn last(&self) -> AttentionSnapshot {
        self.inner
            .lock()
            .map(|inner| inner.last.clone())
            .unwrap_or_default()
    }

    fn completion_ack_version(&self) -> u64 {
        self.inner
            .lock()
            .map(|inner| inner.completion_ack_version)
            .unwrap_or(0)
    }

    fn attach_monitor(&self, monitor: MonitorHandle) {
        let previous = self
            .inner
            .lock()
            .map(|mut inner| {
                let previous = inner.monitor.take();
                inner.monitor = Some(monitor);
                previous
            })
            .ok()
            .flatten();
        if let Some(mut previous) = previous {
            previous.stop_and_join();
        }
    }

    fn stop_monitor(&self) {
        let monitor = self
            .inner
            .lock()
            .map(|mut inner| inner.monitor.take())
            .ok()
            .flatten();
        if let Some(mut monitor) = monitor {
            monitor.stop_and_join();
        }
    }
}

fn tooltip_text(snapshot: &AttentionSnapshot) -> String {
    if snapshot.muted {
        return "Sovrel - tray alerts muted".to_string();
    }
    let mut parts = Vec::new();
    if snapshot.approvals > 0 {
        parts.push(format!("{} awaiting approval", snapshot.approvals));
    }
    if snapshot.failures > 0 {
        parts.push(format!("{} new turn failure", snapshot.failures));
    }
    if snapshot.completed > 0 {
        let reliable = snapshot
            .completion_sources
            .iter()
            .filter(|source| source.reliable)
            .map(|source| format!("{}: {}", source.provider, source.source))
            .collect::<Vec<_>>()
            .join(", ");
        parts.push(format!(
            "{} task completed ({})",
            snapshot.completed,
            if reliable.is_empty() {
                "unknown source"
            } else {
                reliable.as_str()
            }
        ));
        let unknown = snapshot.unknown_completion_providers();
        if !unknown.is_empty() {
            parts.push(format!("completion unknown: {}", unknown.join(", ")));
        }
    }
    if snapshot.running > 0 {
        parts.push(format!("{} turn running", snapshot.running));
    }
    if parts.is_empty() {
        "Sovrel".to_string()
    } else {
        format!("Sovrel - {}", parts.join(", "))
    }
}

fn inbox_label(approvals: u32) -> String {
    match approvals {
        0 => "Approval inbox".to_string(),
        count => format!("Approval inbox ({count})"),
    }
}

fn activity_label(running: u64) -> String {
    match running {
        0 => "Activity".to_string(),
        count => format!("Running ({count})"),
    }
}

fn stop_user_attention(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.request_user_attention(None);
    }
}

/// Device-level mute. Suppresses the native flash and tooltip summary; it does
/// not hide the in-app inbox or the count badge.
#[tauri::command]
pub fn set_attention_muted(app: AppHandle, state: State<'_, AttentionState>, muted: bool) {
    let last = match state.inner.lock() {
        Ok(mut inner) => {
            inner.muted = muted;
            inner.last.muted = muted;
            inner.last.clone()
        }
        Err(_) => return,
    };
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Err(error) = tray.set_tooltip(Some(tooltip_text(&last))) {
            log::warn!("Could not set tray tooltip: {error}");
        }
    }
    if muted {
        stop_user_attention(&app);
    }
}

/// Latest snapshot the worker published. Lets a reloaded or newly shown WebView
/// seed its badge without waiting for the next `attention` event.
#[tauri::command]
pub fn attention_snapshot(state: State<'_, AttentionState>) -> AttentionSnapshot {
    state.last()
}

/// Consume one native Activity navigation request. The shell sets the flag
/// before emitting, so a menu click made before React subscribes is not lost.
#[tauri::command]
pub fn consume_activity_open(state: State<'_, AttentionState>) -> bool {
    state.take_activity_open()
}

/// Acknowledge all currently-new completed turns. The activity API keeps the
/// underlying history; this only clears the attention projection.
#[tauri::command]
pub fn acknowledge_attention_completions(
    app: AppHandle,
    state: State<'_, AttentionState>,
) -> AttentionSnapshot {
    let (previous, snapshot, inbox_item, activity_item) = match state.inner.lock() {
        Ok(mut inner) => {
            if inner.last.completed == 0 {
                return inner.last.clone();
            }
            let previous = inner.last.clone();
            inner.completion_ack_version = inner.completion_ack_version.wrapping_add(1);
            inner.last.completed = 0;
            (
                previous,
                inner.last.clone(),
                inner.inbox_item.clone(),
                inner.activity_item.clone(),
            )
        }
        Err(_) => return AttentionSnapshot::default(),
    };
    publish(
        &app,
        snapshot.clone(),
        previous,
        inbox_item,
        activity_item,
        0,
        true,
    );
    snapshot
}

/// Publish a bounded snapshot to the tray, main window and web UI.
fn apply(
    app: &AppHandle,
    snapshot: AttentionSnapshot,
    mut new_alerts: u32,
    new_completions: u32,
    observed_ack_version: u64,
) {
    let mut snapshot = snapshot.bounded();
    let state = app.state::<AttentionState>();
    let mut acknowledged = false;
    let (previous, inbox_item, activity_item) = match state.inner.lock() {
        Ok(mut inner) => {
            // A poll samples mute before doing network work; a concurrent
            // toggle is newer and the stored flag is authoritative.
            snapshot.muted = inner.muted;
            if inner.completion_ack_version != observed_ack_version {
                snapshot.completed = 0;
                acknowledged = true;
            }
            let previous = inner.last.clone();
            inner.last = snapshot.clone();
            (
                previous,
                inner.inbox_item.clone(),
                inner.activity_item.clone(),
            )
        }
        Err(_) => return,
    };

    // An acknowledge can land between the state write above and this publish.
    // Re-check so a finished poll cannot resurrect a just-acknowledged count.
    if state.completion_ack_version() != observed_ack_version {
        snapshot.completed = 0;
        acknowledged = true;
        if let Ok(mut inner) = state.inner.lock() {
            inner.last.completed = 0;
        }
    }
    if acknowledged {
        new_alerts = new_alerts.saturating_sub(new_completions);
    }

    publish(
        app,
        snapshot,
        previous,
        inbox_item,
        activity_item,
        new_alerts,
        false,
    );
}

fn publish(
    app: &AppHandle,
    snapshot: AttentionSnapshot,
    previous: AttentionSnapshot,
    inbox_item: Option<MenuItem<Wry>>,
    activity_item: Option<MenuItem<Wry>>,
    new_alerts: u32,
    force_emit: bool,
) {
    // MenuItem::set_text dispatches to the main thread. Clone the item out of
    // the lock first so UI work never runs while the state mutex is held.
    if let Some(item) = inbox_item {
        if let Err(error) = item.set_text(inbox_label(snapshot.approvals)) {
            log::warn!("Could not set inbox menu label: {error}");
        }
    }
    if let Some(item) = activity_item {
        if let Err(error) = item.set_text(activity_label(snapshot.running)) {
            log::warn!("Could not set activity menu label: {error}");
        }
    }

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Err(error) = tray.set_tooltip(Some(tooltip_text(&snapshot))) {
            log::warn!("Could not set tray tooltip: {error}");
        }
    }

    if force_emit || snapshot != previous {
        // Counts only: no session titles, paths, cookies or model names.
        let _ = app.emit(EVENT_NAME, snapshot.clone());
    }

    if snapshot.muted {
        stop_user_attention(app);
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if new_alerts > 0 {
            if !window.is_focused().unwrap_or(false) {
                if let Err(error) =
                    window.request_user_attention(Some(UserAttentionType::Informational))
                {
                    log::warn!("Could not request user attention: {error}");
                }
            }
        } else if snapshot.alert_total() == 0 && previous.alert_total() > 0 {
            let _ = window.request_user_attention(None);
        }
    }
}

/// Poll the local Hub from a worker thread every 30 seconds.
///
/// The session cookie is read through the WebView2 cookie store from this
/// worker thread: Tauri documents that `WebviewWindow::cookies()` deadlocks on
/// Windows when called synchronously from the UI thread.
struct MonitorHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl MonitorHandle {
    fn stop_and_join(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.as_ref() {
            thread.thread().unpark();
        }
        if let Some(thread) = self.thread.take() {
            let deadline = Instant::now() + MONITOR_STOP_TIMEOUT;
            while !thread.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            if !thread.is_finished() {
                log::warn!("Attention monitor did not stop within its deadline");
            } else if thread.join().is_err() {
                log::warn!("Attention monitor stopped with an error");
            }
        }
    }
}

fn wait_for_monitor(stop: &AtomicBool, duration: Duration) -> bool {
    let deadline = Instant::now() + duration;
    loop {
        if stop.load(Ordering::Acquire) {
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        thread::park_timeout(std::cmp::min(deadline - now, MONITOR_SLEEP_SLICE));
    }
}

pub fn start_monitor(app: &AppHandle) {
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop);
    let worker = app.clone();
    let thread = thread::spawn(move || {
        // Give the event loop and the login page time to start before the first
        // cookie read; a premature read is treated as unavailable, not logout.
        if wait_for_monitor(&thread_stop, Duration::from_secs(5)) {
            return;
        }
        let mut memory = MonitorMemory::new();
        while !thread_stop.load(Ordering::Acquire) {
            poll_once(&worker, &mut memory, &thread_stop);
            if wait_for_monitor(&thread_stop, POLL_INTERVAL) {
                break;
            }
        }
    });
    app.state::<AttentionState>().attach_monitor(MonitorHandle {
        stop,
        thread: Some(thread),
    });
}

pub fn stop_monitor(app: &AppHandle) {
    if let Some(state) = app.try_state::<AttentionState>() {
        state.stop_monitor();
    }
}

fn poll_once(app: &AppHandle, memory: &mut MonitorMemory, stop: &AtomicBool) {
    let state = app.state::<AttentionState>();
    let ack_version = state.completion_ack_version();
    memory.apply_completion_ack(ack_version);
    let muted = state.muted();
    if stop.load(Ordering::Acquire) {
        return;
    }
    let cookie = match read_session_cookie(app) {
        CookieRead::Found(cookie) => cookie,
        CookieRead::Missing => {
            clear_attention(app, memory, muted);
            return;
        }
        CookieRead::Unavailable => return,
    };

    let Some(address) = gateway_address(app) else {
        return;
    };

    // Unreadable snapshot: keep the previous tray state instead of presenting
    // an unobserved zero.
    let hosts = match get_json(address, "/api/hosts", &cookie) {
        JsonRead::Ok(value) => value,
        JsonRead::Unauthorized => {
            clear_attention(app, memory, muted);
            return;
        }
        JsonRead::Error => return,
    };

    let mut approval_keys = Vec::new();
    for host_id in online_host_ids(&hosts) {
        if stop.load(Ordering::Acquire) {
            return;
        }
        match get_json(address, &requests_path(&host_id), &cookie) {
            JsonRead::Ok(requests) => {
                approval_keys.extend(actionable_request_keys(&requests, &host_id));
            }
            JsonRead::Unauthorized => {
                clear_attention(app, memory, muted);
                return;
            }
            JsonRead::Error => {}
        }
    }
    // The current badge is the union of this scan's readable Hosts. A Host that
    // could not be sampled must not contribute stale approvals, while its keys
    // remain in the dedupe history so a reconnect does not re-alert.
    let new_approvals = memory.observe_approvals(approval_keys);

    let new_failures = match get_json(address, "/api/sessions/failures?limit=50", &cookie) {
        JsonRead::Ok(value) => memory.observe_failures(failure_keys(&value)),
        JsonRead::Unauthorized => {
            clear_attention(app, memory, muted);
            return;
        }
        JsonRead::Error => 0,
    };

    let new_completions = match get_json(address, "/api/sessions/activity?limit=50", &cookie) {
        JsonRead::Ok(value) => {
            memory.observe_running(running_count(&value));
            memory.observe_completions(completion_keys(&value))
        }
        JsonRead::Unauthorized => {
            clear_attention(app, memory, muted);
            return;
        }
        JsonRead::Error => 0,
    };

    if stop.load(Ordering::Acquire) {
        return;
    }
    apply(
        app,
        AttentionSnapshot {
            approvals: memory.approvals(),
            failures: memory.failures(),
            completed: memory.completions(),
            running: memory.running(),
            muted,
            completion_sources: completion_sources(),
        },
        new_approvals + new_failures + new_completions,
        new_completions,
        ack_version,
    );
}

fn clear_attention(app: &AppHandle, memory: &mut MonitorMemory, muted: bool) {
    *memory = MonitorMemory::new();
    apply(
        app,
        AttentionSnapshot {
            approvals: 0,
            failures: 0,
            completed: 0,
            running: 0,
            muted,
            completion_sources: completion_sources(),
        },
        0,
        0,
        app.state::<AttentionState>().completion_ack_version(),
    );
}

/// Key-based dedupe: a replacement approval or failure that keeps the aggregate
/// count constant is still a newly entering identity and alerts.
struct MonitorMemory {
    /// Every actionable approval identity observed since the first successful
    /// scan (which baselines the current keys). Insertion ordered and capped by
    /// MAX_APPROVAL_KEYS with oldest-first eviction, so a request that returns
    /// after a Host reconnect does not re-alert.
    approvals_seen: Option<HashSet<String>>,
    approval_order: VecDeque<String>,
    /// Keys from the latest complete scan, used for the aggregate badge/tooltip.
    approvals_current: HashSet<String>,
    /// Fixed failure identities from the first successful failure read. They
    /// stay visible in the inbox but never re-alert.
    failure_baseline: Option<HashSet<String>>,
    /// Failure identities first observed after the baseline, insertion ordered,
    /// capped at MAX_FAILURE_KEYS with oldest-first eviction.
    failure_new: HashSet<String>,
    failure_order: VecDeque<String>,
    /// Successful completions from the first successful activity read are the
    /// baseline; only later explicit completions alert.
    completion_baseline: Option<HashSet<String>>,
    /// Identities retained so acknowledge/expiry never re-alerts on a later
    /// poll while the row remains in the API's bounded completion list.
    completion_history_order: VecDeque<String>,
    /// Unacknowledged completions with their expiry deadline.
    completion_new: HashMap<String, Instant>,
    completion_new_order: VecDeque<String>,
    completion_ack_version: u64,
    /// Explicitly observed started turns without a terminal event or disconnect.
    running: u64,
}

impl MonitorMemory {
    fn new() -> Self {
        Self {
            approvals_seen: None,
            approval_order: VecDeque::new(),
            approvals_current: HashSet::new(),
            failure_baseline: None,
            failure_new: HashSet::new(),
            failure_order: VecDeque::new(),
            completion_baseline: None,
            completion_history_order: VecDeque::new(),
            completion_new: HashMap::new(),
            completion_new_order: VecDeque::new(),
            completion_ack_version: 0,
            running: 0,
        }
    }

    fn approvals(&self) -> u32 {
        self.approvals_current.len() as u32
    }

    fn failures(&self) -> u32 {
        self.failure_new.len() as u32
    }

    fn completions(&self) -> u32 {
        self.completion_new.len() as u32
    }

    fn running(&self) -> u64 {
        self.running
    }

    fn observe_running(&mut self, running: u64) {
        self.running = running;
    }

    fn observe_approvals(&mut self, keys: Vec<String>) -> u32 {
        let current: HashSet<String> = keys.into_iter().take(MAX_APPROVAL_KEYS).collect();
        self.approvals_current = current.clone();
        if self.approvals_seen.is_none() {
            self.approvals_seen = Some(current.clone());
            self.approval_order.extend(current.iter().cloned());
            return 0;
        }
        let Some(seen) = self.approvals_seen.as_mut() else {
            return 0;
        };
        let mut fresh = 0;
        for key in current {
            if seen.contains(&key) {
                continue;
            }
            if seen.len() >= MAX_APPROVAL_KEYS {
                if let Some(oldest) = self.approval_order.pop_front() {
                    seen.remove(&oldest);
                }
            }
            seen.insert(key.clone());
            self.approval_order.push_back(key);
            fresh += 1;
        }
        fresh
    }

    fn observe_failures(&mut self, keys: Vec<String>) -> u32 {
        if self.failure_baseline.is_none() {
            self.failure_baseline = Some(keys.into_iter().take(MAX_FAILURE_KEYS).collect());
            return 0;
        }
        let Some(baseline) = self.failure_baseline.as_ref() else {
            return 0;
        };
        let mut fresh = 0;
        for key in keys {
            if baseline.contains(&key) || self.failure_new.contains(&key) {
                continue;
            }
            if self.failure_new.len() >= MAX_FAILURE_KEYS {
                // Oldest-first eviction. Evicted identities are the oldest new
                // observations, which fall outside the newest-50 read window.
                if let Some(oldest) = self.failure_order.pop_front() {
                    self.failure_new.remove(&oldest);
                }
            }
            self.failure_new.insert(key.clone());
            self.failure_order.push_back(key);
            fresh += 1;
        }
        fresh
    }

    fn observe_completions(&mut self, keys: Vec<String>) -> u32 {
        self.observe_completions_at(keys, Instant::now())
    }

    fn observe_completions_at(&mut self, keys: Vec<String>, now: Instant) -> u32 {
        self.prune_expired_completions(now);
        if self.completion_baseline.is_none() {
            self.completion_baseline = Some(HashSet::new());
            for key in keys.into_iter().take(MAX_COMPLETION_HISTORY_KEYS) {
                self.remember_completion(key);
            }
            return 0;
        }
        let mut fresh = 0;
        for key in keys {
            if self.completion_known(&key) || self.completion_new.contains_key(&key) {
                continue;
            }
            if self.completion_new.len() >= MAX_COMPLETION_KEYS {
                if let Some(oldest) = self.completion_new_order.pop_front() {
                    self.completion_new.remove(&oldest);
                    self.remember_completion(oldest);
                }
            }
            self.completion_new
                .insert(key.clone(), now + COMPLETION_TTL);
            self.completion_new_order.push_back(key);
            fresh += 1;
        }
        fresh
    }

    fn completion_known(&self, key: &str) -> bool {
        self.completion_baseline
            .as_ref()
            .is_some_and(|baseline| baseline.contains(key))
    }

    fn remember_completion(&mut self, key: String) {
        let Some(baseline) = self.completion_baseline.as_mut() else {
            return;
        };
        if !baseline.insert(key.clone()) {
            return;
        }
        self.completion_history_order.push_back(key);
        while baseline.len() > MAX_COMPLETION_HISTORY_KEYS {
            let Some(oldest) = self.completion_history_order.pop_front() else {
                break;
            };
            baseline.remove(&oldest);
        }
    }

    fn prune_expired_completions(&mut self, now: Instant) {
        while let Some(key) = self.completion_new_order.front() {
            let Some(expires_at) = self.completion_new.get(key) else {
                self.completion_new_order.pop_front();
                continue;
            };
            if *expires_at > now {
                break;
            }
            let key = self
                .completion_new_order
                .pop_front()
                .expect("completion order key disappeared");
            self.completion_new.remove(&key);
            self.remember_completion(key);
        }
    }

    fn acknowledge_completions(&mut self) {
        while let Some(key) = self.completion_new_order.pop_front() {
            self.completion_new.remove(&key);
            self.remember_completion(key);
        }
        self.completion_new.clear();
    }

    fn apply_completion_ack(&mut self, version: u64) {
        if version == self.completion_ack_version {
            return;
        }
        self.completion_ack_version = version;
        self.acknowledge_completions();
    }
}

enum CookieRead {
    Found(String),
    Missing,
    Unavailable,
}

fn read_session_cookie(app: &AppHandle) -> CookieRead {
    let Some(window) = app.get_webview_window("main") else {
        return CookieRead::Unavailable;
    };
    let cookies = match window.cookies() {
        Ok(cookies) => cookies,
        Err(error) => {
            log::warn!("Could not read attention cookies: {error}");
            return CookieRead::Unavailable;
        }
    };
    match cookies
        .into_iter()
        .find(|cookie| cookie.name() == SESSION_COOKIE)
        .map(|cookie| cookie.value().to_string())
    {
        Some(value) if is_safe_cookie_value(&value) => CookieRead::Found(value),
        Some(_) => CookieRead::Unavailable,
        None => CookieRead::Missing,
    }
}

fn is_safe_cookie_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'+' | b'/' | b'=')
        })
}

fn gateway_address(app: &AppHandle) -> Option<SocketAddr> {
    let status = app.state::<GatewayState>().status();
    let Some(base_url) = status.base_url else {
        return None;
    };
    let url = Url::parse(&base_url).ok()?;
    let host = url.host_str();
    if host != Some("127.0.0.1") && host != Some("localhost") {
        return None;
    }
    let port = url.port().unwrap_or(8060);
    Some(SocketAddr::from(([127, 0, 0, 1], port)))
}

fn requests_path(host_id: &str) -> String {
    format!("/api/hosts/{host_id}/requests")
}

fn online_host_ids(value: &Value) -> Vec<String> {
    value
        .get("hosts")
        .and_then(Value::as_array)
        .map(|hosts| {
            hosts
                .iter()
                .filter(|host| host.get("enabled").and_then(Value::as_bool) != Some(false))
                .filter(|host| host.get("status").and_then(Value::as_str) == Some("online"))
                .filter_map(|host| host.get("id").and_then(Value::as_str))
                .filter(|id| {
                    !id.is_empty()
                        && id
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                })
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// Mirror of the web approval projection: only command/file-change requests
/// with a routable thread are actionable, and only a live online Host counts.
fn actionable_request_keys(value: &Value, host_id: &str) -> Vec<String> {
    if value.get("connected").and_then(Value::as_bool) != Some(true) {
        return Vec::new();
    }
    if value.get("hostStatus").and_then(Value::as_str) != Some("online") {
        return Vec::new();
    }
    value
        .get("requests")
        .and_then(Value::as_array)
        .map(|requests| {
            requests
                .iter()
                .filter(|request| is_actionable_request(request))
                .filter_map(|request| request_key(request, host_id))
                .collect::<Vec<String>>()
        })
        .unwrap_or_default()
}

fn is_actionable_request(request: &Value) -> bool {
    let method = request.get("method").and_then(Value::as_str).unwrap_or("");
    if !APPROVAL_METHODS.contains(&method) {
        return false;
    }
    if request.get("id").is_none() {
        return false;
    }
    request
        .get("params")
        .and_then(|params| params.get("threadId"))
        .and_then(Value::as_str)
        .map(|thread| !thread.trim().is_empty())
        .unwrap_or(false)
}

/// `hostId:requestId`, using the Host that produced the read when the request
/// payload does not carry its own host.
fn request_key(request: &Value, host_id: &str) -> Option<String> {
    let id = match request.get("id") {
        Some(Value::String(id)) => id.clone(),
        Some(Value::Number(id)) => id.to_string(),
        _ => return None,
    };
    if id.is_empty() {
        return None;
    }
    let owner = request
        .get("hostId")
        .and_then(Value::as_str)
        .filter(|owner| !owner.is_empty())
        .unwrap_or(host_id);
    Some(format!("{owner}:{id}"))
}

fn failure_keys(value: &Value) -> Vec<String> {
    value
        .get("failures")
        .and_then(Value::as_array)
        .map(|failures| {
            failures
                .iter()
                .filter_map(failure_key)
                .collect::<Vec<String>>()
        })
        .unwrap_or_default()
}

fn failure_key(failure: &Value) -> Option<String> {
    let host_id = failure.get("hostId").and_then(Value::as_str).unwrap_or("");
    let thread_id = failure
        .get("threadId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let turn_id = failure.get("turnId").and_then(Value::as_str).unwrap_or("");
    if host_id.is_empty() || thread_id.is_empty() || turn_id.is_empty() {
        return None;
    }
    Some(format!("{host_id}:{thread_id}:{turn_id}"))
}

fn activity_key(activity: &Value) -> Option<String> {
    let host_id = activity.get("hostId").and_then(Value::as_str).unwrap_or("");
    let thread_id = activity
        .get("threadId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let turn_id = activity.get("turnId").and_then(Value::as_str).unwrap_or("");
    if host_id.is_empty() || thread_id.is_empty() || turn_id.is_empty() {
        return None;
    }
    Some(format!("{host_id}:{thread_id}:{turn_id}"))
}

fn completion_keys(value: &Value) -> Vec<String> {
    value
        .get("completions")
        .and_then(Value::as_array)
        .map(|completions| {
            completions
                .iter()
                .filter(|completion| {
                    completion.get("status").and_then(Value::as_str) == Some("completed")
                })
                .filter(|completion| completion_has_reliable_source(completion))
                .filter_map(activity_key)
                .collect::<Vec<String>>()
        })
        .unwrap_or_default()
}

/// The activity route is populated by the Codex turn observer. A future
/// provider annotation is honored only when that provider has a declared
/// terminal-event source; otherwise the completion stays unknown.
fn completion_has_reliable_source(activity: &Value) -> bool {
    let provider = activity
        .get("provider")
        .or_else(|| activity.get("providerId"))
        .and_then(Value::as_str);
    let provider = provider.unwrap_or("codex");
    COMPLETION_SOURCES
        .iter()
        .any(|source| source.provider == provider && source.reliable)
}

fn running_count(value: &Value) -> u64 {
    value
        .get("runningCount")
        .and_then(Value::as_u64)
        .unwrap_or(0)
}

enum JsonRead {
    Ok(Value),
    Unauthorized,
    Error,
}

fn get_json(address: SocketAddr, path: &str, cookie: &str) -> JsonRead {
    let mut stream = match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
        Ok(stream) => stream,
        Err(_) => return JsonRead::Error,
    };
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(READ_TIMEOUT));

    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAccept: application/json\r\nCookie: {cookie_name}={cookie}\r\nConnection: close\r\n\r\n",
        host = address.ip(),
        port = address.port(),
        cookie_name = SESSION_COOKIE,
        cookie = cookie,
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return JsonRead::Error;
    }

    let mut response = Vec::new();
    let mut buffer = [0u8; 8192];
    while response.len() < MAX_RESPONSE_BYTES {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => response.extend_from_slice(&buffer[..read]),
            Err(_) => break,
        }
    }
    if response.len() >= MAX_RESPONSE_BYTES {
        return JsonRead::Error;
    }
    if response.is_empty() {
        return JsonRead::Error;
    }

    let Some((headers, body)) = split_response(&response) else {
        return JsonRead::Error;
    };
    match response_status(&headers) {
        Some(200) => match serde_json::from_slice(&body) {
            Ok(value) => JsonRead::Ok(value),
            Err(_) => JsonRead::Error,
        },
        Some(401 | 403) => JsonRead::Unauthorized,
        _ => JsonRead::Error,
    }
}

fn response_status(headers: &str) -> Option<u16> {
    headers
        .lines()
        .next()?
        .split_ascii_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

fn split_response(response: &[u8]) -> Option<(String, Vec<u8>)> {
    let index = response.windows(4).position(|window| window == b"\r\n\r\n");
    let Some(index) = index else {
        return None;
    };
    let headers = String::from_utf8(response[..index].to_vec()).ok();
    headers.map(|headers| (headers, response[index + 4..].to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        net::TcpListener,
        sync::mpsc,
        time::{Duration, Instant},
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
            memory
                .observe_completions_at(completion_keys(&value), started + Duration::from_secs(1)),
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
}
