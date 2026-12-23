use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use russh::client::{self, Config};
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::{
    Algorithm as KeyAlgorithm, EcdsaCurve, HashAlg, PrivateKey, PrivateKeyWithHashAlg,
    PublicKeyOrCertificate,
};
use russh::{ChannelMsg, Disconnect};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::sync::mpsc;
use zeroize::{Zeroize, Zeroizing};

const KEY_HANDLE_PREFIX: &str = "sshkey:v1:";
const ROUTE_HANDLE_PREFIX: &str = "sshroute:v1:";
const TUNNEL_HANDLE_PREFIX: &str = "sshfwd:v1:";
const POLICY_VERSION: &str = "ssh-direct-policy-v1";
const MAX_FRAME_BYTES: usize = 65_535;
const MAX_QUEUED_BYTES: usize = 256 * 1024;
const MAX_CONTROL_QUEUE: usize = 4;
const MAX_POLL_TIMEOUT_MS: u64 = 5_000;
const EXPECTED_CONNECT_TIMEOUT_MS: u64 = 15_000;
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_CHANNELS: u64 = 4;
const MOBILE_PROTOCOL_PORT_DENYLIST: u64 = 8_060;

pub(crate) type SshResult<T> = Result<T, &'static str>;

struct InboundState {
    frames: VecDeque<Vec<u8>>,
    queued_bytes: usize,
    closed_code: Option<String>,
}

struct InboundQueue {
    state: Mutex<InboundState>,
    wake: Condvar,
}

impl InboundQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(InboundState {
                frames: VecDeque::new(),
                queued_bytes: 0,
                closed_code: None,
            }),
            wake: Condvar::new(),
        }
    }

    fn push(&self, data: &[u8]) -> bool {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.closed_code.is_some()
            || data.is_empty()
            || state.queued_bytes.saturating_add(data.len()) > MAX_QUEUED_BYTES
        {
            return false;
        }
        for chunk in data.chunks(MAX_FRAME_BYTES) {
            state.frames.push_back(chunk.to_vec());
            state.queued_bytes += chunk.len();
        }
        self.wake.notify_all();
        true
    }

    fn close(&self, code: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for frame in &mut state.frames {
            frame.zeroize();
        }
        state.frames.clear();
        state.queued_bytes = 0;
        if state.closed_code.is_none() {
            state.closed_code = Some(code.to_owned());
        }
        self.wake.notify_all();
    }

    fn poll(&self, timeout_ms: u64) -> SshResult<Value> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if let Some(mut frame) = state.frames.pop_front() {
                state.queued_bytes = state.queued_bytes.saturating_sub(frame.len());
                let encoded = URL_SAFE_NO_PAD.encode(&frame);
                frame.zeroize();
                return Ok(json!({ "kind": "data", "bytes": encoded }));
            }
            if let Some(code) = state.closed_code.clone() {
                return Ok(json!({ "kind": "closed", "code": code }));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(json!({ "kind": "timeout" }));
            }
            let (next, _) = self
                .wake
                .wait_timeout(state, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
        }
    }

    fn is_closed(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .closed_code
            .is_some()
    }
}

struct SshTunnel {
    route_handle: String,
    credential_handle: String,
    control_tx: mpsc::Sender<SshCommand>,
    inbound: Arc<InboundQueue>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct ApprovedRoute {
    gateway_id: String,
    device_id: String,
    route_id: String,
    route_digest: String,
    host: String,
    port: u16,
    username: String,
    host_key_algorithm: String,
    host_key_fingerprint: String,
    mobile_protocol_port: u16,
    credential_handle: String,
    grant_revision: u64,
    purpose: String,
    revocation_epoch: u64,
}

enum SshCommand {
    Send(Zeroizing<Vec<u8>>),
    Close(std::sync::mpsc::SyncSender<Result<(), &'static str>>),
}

#[derive(Default)]
struct SshRegistry {
    tunnels: HashMap<String, Arc<SshTunnel>>,
    opening: HashMap<String, usize>,
    revoked_handles: HashSet<String>,
    routes: HashMap<String, ApprovedRoute>,
    revoked_routes: HashSet<String>,
    revocation_epoch: u64,
}

static SSH_REGISTRY: OnceLock<Mutex<SshRegistry>> = OnceLock::new();
static SSH_RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();

fn registry() -> &'static Mutex<SshRegistry> {
    SSH_REGISTRY.get_or_init(|| Mutex::new(SshRegistry::default()))
}

fn ssh_runtime() -> &'static tokio::runtime::Runtime {
    SSH_RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .thread_name("sovrel-ssh")
            .build()
            .expect("failed to initialize SSH runtime")
    })
}

struct PinnedHostKeyHandler {
    expected_algorithm: String,
    expected_fingerprint: String,
    mismatch: Arc<AtomicBool>,
}

impl client::Handler for PinnedHostKeyHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        if server_public_key.certificate().is_some() {
            self.mismatch.store(true, Ordering::SeqCst);
            return Ok(false);
        }
        let key = server_public_key.public_key();
        if !host_key_algorithm_matches(server_public_key, &self.expected_algorithm) {
            self.mismatch.store(true, Ordering::SeqCst);
            return Ok(false);
        }
        let observed = key.fingerprint(HashAlg::Sha256).to_string();
        let matches: bool = observed
            .as_bytes()
            .ct_eq(self.expected_fingerprint.as_bytes())
            .into();
        if !matches {
            self.mismatch.store(true, Ordering::SeqCst);
        }
        Ok(matches)
    }
}

pub(crate) fn inspect_seed(seed_bytes: &[u8]) -> SshResult<Value> {
    let seed = decode_seed_bytes(seed_bytes)?;
    let (_private, algorithm, public_key, fingerprint) = key_material(&seed)?;
    Ok(json!({
        "algorithm": algorithm,
        "publicKey": public_key,
        "fingerprint": fingerprint,
    }))
}

