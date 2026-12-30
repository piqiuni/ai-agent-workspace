mod cookie;
mod memory;
mod snapshot;
mod tray;

#[cfg(test)]
mod tests;

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager, State, Wry, menu::MenuItem};

use crate::notifications::{
    approval_intents, completion_intents, deliver, epoch_ms, failure_intents, host_display_names,
    select_fresh_intents,
};

use cookie::{CookieRead, JsonRead, KeepAliveClient, gateway_address, read_session_cookie};
use memory::MonitorMemory;
use snapshot::{
    actionable_request_keys, completion_keys, completion_sources, failure_keys, online_host_ids,
    requests_path, running_count,
};
use tray::{publish, stop_user_attention, tooltip_text};

pub use snapshot::AttentionSnapshot;
#[allow(unused_imports)]
pub use snapshot::CompletionSource;

pub const TRAY_ID: &str = "attention-tray";
pub const INBOX_MENU_ID: &str = "inbox";
pub const ACTIVITY_MENU_ID: &str = "activity";
pub const ACTIVITY_EVENT_NAME: &str = "open-activity";
pub const EVENT_NAME: &str = "attention";

const POLL_INTERVAL: Duration = Duration::from_secs(30);
const MONITOR_SLEEP_SLICE: Duration = Duration::from_millis(250);
const MONITOR_STOP_TIMEOUT: Duration = Duration::from_secs(2);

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
        let mut client = KeepAliveClient::new();
        let mut cached_cookie: Option<String> = None;
        while !thread_stop.load(Ordering::Acquire) {
            poll_once(&worker, &mut memory, &mut client, &mut cached_cookie, &thread_stop);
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

fn poll_once(
    app: &AppHandle,
    memory: &mut MonitorMemory,
    client: &mut KeepAliveClient,
    cached_cookie: &mut Option<String>,
    stop: &AtomicBool,
) {
    let state = app.state::<AttentionState>();
    let ack_version = state.completion_ack_version();
    memory.apply_completion_ack(ack_version);
    let muted = state.muted();
    let notification_settings = app.state::<crate::notifications::NotificationState>().settings();
    if stop.load(Ordering::Acquire) {
        return;
    }
    let cookie = if let Some(existing) = cached_cookie.clone() {
        Some(existing)
    } else {
        match read_session_cookie(app) {
            CookieRead::Found(cookie) => {
                *cached_cookie = Some(cookie.clone());
                Some(cookie)
            }
            CookieRead::Missing => {
                *cached_cookie = None;
                None
            }
            CookieRead::Unavailable => return,
        }
    };

    let Some(address) = gateway_address(app) else {
        return;
    };

    // Unreadable snapshot: keep the previous tray state instead of presenting
    // an unobserved zero.
    let hosts = match client.get_json_with_optional_cookie(address, "/api/hosts", cookie.as_deref()) {
        JsonRead::Ok(value) => value,
        JsonRead::Unauthorized => {
            *cached_cookie = None;
            client.reset();
            clear_attention(app, memory, muted);
            return;
        }
        JsonRead::Error => return,
    };

    let now = epoch_ms();
    let host_names = host_display_names(&hosts);
    let mut approval_keys = Vec::new();
    let mut approval_notifications = Vec::new();
    for host_id in online_host_ids(&hosts) {
        if stop.load(Ordering::Acquire) {
            return;
        }
        match client.get_json_with_optional_cookie(address, &requests_path(&host_id), cookie.as_deref()) {
            JsonRead::Ok(requests) => {
                approval_keys.extend(actionable_request_keys(&requests, &host_id));
                let host_name = host_names.get(&host_id).cloned().unwrap_or_default();
                approval_notifications.extend(
                    approval_intents(&requests, &host_id, &host_name, now),
                );
            }
            JsonRead::Unauthorized => {
                *cached_cookie = None;
                client.reset();
                clear_attention(app, memory, muted);
                return;
            }
            JsonRead::Error => {}
        }
    }
    // The current badge is the union of this scan's readable Hosts. A Host that
    // could not be sampled must not contribute stale approvals, while its keys
    // remain in the dedupe history so a reconnect does not re-alert.
    let new_approvals = memory.observe_approvals_detailed(approval_keys);

    let (new_failures, failure_intents) =
        match client.get_json_with_optional_cookie(address, "/api/sessions/failures?limit=50", cookie.as_deref()) {
        JsonRead::Ok(value) => (
            memory.observe_failures_detailed(failure_keys(&value)),
            failure_intents(&value, now),
        ),
        JsonRead::Unauthorized => {
            *cached_cookie = None;
            client.reset();
            clear_attention(app, memory, muted);
            return;
        }
        JsonRead::Error => (
            memory.observe_failures_detailed(Vec::new()),
            Vec::new(),
        ),
    };

    let (new_completions, completion_intents) =
        match client.get_json_with_optional_cookie(address, "/api/sessions/activity?limit=50", cookie.as_deref()) {
        JsonRead::Ok(value) => {
            memory.observe_running(running_count(&value));
            (
                memory.observe_completions_detailed_at(
                    completion_keys(&value),
                    Instant::now(),
                ),
                completion_intents(&value, now),
            )
        }
        JsonRead::Unauthorized => {
            *cached_cookie = None;
            client.reset();
            clear_attention(app, memory, muted);
            return;
        }
        JsonRead::Error => (
            memory.observe_completions_detailed_at(Vec::new(), Instant::now()),
            Vec::new(),
        ),
    };

    if stop.load(Ordering::Acquire) {
        return;
    }
    let notification_intents = [
        select_fresh_intents(approval_notifications, &new_approvals.keys),
        select_fresh_intents(failure_intents, &new_failures.keys),
        select_fresh_intents(completion_intents, &new_completions.keys),
    ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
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
        new_approvals.count + new_failures.count + new_completions.count,
        new_completions.count,
        ack_version,
    );
    deliver(app, &notification_settings, notification_intents);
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
