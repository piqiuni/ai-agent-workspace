use serde_json::Value;

pub(super) const MAX_COUNT: u32 = 999;

pub(super) const APPROVAL_METHODS: [&str; 2] = [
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

pub(super) fn completion_sources() -> Vec<CompletionSource> {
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
    pub(super) fn bounded(self) -> Self {
        Self {
            approvals: self.approvals.min(MAX_COUNT),
            failures: self.failures.min(MAX_COUNT),
            completed: self.completed.min(MAX_COUNT),
            running: self.running,
            muted: self.muted,
            completion_sources: self.completion_sources,
        }
    }

    pub(super) fn alert_total(&self) -> u32 {
        self.approvals + self.failures + self.completed
    }

    pub(super) fn unknown_completion_providers(&self) -> Vec<&str> {
        self.completion_sources
            .iter()
            .filter(|source| !source.reliable)
            .map(|source| source.provider)
            .collect()
    }
}

pub(super) fn requests_path(host_id: &str) -> String {
    format!("/api/hosts/{host_id}/requests")
}

pub(super) fn online_host_ids(value: &Value) -> Vec<String> {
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
pub(super) fn actionable_request_keys(value: &Value, host_id: &str) -> Vec<String> {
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

pub(super) fn failure_keys(value: &Value) -> Vec<String> {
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

pub(super) fn failure_key(failure: &Value) -> Option<String> {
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

pub(super) fn completion_keys(value: &Value) -> Vec<String> {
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

pub(super) fn running_count(value: &Value) -> u64 {
    value
        .get("runningCount")
        .and_then(Value::as_u64)
        .unwrap_or(0)
}