fn parse_route(object: &Map<String, Value>) -> SshResult<ApprovedRoute> {
    let gateway_id = text(object, "gatewayId")?.to_owned();
    let device_id = text(object, "deviceId")?.to_owned();
    if !valid_gateway_id(&gateway_id) || !valid_device_id(&device_id) {
        return Err("ssh_policy_invalid");
    }
    let credential_handle = text(object, "credentialHandle")?.to_owned();
    validate_key_handle(&credential_handle)?;
    let route_id = text(object, "routeId")?.to_owned();
    let route_digest = text(object, "routeDigest")?.to_owned();
    if !valid_digest(&route_id) || !valid_digest(&route_digest) {
        return Err("ssh_policy_invalid");
    }
    let purpose = text(object, "purpose")?.to_owned();
    let grant_revision = u64_field_allow_zero(object, "grantRevision")?;
    let revocation_epoch = u64_field_allow_zero(object, "revocationEpoch")?;
    if !matches!(purpose.as_str(), "pairing" | "approved")
        || (purpose == "pairing" && grant_revision != 0)
        || (purpose == "approved" && grant_revision == 0)
    {
        return Err("ssh_policy_invalid");
    }
    let route = object_field(object, "route")?;
    let host = text(route, "host")?.to_owned();
    let port = u16_field(route, "port")?;
    let username = text(route, "username")?.to_owned();
    let host_key_algorithm = text(route, "hostKeyAlgorithm")?.to_owned();
    let host_key_fingerprint = normalize_fingerprint(text(route, "hostKeyFingerprint")?)?;
    let mobile_protocol_port = u16_field(route, "mobileProtocolPort")?;
    if !valid_endpoint_host(&host)
        || port == 0
        || port == MOBILE_PROTOCOL_PORT_DENYLIST as u16
        || !valid_username(&username)
        || preferred_host_key_algorithms(&host_key_algorithm).is_err()
        || mobile_protocol_port < 1_024
        || mobile_protocol_port == MOBILE_PROTOCOL_PORT_DENYLIST as u16
        || mobile_protocol_port == port
    {
        return Err("ssh_policy_invalid");
    }
    Ok(ApprovedRoute {
        gateway_id,
        device_id,
        route_id,
        route_digest,
        host,
        port,
        username,
        host_key_algorithm,
        host_key_fingerprint,
        mobile_protocol_port,
        credential_handle,
        grant_revision,
        purpose,
        revocation_epoch,
    })
}

pub(crate) fn install_route(object: &Map<String, Value>) -> SshResult<Value> {
    let route_handle = text(object, "routeHandle")?;
    validate_route_handle(route_handle)?;
    let route = parse_route(object)?;
    let mut state = registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if state.revoked_routes.contains(route_handle)
        || state.revoked_handles.contains(&route.credential_handle)
    {
        return Err("ssh_credential_unavailable");
    }
    if route.revocation_epoch < state.revocation_epoch {
        return Err("ssh_session_revoked");
    }
    state.revocation_epoch = route.revocation_epoch;
    match state.routes.get(route_handle) {
        Some(existing) if existing != &route => Err("ssh_policy_invalid"),
        Some(_) => Ok(json!({ "installed": true })),
        None => {
            state.routes.insert(route_handle.to_owned(), route);
            Ok(json!({ "installed": true }))
        }
    }
}

