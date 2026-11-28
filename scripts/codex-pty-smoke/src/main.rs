use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn wait_for_output(rx: &Receiver<Vec<u8>>, markers: &[&str]) -> Result<()> {
    const LIMIT: usize = 128 * 1024;
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut output = Vec::new();
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(remaining) {
            Ok(data) => {
                output.extend(data);
                if markers.iter().all(|marker| {
                    output
                        .windows(marker.len())
                        .any(|bytes| bytes == marker.as_bytes())
                }) {
                    return Ok(());
                }
                if output.len() > LIMIT {
                    output.drain(..output.len() - LIMIT);
                }
            }
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
        }
    }
    let tail = &output[output.len().saturating_sub(1400)..];
    Err(format!(
        "Timed out waiting for {markers:?}; PTY tail: {:?}",
        String::from_utf8_lossy(tail)
    )
    .into())
}

struct Backend(Child);

impl Drop for Backend {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start_backend(bin: &PathBuf, home: &PathBuf) -> Result<(Backend, String)> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let address = listener.local_addr()?;
    let url = format!("ws://{address}");
    drop(listener);
    let mut backend = Backend(
        Command::new(bin)
            .args(["app-server", "--listen", &url])
            .env("CODEX_HOME", home)
            .env("CODEX_PTY_FIXTURE_KEY", "non-secret-local-fixture")
            .env_remove("OPENAI_API_KEY")
            .env_remove("CODEX_API_KEY")
            .env_remove("CODEX_ACCESS_TOKEN")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline && backend.0.try_wait()?.is_none() {
        if let Ok(mut socket) = TcpStream::connect_timeout(&address, Duration::from_millis(200)) {
            socket.set_read_timeout(Some(Duration::from_millis(500)))?;
            socket.write_all(
                b"GET /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            )?;
            let mut head = [0; 12];
            if socket.read_exact(&mut head).is_ok() && &head == b"HTTP/1.1 200" {
                return Ok((backend, url));
            }
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err("Isolated app-server did not become ready".into())
}

fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let bin = args
        .next()
        .ok_or("Pass an absolute path to the native Codex binary")?;
    let remote = match args.next() {
        Some(flag) if flag == "--remote" => true,
        None => false,
        _ => return Err("Expected optional --remote flag".into()),
    };
    let bin = PathBuf::from(bin).canonicalize()?;
    let fixture = tempfile::Builder::new()
        .prefix("workspace-codex-pty-")
        .tempdir()?;
    let home = fixture.path().join("codex-home");
    std::fs::create_dir(&home)?;
    let workspace = fixture.path().join("workspace");
    std::fs::create_dir(&workspace)?;
    std::fs::write(workspace.join("pty-fixture-note.txt"), "Synthetic file.")?;
    std::fs::write(
        home.join("config.toml"),
        r#"
model = "gpt-5.2"
model_provider = "pty_fixture"
check_for_update_on_startup = false

[model_providers.pty_fixture]
name = "PTY fixture"
base_url = "http://127.0.0.1:1/v1"
env_key = "CODEX_PTY_FIXTURE_KEY"
wire_api = "responses"
"#,
    )?;
    let backend = remote.then(|| start_backend(&bin, &home)).transpose()?;

    let pair = native_pty_system().openpty(PtySize {
        rows: 40,
        cols: 120,
        pixel_width: 0,
        pixel_height: 0,
    })?;
    let mut command = CommandBuilder::new(bin.as_os_str());
    command.args(["--no-alt-screen", "--sandbox", "read-only"]);
    if let Some((_, url)) = &backend {
        command.args(["--remote", url]);
    } else {
        command.arg("--no-daemon");
    }
    command.cwd(&workspace);
    command.env("CODEX_HOME", home.as_os_str());
    command.env("CODEX_PTY_FIXTURE_KEY", "non-secret-local-fixture");
    command.env_remove("OPENAI_API_KEY");
    command.env_remove("CODEX_API_KEY");
    command.env_remove("CODEX_ACCESS_TOKEN");
    command.env("TERM", "xterm-256color");

    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let mut child = pair.slave.spawn_command(command)?;
    drop(pair.slave);
    let (tx, rx) = mpsc::sync_channel(32);
    let worker = thread::spawn(move || {
        let mut buffer = [0_u8; 4096];
        while let Ok(size @ 1..) = reader.read(&mut buffer) {
            if tx.send(buffer[..size].to_vec()).is_err() {
                return;
            }
        }
    });

    let probe: Result<()> = (|| {
        if cfg!(windows) {
            wait_for_output(&rx, &["\x1b[6n"])?;
            writer.write_all(b"\x1b[1;1R")?;
            writer.flush()?;
        }
        wait_for_output(&rx, &["for shortcuts"])?;
        writer.write_all(b"/")?;
        writer.flush()?;
        wait_for_output(&rx, &["choose what model and reasoning effort to use"])?;
        writer.write_all(b"status")?;
        writer.flush()?;
        wait_for_output(&rx, &["show current session configuration"])?;
        writer.write_all(b"\r")?;
        writer.flush()?;
        wait_for_output(&rx, &["Session:", "Read Only", "0 total"])?;
        writer.write_all(b"@pty-fixture")?;
        writer.flush()?;
        wait_for_output(&rx, &["pty-fixture-note.txt"])?;
        Ok(())
    })();
    let _ = child.kill();
    let _ = child.wait();
    drop(rx);
    drop(writer);
    drop(pair.master);
    let _ = worker.join();
    probe?;
    let transport = if remote { "remote app-server" } else { "local" };
    println!("Verified native slash completion, /status and @file through the {transport} PTY.");
    Ok(())
}
