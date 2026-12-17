use std::{
    collections::{HashMap, HashSet, VecDeque},
    time::{Duration, Instant},
};

// Seen-set bounds. Pending approvals are bounded by the live scans (a few) but
// we still cap them; failure identities are capped with oldest-first eviction.
const MAX_APPROVAL_KEYS: usize = 512;
const MAX_FAILURE_KEYS: usize = 512;
// Completion alerts are a short-lived attention signal, not a history store.
// The API remains the source of the full activity history.
pub(super) const MAX_COMPLETION_KEYS: usize = 64;
const MAX_COMPLETION_HISTORY_KEYS: usize = 512;
pub(super) const COMPLETION_TTL: Duration = Duration::from_secs(15 * 60);

pub(super) struct FreshKeys {
    pub count: u32,
    pub keys: Vec<String>,
}

/// Key-based dedupe: a replacement approval or failure that keeps the aggregate
/// count constant is still a newly entering identity and alerts.
pub(super) struct MonitorMemory {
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
    pub(super) fn new() -> Self {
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

    pub(super) fn approvals(&self) -> u32 {
        self.approvals_current.len() as u32
    }

    pub(super) fn failures(&self) -> u32 {
        self.failure_new.len() as u32
    }

    pub(super) fn completions(&self) -> u32 {
        self.completion_new.len() as u32
    }

    pub(super) fn running(&self) -> u64 {
        self.running
    }

    pub(super) fn observe_running(&mut self, running: u64) {
        self.running = running;
    }

    pub(super) fn observe_approvals(&mut self, keys: Vec<String>) -> u32 {
        self.observe_approvals_detailed(keys).count
    }

    pub(super) fn observe_approvals_detailed(&mut self, keys: Vec<String>) -> FreshKeys {
        let current: HashSet<String> = keys.into_iter().take(MAX_APPROVAL_KEYS).collect();
        self.approvals_current = current.clone();
        if self.approvals_seen.is_none() {
            self.approvals_seen = Some(current.clone());
            self.approval_order.extend(current.iter().cloned());
            return FreshKeys {
                count: 0,
                keys: Vec::new(),
            };
        }
        let Some(seen) = self.approvals_seen.as_mut() else {
            return FreshKeys {
                count: 0,
                keys: Vec::new(),
            };
        };
        let mut fresh = Vec::new();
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
            self.approval_order.push_back(key.clone());
            fresh.push(key);
        }
        self.fresh_keys(fresh)
    }

    pub(super) fn observe_failures(&mut self, keys: Vec<String>) -> u32 {
        self.observe_failures_detailed(keys).count
    }

    pub(super) fn observe_failures_detailed(&mut self, keys: Vec<String>) -> FreshKeys {
        if self.failure_baseline.is_none() {
            self.failure_baseline = Some(keys.into_iter().take(MAX_FAILURE_KEYS).collect());
            return FreshKeys {
                count: 0,
                keys: Vec::new(),
            };
        }
        let Some(baseline) = self.failure_baseline.as_ref() else {
            return FreshKeys {
                count: 0,
                keys: Vec::new(),
            };
        };
        let mut fresh = Vec::new();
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
            self.failure_order.push_back(key.clone());
            fresh.push(key);
        }
        self.fresh_keys(fresh)
    }

    pub(super) fn observe_completions(&mut self, keys: Vec<String>) -> u32 {
        self.observe_completions_at(keys, Instant::now())
    }

    pub(super) fn observe_completions_at(&mut self, keys: Vec<String>, now: Instant) -> u32 {
        self.observe_completions_detailed_at(keys, now).count
    }

    pub(super) fn observe_completions_detailed_at(
        &mut self,
        keys: Vec<String>,
        now: Instant,
    ) -> FreshKeys {
        self.prune_expired_completions(now);
        if self.completion_baseline.is_none() {
            self.completion_baseline = Some(HashSet::new());
            for key in keys.into_iter().take(MAX_COMPLETION_HISTORY_KEYS) {
                self.remember_completion(key);
            }
            return FreshKeys {
                count: 0,
                keys: Vec::new(),
            };
        }
        let mut fresh = Vec::new();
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
            self.completion_new_order.push_back(key.clone());
            fresh.push(key);
        }
        self.fresh_keys(fresh)
    }

    fn fresh_keys(&self, keys: Vec<String>) -> FreshKeys {
        FreshKeys {
            count: keys.len() as u32,
            keys,
        }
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

    pub(super) fn prune_expired_completions(&mut self, now: Instant) {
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

    pub(super) fn acknowledge_completions(&mut self) {
        while let Some(key) = self.completion_new_order.pop_front() {
            self.completion_new.remove(&key);
            self.remember_completion(key);
        }
        self.completion_new.clear();
    }

    pub(super) fn apply_completion_ack(&mut self, version: u64) {
        if version == self.completion_ack_version {
            return;
        }
        self.completion_ack_version = version;
        self.acknowledge_completions();
    }
}