pub(crate) fn open_with_seed(object: &Map<String, Value>, seed_bytes: &[u8]) -> SshResult<Value> {
    if text(object, "policyVersion")? != POLICY_VERSION {
        return Err("ssh_policy_invalid");
    }
    let route_handle = text(object, "routeHandle")?;
    validate_route_handle(route_handle)?;
    let credential_handle = text(object, "handleId")?;
    validate_key_handle(credential_handle)?;
    let route_id = text(object, "routeId")?;
    let route_digest = text(object, "routeDigest")?;
    let purpose = text(object, "purpose")?;
    let grant_revision = u64_field_allow_zero(object, "grantRevision")?;
    let expected_epoch = u64_field_allow_zero(object, "revocationEpoch")?;
    let connect_timeout_ms = u64_field(object, "connectTimeoutMs")?;
    if connect_timeout_ms != EXPECTED_CONNECT_TIMEOUT_MS {
        return Err("ssh_policy_invalid");
    }
    let seed = decode_seed_bytes(seed_bytes)?;

    let tunnel_handle = format!("{TUNNEL_HANDLE_PREFIX}{}", random_uuid()?);
    let (route, task_epoch) = {
        let mut state = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.revoked_routes.contains(route_handle)
            || state.revoked_handles.contains(credential_handle)
        {
            return Err("ssh_credential_unavailable");
        }
        let route = state
            .routes
            .get(route_handle)
            .cloned()
            .ok_or("ssh_route_not_approved")?;
        if expected_epoch < state.revocation_epoch
            || route.revocation_epoch != state.revocation_epoch
        {
            return Err("ssh_session_revoked");
        }
        if route.credential_handle != credential_handle
            || route.route_id != route_id
            || route.route_digest != route_digest
            || route.purpose != purpose
            || route.grant_revision != grant_revision
        {
            return Err("ssh_policy_invalid");
        }
        let active = state
            .tunnels
            .values()
            .filter(|tunnel| tunnel.credential_handle == credential_handle)
            .count()
            + state.opening.get(credential_handle).copied().unwrap_or(0);
        if active >= MAX_CHANNELS as usize {
            return Err("ssh_forward_rejected");
        }
        *state
            .opening
            .entry(credential_handle.to_owned())
            .or_default() += 1;
        (route, state.revocation_epoch)
    };
    let preferred_keys = preferred_host_key_algorithms(&route.host_key_algorithm)?;

    let (initial_tx, initial_rx) = std::sync::mpsc::sync_channel(1);
    let (control_tx, control_rx) = mpsc::channel(MAX_CONTROL_QUEUE);
    let inbound = Arc::new(InboundQueue::new());
    let cancelled = Arc::new(AtomicBool::new(false));
    let task_handle = tunnel_handle.clone();
    let task_credential = credential_handle.to_owned();
    let task_route = route_handle.to_owned();
    let task_cancelled = Arc::clone(&cancelled);
    let connect_timeout = Duration::from_millis(connect_timeout_ms);

    ssh_runtime().spawn(async move {
        let opened = open_connection(
            &seed,
            &route.host,
            route.port,
            &route.username,
            &route.host_key_algorithm,
            preferred_keys,
            &route.host_key_fingerprint,
            route.mobile_protocol_port,
            connect_timeout,
        )
        .await;
        match opened {
            Ok((session, channel)) => {
                let (mut read_half, write_half) = channel.split();
                let tunnel = Arc::new(SshTunnel {
                    route_handle: task_route.clone(),
                    credential_handle: task_credential.clone(),
                    control_tx,
                    inbound: Arc::clone(&inbound),
                });
                let rejected = {
                    let mut state = registry()
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    release_opening(&mut state, &task_credential);
                    if state.revoked_handles.contains(&task_credential)
                        || state.revoked_routes.contains(&task_route)
                        || state.revocation_epoch != task_epoch
                        || task_cancelled.load(Ordering::SeqCst)
                    {
                        true
                    } else {
                        state.tunnels.insert(task_handle.clone(), tunnel);
                        false
                    }
                };
                if rejected {
                    let _ = session
                        .disconnect(Disconnect::ByApplication, "", "en")
                        .await;
                    let _ = initial_tx.send(Err("ssh_credential_unavailable"));
                    return;
                }
                let _ = initial_tx.send(Ok(()));
                run_connection(session, &mut read_half, write_half, control_rx, inbound).await;
            }
            Err(code) => {
                let mut state = registry()
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                release_opening(&mut state, &task_credential);
                let _ = initial_tx.send(Err(code));
            }
        }
    });

    match initial_rx.recv_timeout(connect_timeout + Duration::from_secs(5)) {
        Ok(Ok(())) => Ok(json!({ "handleId": tunnel_handle })),
        Ok(Err(code)) => Err(code),
        Err(_) => {
            cancelled.store(true, Ordering::SeqCst);
            let mut state = registry()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(tunnel) = state.tunnels.remove(&tunnel_handle) {
                tunnel.inbound.close("closed");
            }
            Err("ssh_native_connect_failed")
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn open_connection(
    seed: &Zeroizing<[u8; 32]>,
    host: &str,
    port: u16,
    username: &str,
    expected_algorithm: &str,
    preferred_keys: Vec<KeyAlgorithm>,
    expected_fingerprint: &str,
    destination_port: u16,
    connect_timeout: Duration,
) -> SshResult<(
    client::Handle<PinnedHostKeyHandler>,
    russh::Channel<client::Msg>,
)> {
    let mismatch = Arc::new(AtomicBool::new(false));
    let mut config = Config::default();
    config.client_id =
        russh::SshId::Standard(std::borrow::Cow::Borrowed("SSH-2.0-SovrelMobileSSH_1.0"));
    config.window_size = 256 * 1024;
    config.maximum_packet_size = 32_768;
    config.channel_buffer_size = 16;
    config.max_channels = 1;
    config.preferred.key = std::borrow::Cow::Owned(preferred_keys);
    config.inactivity_timeout = Some(Duration::from_secs(120));
    config.keepalive_interval = Some(Duration::from_secs(10));
    config.keepalive_max = 3;
    config.nodelay = true;

    let handler = PinnedHostKeyHandler {
        expected_algorithm: expected_algorithm.to_owned(),
        expected_fingerprint: expected_fingerprint.to_owned(),
        mismatch: Arc::clone(&mismatch),
    };
    let key_pair = Ed25519Keypair::from_seed(seed);
    let private_key = PrivateKey::from(key_pair);

    let result = tokio::time::timeout(connect_timeout, async move {
        let mut session = client::connect(Arc::new(config), (host, port), handler)
            .await
            .map_err(|_| {
                if mismatch.load(Ordering::SeqCst) {
                    "ssh_host_key_mismatch"
                } else {
                    "ssh_transport_unavailable"
                }
            })?;

        let hash_alg = session
            .best_supported_rsa_hash()
            .await
            .map_err(|_| "ssh_credential_rejected")?
            .flatten();
        let auth = session
            .authenticate_publickey(
                username,
                PrivateKeyWithHashAlg::new(Arc::new(private_key), hash_alg),
            )
            .await
            .map_err(|_| "ssh_credential_rejected")?;
        if !auth.success() {
            return Err("ssh_credential_rejected");
        }

        let channel = session
            .channel_open_direct_tcpip("127.0.0.1", u32::from(destination_port), "127.0.0.1", 0)
            .await
            .map_err(|error| match error {
                russh::Error::ChannelOpenFailure(_) => "ssh_forward_rejected",
                _ => "ssh_transport_unavailable",
            })?;
        Ok((session, channel))
    })
    .await;

    match result {
        Ok(value) => value,
        Err(_) => Err("ssh_native_connect_failed"),
    }
}

async fn run_connection(
    session: client::Handle<PinnedHostKeyHandler>,
    read_half: &mut russh::ChannelReadHalf,
    write_half: russh::ChannelWriteHalf<client::Msg>,
    mut control_rx: mpsc::Receiver<SshCommand>,
    inbound: Arc<InboundQueue>,
) {
    loop {
        tokio::select! {
            command = control_rx.recv() => {
                match command {
                    Some(SshCommand::Send(mut data)) => {
                        let result = write_half.data(&data[..]).await;
                        data.zeroize();
                        if result.is_err() {
                            inbound.close("transport_closed");
                            let _ = session
                                .disconnect(Disconnect::ByApplication, "", "en")
                                .await;
                            break;
                        }
                    }
                    Some(SshCommand::Close(reply)) => {
                        let _ = write_half.close().await;
                        let _ = session
                            .disconnect(Disconnect::ByApplication, "", "en")
                            .await;
                        inbound.close("closed");
                        let _ = reply.send(Ok(()));
                        break;
                    }
                    None => {
                        inbound.close("closed");
                        let _ = write_half.close().await;
                        let _ = session
                            .disconnect(Disconnect::ByApplication, "", "en")
                            .await;
                        break;
                    }
                }
            }
            message = read_half.wait() => {
                match message {
                    Some(ChannelMsg::Data { data }) => {
                        if !inbound.push(&data) {
                            inbound.close("slow_consumer");
                            let _ = write_half.close().await;
                            let _ = session
                                .disconnect(Disconnect::ByApplication, "", "en")
                                .await;
                            break;
                        }
                    }
                    Some(ChannelMsg::Eof)
                    | Some(ChannelMsg::Close)
                    | None => {
                        inbound.close("peer_closed");
                        let _ = write_half.close().await;
                        let _ = session
                            .disconnect(Disconnect::ByApplication, "", "en")
                            .await;
                        break;
                    }
                    Some(ChannelMsg::WindowAdjusted { .. })
                    | Some(ChannelMsg::Success)
                    | Some(ChannelMsg::Failure) => {}
                    _ => {
                        inbound.close("protocol_error");
                        let _ = write_half.close().await;
                        let _ = session
                            .disconnect(Disconnect::ByApplication, "", "en")
                            .await;
                        break;
                    }
                }
            }
        }
    }
    inbound.close("closed");
}

pub(crate) fn poll(object: &Map<String, Value>) -> SshResult<Value> {
    let handle = text(object, "handleId")?;
    validate_tunnel_handle(handle)?;
    let timeout_ms = u64_field(object, "timeoutMs")?;
    if timeout_ms == 0 || timeout_ms > MAX_POLL_TIMEOUT_MS {
        return Err("invalid_parameter");
    }
    let tunnel = find_tunnel(handle)?;
    tunnel.inbound.poll(timeout_ms)
}

pub(crate) fn send(object: &Map<String, Value>) -> SshResult<Value> {
    let handle = text(object, "handleId")?;
    validate_tunnel_handle(handle)?;
    let frame = Zeroizing::new(decode_bytes(text(object, "frame")?)?);
    if frame.is_empty() || frame.len() > MAX_FRAME_BYTES {
        return Err("ssh_forward_rejected");
    }
    let tunnel = find_tunnel(handle)?;
    if tunnel.inbound.is_closed() || tunnel.control_tx.is_closed() {
        return Err("ssh_session_closed");
    }
    match tunnel.control_tx.try_send(SshCommand::Send(frame)) {
        Ok(()) => Ok(json!({})),
        Err(mpsc::error::TrySendError::Full(_)) => Err("ssh_forward_rejected"),
        Err(mpsc::error::TrySendError::Closed(_)) => Err("ssh_session_closed"),
    }
}

pub(crate) fn close(object: &Map<String, Value>) -> SshResult<Value> {
    let handle = text(object, "handleId")?;
    validate_tunnel_handle(handle)?;
    close_tunnel(handle)?;
    Ok(json!({}))
}

pub(crate) fn revoke_credential(object: &Map<String, Value>) -> SshResult<Value> {
    let credential = text(object, "keyHandle")?;
    validate_key_handle(credential)?;
    {
        let mut state = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.revoked_handles.insert(credential.to_owned());
        let routes = state
            .routes
            .iter()
            .filter(|(_, route)| route.credential_handle == credential)
            .map(|(handle, _)| handle.clone())
            .collect::<Vec<_>>();
        state.revoked_routes.extend(routes);
    }
    let closed = close_credential_tunnels(credential, "credential_revoked")?;
    Ok(json!({ "closed": closed }))
}

pub(crate) fn revoke_route(object: &Map<String, Value>) -> SshResult<Value> {
    let route_handle = text(object, "routeHandle")?;
    let credential = text(object, "keyHandle")?;
    validate_route_handle(route_handle)?;
    validate_key_handle(credential)?;
    {
        let mut state = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.revoked_routes.insert(route_handle.to_owned());
        state.revoked_handles.insert(credential.to_owned());
        state.routes.retain(|handle, route| {
            handle != route_handle && route.credential_handle != credential
        });
    }
    let closed = close_route_tunnels(route_handle, credential, "route_revoked")?;
    Ok(json!({ "closed": closed }))
}

pub(crate) fn quiesce_credential(object: &Map<String, Value>) -> SshResult<Value> {
    let credential = text(object, "keyHandle")?;
    validate_key_handle(credential)?;
    let closed = close_credential_tunnels(credential, "credential_rotated")?;
    Ok(json!({ "closed": closed }))
}

pub(crate) fn revoke_all() -> SshResult<Value> {
    let credentials = {
        let mut state = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let credentials = state
            .tunnels
            .values()
            .map(|tunnel| tunnel.credential_handle.clone())
            .chain(state.opening.keys().cloned())
            .collect::<HashSet<_>>();
        state.revoked_handles.extend(credentials.iter().cloned());
        state.revocation_epoch = state.revocation_epoch.saturating_add(1);
        let routes = state.routes.keys().cloned().collect::<Vec<_>>();
        state.revoked_routes.extend(routes);
        credentials
    };
    let mut closed = 0;
    let mut first_error = None;
    for credential in credentials {
        match close_credential_tunnels(&credential, "credential_revoked") {
            Ok(count) => closed += count,
            Err(code) => {
                if first_error.is_none() {
                    first_error = Some(code);
                }
            }
        }
    }
    if let Some(code) = first_error {
        return Err(code);
    }
    Ok(json!({ "closed": closed }))
}

pub(crate) fn forget_key(object: &Map<String, Value>) -> SshResult<Value> {
    let credential = text(object, "keyHandle")?;
    validate_key_handle(credential)?;
    let mut state = registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let active = state
        .tunnels
        .values()
        .any(|tunnel| tunnel.credential_handle == credential);
    if active {
        return Err("ssh_tunnel_close_failed");
    }
    state.revoked_handles.insert(credential.to_owned());
    Ok(json!({ "revoked": true }))
}

pub(crate) fn drop_all_sessions() {
    let mut state = registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.revocation_epoch = state.revocation_epoch.saturating_add(1);
    let credentials = state
        .tunnels
        .values()
        .map(|tunnel| tunnel.credential_handle.clone())
        .chain(state.opening.keys().cloned())
        .collect::<Vec<_>>();
    state.revoked_handles.extend(credentials);
    let routes = state.routes.keys().cloned().collect::<Vec<_>>();
    state.revoked_routes.extend(routes);
    for tunnel in state.tunnels.values() {
        tunnel.inbound.close("credential_revoked");
    }
    state.tunnels.clear();
    state.opening.clear();
    state.routes.clear();
}

fn close_credential_tunnels(credential: &str, reason: &str) -> SshResult<usize> {
    close_matching_tunnels(|tunnel| tunnel.credential_handle == credential, reason)
}

fn close_route_tunnels(route_handle: &str, credential: &str, reason: &str) -> SshResult<usize> {
    close_matching_tunnels(
        |tunnel| tunnel.route_handle == route_handle || tunnel.credential_handle == credential,
        reason,
    )
}

fn close_matching_tunnels(matches: impl Fn(&SshTunnel) -> bool, reason: &str) -> SshResult<usize> {
    let handles = {
        let state = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state
            .tunnels
            .iter()
            .filter(|(_, tunnel)| matches(tunnel))
            .map(|(handle, tunnel)| {
                tunnel.inbound.close(reason);
                handle.clone()
            })
            .collect::<Vec<_>>()
    };
    let mut first_error = None;
    for handle in &handles {
        if let Err(code) = close_tunnel(handle) {
            if first_error.is_none() {
                first_error = Some(code);
            }
        }
    }
    match first_error {
        Some(code) => Err(code),
        None => Ok(handles.len()),
    }
}

fn close_tunnel(handle: &str) -> SshResult<()> {
    let tunnel = {
        let state = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state
            .tunnels
            .get(handle)
            .cloned()
            .ok_or("ssh_session_closed")?
    };
    if tunnel.control_tx.is_closed() {
        if !tunnel.inbound.is_closed() {
            return Err("ssh_tunnel_close_failed");
        }
        let mut state = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.tunnels.remove(handle);
        tunnel.inbound.close("closed");
        return Ok(());
    }
    let (reply_tx, reply_rx) = std::sync::mpsc::sync_channel(1);
    match tunnel.control_tx.try_send(SshCommand::Close(reply_tx)) {
        Ok(()) => {}
        Err(mpsc::error::TrySendError::Closed(_)) => {
            let mut state = registry()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.tunnels.remove(handle);
            tunnel.inbound.close("closed");
            return Ok(());
        }
        Err(mpsc::error::TrySendError::Full(_)) => return Err("ssh_tunnel_close_failed"),
    }
    match reply_rx.recv_timeout(CLOSE_TIMEOUT) {
        Ok(Ok(())) => {
            let mut state = registry()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.tunnels.remove(handle);
            tunnel.inbound.close("closed");
            Ok(())
        }
        _ => Err("ssh_tunnel_close_failed"),
    }
}

fn find_tunnel(handle: &str) -> SshResult<Arc<SshTunnel>> {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .tunnels
        .get(handle)
        .cloned()
        .ok_or("ssh_session_closed")
}

fn release_opening(state: &mut SshRegistry, credential: &str) {
    if let Some(count) = state.opening.get_mut(credential) {
        *count = count.saturating_sub(1);
        if *count == 0 {
            state.opening.remove(credential);
        }
    }
}

fn key_material(seed: &[u8; 32]) -> SshResult<(PrivateKey, String, String, String)> {
    let pair = Ed25519Keypair::from_seed(seed);
    let private = PrivateKey::from(pair);
    let public = private.public_key();
    let algorithm = public.algorithm().as_str().to_owned();
    let public_key = public
        .to_openssh()
        .map_err(|_| "ssh_key_generation_failed")?
        .trim()
        .to_owned();
    let fingerprint = public.fingerprint(HashAlg::Sha256).to_string();
    Ok((private, algorithm, public_key, fingerprint))
}

fn preferred_host_key_algorithms(expected: &str) -> SshResult<Vec<KeyAlgorithm>> {
    match expected {
        "ssh-ed25519" => Ok(vec![KeyAlgorithm::Ed25519]),
        "ecdsa-sha2-nistp256" => Ok(vec![KeyAlgorithm::Ecdsa {
            curve: EcdsaCurve::NistP256,
        }]),
        "ecdsa-sha2-nistp384" => Ok(vec![KeyAlgorithm::Ecdsa {
            curve: EcdsaCurve::NistP384,
        }]),
        "rsa-sha2-256" => Ok(vec![KeyAlgorithm::Rsa {
            hash: Some(HashAlg::Sha256),
        }]),
        "rsa-sha2-512" => Ok(vec![KeyAlgorithm::Rsa {
            hash: Some(HashAlg::Sha512),
        }]),
        _ => Err("ssh_host_key_algorithm_unsupported"),
    }
}

fn host_key_algorithm_matches(actual: &PublicKeyOrCertificate, expected: &str) -> bool {
    let PublicKeyOrCertificate::PublicKey { key, hash_alg } = actual else {
        return false;
    };
    if matches!(expected, "rsa-sha2-256" | "rsa-sha2-512") {
        // The negotiated signature algorithm is restricted to `expected` by
        // Config::preferred.key; a public-key blob itself only carries `ssh-rsa`.
        return matches!(key.algorithm(), KeyAlgorithm::Rsa { .. });
    }
    hash_alg.is_none() && key.algorithm().as_str() == expected
}

fn normalize_fingerprint(value: &str) -> SshResult<String> {
    let rest = value.strip_prefix("SHA256:").ok_or("ssh_policy_invalid")?;
    if rest.len() != 43
        || !rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/')
    {
        return Err("ssh_policy_invalid");
    }
    Ok(format!("SHA256:{rest}"))
}

fn valid_endpoint_host(value: &str) -> bool {
    if value.is_empty()
        || value.len() > 253
        || value.trim() != value
        || value.starts_with('[')
        || value.ends_with(']')
    {
        return false;
    }
    if let Ok(ipv4) = value.parse::<Ipv4Addr>() {
        return !denied_ipv4(ipv4);
    }
    if let Ok(ipv6) = value.parse::<Ipv6Addr>() {
        return !denied_ipv6(ipv6);
    }
    let lowered = value.to_ascii_lowercase();
    if lowered == "localhost"
        || lowered.ends_with(".localhost")
        || lowered.contains(':')
        || lowered
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.')
        || !value.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    {
        return false;
    }
    true
}

fn denied_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 0 || octets[0] == 127 || octets[0] >= 224 || (octets[0] == 169 && octets[1] == 254)
}

fn denied_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() {
        return true;
    }
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return denied_ipv4(mapped);
    }
    let segments = ip.segments();
    if segments[..6] == [0, 0, 0, 0, 0, 0] {
        let compatible = Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            segments[6] as u8,
            (segments[7] >> 8) as u8,
            segments[7] as u8,
        );
        if denied_ipv4(compatible) {
            return true;
        }
    }
    (segments[0] & 0xffc0) == 0xfe80 || (segments[0] & 0xff00) == 0xff00
}

fn valid_username(value: &str) -> bool {
    (3..=64).contains(&value.len())
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        && value.starts_with("sovrel-mobile-")
        && !matches!(
            value.to_ascii_lowercase().as_str(),
            "administrator"
                | "admin"
                | "root"
                | "system"
                | "guest"
                | "defaultaccount"
                | "wdagutilityaccount"
        )
}

fn validate_key_handle(value: &str) -> SshResult<()> {
    let suffix = value
        .strip_prefix(KEY_HANDLE_PREFIX)
        .ok_or("invalid_opaque_handle")?;
    if valid_uuid(suffix) {
        Ok(())
    } else {
        Err("invalid_opaque_handle")
    }
}

fn validate_route_handle(value: &str) -> SshResult<()> {
    let suffix = value
        .strip_prefix(ROUTE_HANDLE_PREFIX)
        .ok_or("invalid_opaque_handle")?;
    if valid_uuid(suffix) {
        Ok(())
    } else {
        Err("invalid_opaque_handle")
    }
}

fn valid_gateway_id(value: &str) -> bool {
    value.strip_prefix("gw:v1:").is_some_and(valid_uuid)
}

fn valid_device_id(value: &str) -> bool {
    value.strip_prefix("dev:v1:").is_some_and(valid_uuid)
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn validate_tunnel_handle(value: &str) -> SshResult<()> {
    let suffix = value
        .strip_prefix(TUNNEL_HANDLE_PREFIX)
        .ok_or("invalid_opaque_handle")?;
    if (8..=96).contains(&suffix.len())
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        Ok(())
    } else {
        Err("invalid_opaque_handle")
    }
}

fn valid_uuid(value: &str) -> bool {
    value.len() == 36
        && value.as_bytes()[14] == b'4'
        && matches!(value.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        })
}

fn decode_seed_bytes(value: &[u8]) -> SshResult<Zeroizing<[u8; 32]>> {
    if value.len() != 32 || value.iter().all(|byte| *byte == 0) {
        return Err("ssh_credential_rejected");
    }
    value
        .try_into()
        .map(Zeroizing::new)
        .map_err(|_| "ssh_credential_rejected")
}

fn decode_bytes(value: &str) -> SshResult<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| "invalid_parameter")
}

fn random_uuid() -> SshResult<String> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| "random_source_unavailable")?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

fn object_field<'a>(
    object: &'a Map<String, Value>,
    key: &str,
) -> SshResult<&'a Map<String, Value>> {
    field(object, key)?.as_object().ok_or("invalid_parameter")
}

fn field<'a>(object: &'a Map<String, Value>, key: &str) -> SshResult<&'a Value> {
    object.get(key).ok_or("invalid_parameter")
}

fn text<'a>(object: &'a Map<String, Value>, key: &str) -> SshResult<&'a str> {
    field(object, key)?.as_str().ok_or("invalid_parameter")
}

fn u64_field(object: &Map<String, Value>, key: &str) -> SshResult<u64> {
    field(object, key)?
        .as_u64()
        .filter(|value| *value > 0)
        .ok_or("invalid_parameter")
}

fn u64_field_allow_zero(object: &Map<String, Value>, key: &str) -> SshResult<u64> {
    field(object, key)?.as_u64().ok_or("invalid_parameter")
}

fn u16_field(object: &Map<String, Value>, key: &str) -> SshResult<u16> {
    let value = u64_field(object, key)?;
    u16::try_from(value).map_err(|_| "ssh_policy_invalid")
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::client::Handler as _;
    use std::sync::{Mutex, MutexGuard};

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn test_guard() -> MutexGuard<'static, ()> {
        TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn current_epoch() -> u64 {
        registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .revocation_epoch
    }

    fn seed() -> Zeroizing<[u8; 32]> {
        Zeroizing::new([7_u8; 32])
    }

    fn route_handles() -> (String, String) {
        (
            format!(
                "{ROUTE_HANDLE_PREFIX}{}",
                random_uuid().expect("route uuid")
            ),
            format!("{KEY_HANDLE_PREFIX}{}", random_uuid().expect("key uuid")),
        )
    }

    fn approved_route(
        route_handle: &str,
        credential_handle: &str,
        purpose: &str,
        grant_revision: u64,
    ) -> Value {
        json!({
            "routeHandle": route_handle,
            "gatewayId": "gw:v1:22222222-2222-4222-8222-222222222222",
            "deviceId": "dev:v1:11111111-1111-4111-8111-111111111111",
            "credentialHandle": credential_handle,
            "routeId": "a".repeat(64),
            "routeDigest": "b".repeat(64),
            "purpose": purpose,
            "revocationEpoch": current_epoch(),
            "grantRevision": grant_revision,
            "route": {
                "host": "gateway.example.test",
                "port": 22222,
                "username": "sovrel-mobile-test",
                "hostKeyAlgorithm": "ssh-ed25519",
                "hostKeyFingerprint": format!("SHA256:{}", "A".repeat(43)),
                "mobileProtocolPort": 19443
            }
        })
    }

    fn open_request(
        route_handle: &str,
        credential_handle: &str,
        purpose: &str,
        grant_revision: u64,
    ) -> Map<String, Value> {
        json!({
            "policyVersion": POLICY_VERSION,
            "routeHandle": route_handle,
            "handleId": credential_handle,
            "routeId": "a".repeat(64),
            "routeDigest": "b".repeat(64),
            "purpose": purpose,
            "revocationEpoch": current_epoch(),
            "grantRevision": grant_revision,
            "connectTimeoutMs": 15000
        })
        .as_object()
        .unwrap()
        .clone()
    }

    #[test]
    fn inspect_seed_is_public_only_and_deterministic() {
        let first = inspect_seed(&[7_u8; 32]).expect("inspect");
        let second = inspect_seed(&[7_u8; 32]).expect("inspect again");
        assert_eq!(first["algorithm"], "ssh-ed25519");
        assert_eq!(first, second);
        assert!(first["publicKey"]
            .as_str()
            .is_some_and(|key| key.starts_with("ssh-ed25519 ")));
        assert!(first["fingerprint"]
            .as_str()
            .is_some_and(|value| value.starts_with("SHA256:")));
        assert!(first.get("privateSeed").is_none());
        assert_eq!(inspect_seed(&[0_u8; 32]), Err("ssh_credential_rejected"));
    }

    #[test]
    fn host_key_algorithm_allowlist_matches_the_route_contract() {
        for algorithm in [
            "ssh-ed25519",
            "ecdsa-sha2-nistp256",
            "ecdsa-sha2-nistp384",
            "rsa-sha2-512",
            "rsa-sha2-256",
        ] {
            assert!(
                preferred_host_key_algorithms(algorithm).is_ok(),
                "{algorithm}"
            );
        }
        assert_eq!(
            preferred_host_key_algorithms("rsa-sha1"),
            Err("ssh_host_key_algorithm_unsupported")
        );
    }

    #[test]
    fn host_key_pin_requires_exact_algorithm_and_full_fingerprint() {
        let (_private, _algorithm, _public, fingerprint) =
            key_material(&seed()).expect("key material");
        let private = PrivateKey::from(Ed25519Keypair::from_seed(&*seed()));
        let matching = PublicKeyOrCertificate::from(private.public_key().clone());
        let wrong = PublicKeyOrCertificate::from(
            PrivateKey::from(Ed25519Keypair::from_seed(&[8_u8; 32]))
                .public_key()
                .clone(),
        );
        let mut handler = PinnedHostKeyHandler {
            expected_algorithm: "ssh-ed25519".to_owned(),
            expected_fingerprint: fingerprint.clone(),
            mismatch: Arc::new(AtomicBool::new(false)),
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        assert_eq!(
            runtime
                .block_on(handler.check_server_key(&matching))
                .expect("check"),
            true
        );
        assert_eq!(
            runtime
                .block_on(handler.check_server_key(&wrong))
                .expect("check"),
            false
        );
        assert!(handler.mismatch.load(Ordering::SeqCst));
        let mut wrong_algorithm = PinnedHostKeyHandler {
            expected_algorithm: "ecdsa-sha2-nistp256".to_owned(),
            expected_fingerprint: fingerprint,
            mismatch: Arc::new(AtomicBool::new(false)),
        };
        assert_eq!(
            runtime
                .block_on(wrong_algorithm.check_server_key(&matching))
                .expect("check"),
            false
        );
    }

    #[test]
    fn route_install_rejects_invalid_target_and_immutable_mismatch() {
        let _guard = test_guard();
        let (route_handle, credential_handle) = route_handles();
        let valid = approved_route(&route_handle, &credential_handle, "approved", 1);
        assert_eq!(
            install_route(valid.as_object().unwrap()).expect("install")["installed"],
            true
        );
        let mut changed = valid.clone();
        changed["route"]["mobileProtocolPort"] = json!(20000);
        assert_eq!(
            install_route(changed.as_object().unwrap()),
            Err("ssh_policy_invalid")
        );
        for field in [
            "host",
            "port",
            "username",
            "hostKeyAlgorithm",
            "hostKeyFingerprint",
        ] {
            let mut changed = valid.clone();
            changed["route"][field] = json!("invalid");
            assert!(
                install_route(changed.as_object().unwrap()).is_err(),
                "{field}"
            );
        }
        let mut bad_port = valid.clone();
        bad_port["route"]["mobileProtocolPort"] = json!(8060);
        assert_eq!(
            install_route(bad_port.as_object().unwrap()),
            Err("ssh_policy_invalid")
        );
    }

    #[test]
    fn open_binds_exact_route_credential_revision_and_purpose_before_network() {
        let _guard = test_guard();
        let (route_handle, credential_handle) = route_handles();
        let install = approved_route(&route_handle, &credential_handle, "approved", 7);
        install_route(install.as_object().unwrap()).expect("install");
        let seed = [7_u8; 32];

        let uninstalled = format!("{ROUTE_HANDLE_PREFIX}{}", random_uuid().unwrap());
        assert_eq!(
            open_with_seed(
                &open_request(&uninstalled, &credential_handle, "approved", 7),
                &seed
            ),
            Err("ssh_route_not_approved")
        );
        assert_eq!(
            open_with_seed(
                &open_request(&route_handle, &credential_handle, "pairing", 7),
                &seed
            ),
            Err("ssh_policy_invalid")
        );
        assert_eq!(
            open_with_seed(
                &open_request(&route_handle, &credential_handle, "approved", 8),
                &seed
            ),
            Err("ssh_policy_invalid")
        );
        let other_credential = format!("{KEY_HANDLE_PREFIX}{}", random_uuid().unwrap());
        assert_eq!(
            open_with_seed(
                &open_request(&route_handle, &other_credential, "approved", 7),
                &seed
            ),
            Err("ssh_policy_invalid")
        );
        let mut wrong_timeout = open_request(&route_handle, &credential_handle, "approved", 7);
        wrong_timeout.insert("connectTimeoutMs".to_owned(), json!(30000));
        assert_eq!(
            open_with_seed(&wrong_timeout, &seed),
            Err("ssh_policy_invalid")
        );
        let mut wrong_digest = open_request(&route_handle, &credential_handle, "approved", 7);
        wrong_digest.insert("routeDigest".to_owned(), json!("c".repeat(64)));
        assert_eq!(
            open_with_seed(&wrong_digest, &seed),
            Err("ssh_policy_invalid")
        );
        assert_eq!(
            open_with_seed(
                &open_request(&route_handle, &credential_handle, "approved", 7),
                &[0_u8; 32]
            ),
            Err("ssh_credential_rejected")
        );
    }

    #[test]
    fn revoke_route_permanently_blocks_reinstall_and_open() {
        let _guard = test_guard();
        let (route_handle, credential_handle) = route_handles();
        let install = approved_route(&route_handle, &credential_handle, "approved", 3);
        install_route(install.as_object().unwrap()).expect("install");
        let revoke = Map::from_iter([
            ("routeHandle".to_owned(), json!(route_handle)),
            ("keyHandle".to_owned(), json!(credential_handle)),
        ]);
        assert_eq!(revoke_route(&revoke).expect("revoke")["closed"], 0);
        assert_eq!(
            install_route(install.as_object().unwrap()),
            Err("ssh_credential_unavailable")
        );
        assert_eq!(
            open_with_seed(
                &open_request(&route_handle, &credential_handle, "approved", 3),
                &[7_u8; 32]
            ),
            Err("ssh_credential_unavailable")
        );
    }

    #[test]
    fn device_revocation_revokes_inflight_openings() {
        let _guard = test_guard();
        let (route_handle, credential_handle) = route_handles();
        let install = approved_route(&route_handle, &credential_handle, "approved", 1);
        install_route(install.as_object().unwrap()).expect("install");
        registry()
            .lock()
            .unwrap()
            .opening
            .insert(credential_handle.clone(), 1);
        drop_all_sessions();
        let state = registry().lock().unwrap();
        assert!(state.revoked_handles.contains(&credential_handle));
        assert!(state.revoked_routes.contains(&route_handle));
        assert!(!state.opening.contains_key(&credential_handle));
    }

    #[test]
    fn revocation_epoch_fences_seed_read_to_registry_insert_race() {
        let _guard = test_guard();
        let (route_handle, credential_handle) = route_handles();
        let install = approved_route(&route_handle, &credential_handle, "approved", 1);
        install_route(install.as_object().unwrap()).expect("install");
        let request = open_request(&route_handle, &credential_handle, "approved", 1);
        let seed = [7_u8; 32];

        {
            let mut state = registry().lock().unwrap();
            state.revocation_epoch = state.revocation_epoch.saturating_add(1);
        }
        assert_eq!(
            open_with_seed(&request, &seed),
            Err("ssh_session_revoked")
        );
        assert_eq!(
            install_route(install.as_object().unwrap()),
            Err("ssh_session_revoked")
        );
    }

    #[test]
    fn revocation_epoch_rejects_stale_open_after_new_install() {
        let _guard = test_guard();
        drop_all_sessions();

        let (fresh_route, fresh_key) = route_handles();
        let fresh = approved_route(&fresh_route, &fresh_key, "approved", 1);
        install_route(fresh.as_object().unwrap()).expect("fresh install");
        let mut stale_request =
            open_request(&fresh_route, &fresh_key, "approved", 1);
        stale_request.insert("revocationEpoch".to_owned(), json!(0_u64));
        assert_eq!(
            open_with_seed(&stale_request, &[7_u8; 32]),
            Err("ssh_session_revoked")
        );
    }

    #[test]
    fn endpoint_and_username_policy_matches_the_mobile_boundary() {
        for host in [
            "localhost",
            "gateway.localhost",
            "127.0.0.1",
            "169.254.169.254",
            "::1",
            "::ffff:127.0.0.1",
            "0:0:0:0:0:ffff:7f00:1",
            "fe80::1",
            "ff02::1",
            "[2001:4860:4860::8888]",
        ] {
            assert!(!valid_endpoint_host(host), "{host}");
        }
        for host in [
            "gateway.example.test",
            "2001:4860:4860::8888",
            "::ffff:8.8.8.8",
            "8.8.8.8",
        ] {
            assert!(valid_endpoint_host(host), "{host}");
        }
        for username in [
            "a",
            "1bad",
            ".bad",
            "admin",
            "root",
            "sovrel-mobile",
            "sovrel-mobile-test",
            "SOVREL-mobile-test",
            "Sovrel-mobile-test",
            "sovrel-Mobile-test",
        ] {
            assert_eq!(valid_username(username), username == "sovrel-mobile-test");
        }
    }

    #[test]
    fn inbound_queue_is_bounded_and_splits_frames() {
        let queue = InboundQueue::new();
        let data = vec![1_u8; MAX_FRAME_BYTES + 3];
        assert!(queue.push(&data));
        let first = queue.poll(1).expect("first");
        assert_eq!(first["kind"], "data");
        let second = queue.poll(1).expect("second");
        assert_eq!(second["kind"], "data");
        assert_eq!(
            queue.poll(1).expect("timeout"),
            json!({ "kind": "timeout" })
        );
        assert!(!queue.push(&vec![2_u8; MAX_QUEUED_BYTES + 1]));
        queue.close("closed");
        let closed = queue.poll(1).expect("closed");
        assert_eq!(closed["kind"], "closed");
        assert_eq!(closed["code"], "closed");
    }
}
