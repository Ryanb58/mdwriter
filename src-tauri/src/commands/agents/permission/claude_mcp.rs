//! Claude Code permission broker.
//!
//! Owns one HTTP loopback server per AI session bound to 127.0.0.1 on a
//! random port. Authenticates each incoming request with a bearer token
//! generated at session start and passed to the embedded MCP server via
//! env vars. Each POST /permission represents one in-flight tool call:
//! the handler thread emits an `ai-permission` event to the frontend,
//! parks on a oneshot until `respond_permission` fires, then writes the
//! decision back as the HTTP response.
//!
//! Session allowlist: when the user picks "Allow for session" the
//! frontend extends an in-memory `(tool, path-prefix)` allowlist on the
//! broker. Subsequent requests that match are short-circuited inside
//! the handler — no event, no UI, just an immediate allow. This pairs
//! with `--allowed-tools` set at session start (Read / Grep / Glob / LS)
//! so the broker only sees the *interesting* tool calls in the first
//! place.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use tauri::{AppHandle, Emitter};
use tiny_http::{Header, Method, Response, Server};

/// Hard cap on request body size. Tool inputs are tiny (file paths,
/// commands, edit strings) — a request larger than this is either a
/// bug on the MCP-server side or someone probing the loopback. Reject
/// with 413 instead of growing the broker's memory.
const MAX_BODY_BYTES: u64 = 256 * 1024;

use super::{Decision, PermissionBroker};
use crate::commands::agents::AgentCommand;

/// Wire-format request that the MCP server POSTs to /permission.
#[derive(Debug, Clone, Deserialize)]
pub struct WireRequest {
    pub tool: String,
    #[serde(default)]
    pub input: serde_json::Value,
    #[serde(default)]
    pub tool_use_id: Option<String>,
}

/// Event emitted to the frontend on `ai-permission`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionEvent {
    pub id: String,
    pub tool: String,
    pub input: serde_json::Value,
    pub tool_use_id: Option<String>,
}

/// Session-scoped allow rule. "Tool X on any path under prefix" — or any
/// path if `path_prefix` is None.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AllowRule {
    pub tool: String,
    #[serde(default)]
    pub path_prefix: Option<String>,
}

type PendingMap = Arc<Mutex<HashMap<String, Sender<Decision>>>>;
type Allowlist = Arc<Mutex<Vec<AllowRule>>>;

pub struct ClaudeCodeMcpBroker {
    port: u16,
    token: String,
    /// Window label that owns this session. Approval events are addressed here
    /// with `emit_to` rather than broadcast: an approval card is a request to
    /// authorize a write inside *this* window's vault, so it must not appear in
    /// (or be answerable from) any other window.
    owner_label: String,
    /// Directory holding the generated mcp-config.json. Removed on drop.
    tmp_dir: PathBuf,
    mcp_config_path: PathBuf,
    /// Held so the trait object owns the shared state; the acceptor
    /// thread holds clones of these.
    pending: PendingMap,
    allowlist: Allowlist,
    shutdown_flag: Arc<AtomicBool>,
    /// The acceptor thread owns the only strong reference, so the listening
    /// socket closes as soon as that thread exits. Held weakly here just to
    /// `unblock()` the acceptor's `recv()` on shutdown.
    server: Weak<Server>,
}

impl ClaudeCodeMcpBroker {
    /// Bind a fresh loopback port, generate a token, write the
    /// `--mcp-config` file, and spawn the acceptor thread. The returned
    /// broker is ready to be wired into an [`AgentCommand`].
    pub fn spawn<R: tauri::Runtime>(
        app: AppHandle<R>,
        exe_path: PathBuf,
        owner_label: String,
    ) -> std::io::Result<Self> {
        // tiny_http binds for us — pass port 0 to ask the OS for one and
        // ask the listener for its address back.
        let server = Server::http("127.0.0.1:0").map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::Other, format!("http bind: {e}"))
        })?;
        let addr = server.server_addr();
        let port = addr.to_ip().map(|ip| ip.port()).unwrap_or(0);
        if port == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "could not resolve bound port",
            ));
        }

        let token = generate_token();

        let tmp_dir = tempfile::Builder::new()
            .prefix("mdwriter-perm-")
            .tempdir()?
            .keep();
        let mcp_config_path = tmp_dir.join("mcp-config.json");
        let cfg = mcp_config_json(&exe_path, port, &token);
        std::fs::write(&mcp_config_path, serde_json::to_vec_pretty(&cfg)?)?;

        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let allowlist: Allowlist = Arc::new(Mutex::new(Vec::new()));
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let server = Arc::new(server);
        let server_weak = Arc::downgrade(&server);

        let app_for_thread = app.clone();
        let pending_for_thread = pending.clone();
        let allowlist_for_thread = allowlist.clone();
        let shutdown_for_thread = shutdown_flag.clone();
        let token_for_thread = token.clone();
        let owner_for_thread = owner_label.clone();
        thread::spawn(move || {
            run_acceptor(
                server,
                app_for_thread,
                pending_for_thread,
                allowlist_for_thread,
                shutdown_for_thread,
                token_for_thread,
                owner_for_thread,
            );
        });

        Ok(Self {
            port,
            token,
            owner_label,
            tmp_dir,
            mcp_config_path,
            pending,
            allowlist,
            shutdown_flag,
            server: server_weak,
        })
    }

}

impl PermissionBroker for ClaudeCodeMcpBroker {
    fn wire(&self, cmd: &mut AgentCommand) {
        // CRITICAL: `build_command` terminates the arg list with `--` (so
        // the variadic `--add-dir` doesn't swallow the prompt) and the
        // positional prompt string. Any flags pushed plain `cmd.args.push`
        // would land AFTER `--` and be parsed as part of the prompt by
        // commander.js — meaning the MCP server is silently never
        // registered. Insert the broker's flags BEFORE the `--` so they
        // reach Claude Code's flag parser.
        let extras = [
            "--permission-prompt-tool".to_string(),
            "mcp__mdwriter__approve".to_string(),
            "--mcp-config".to_string(),
            self.mcp_config_path.to_string_lossy().into_owned(),
        ];
        insert_before_terminator(&mut cmd.args, &extras);

        // The MCP server inherits its env from Claude Code (its parent),
        // and Claude Code inherits its env from us — so token + port
        // make it through transparently.
        cmd.env.push((
            super::embedded_mcp::ENV_PORT.into(),
            self.port.to_string(),
        ));
        cmd.env.push((
            super::embedded_mcp::ENV_TOKEN.into(),
            self.token.clone(),
        ));
    }

    fn respond(&self, decision: Decision) -> bool {
        let sender = self.pending.lock().unwrap().remove(&decision.id);
        match sender {
            Some(tx) => tx.send(decision).is_ok(),
            None => false,
        }
    }

    fn shutdown(&self) {
        log::debug!("permission broker for window {} shutting down", self.owner_label);
        self.shutdown_flag.store(true, Ordering::SeqCst);
        // Wake the acceptor out of its blocking `recv()`. tiny_http queues the
        // unblock, so it is not lost if the acceptor isn't parked yet.
        if let Some(server) = self.server.upgrade() {
            server.unblock();
        }
        let drained: Vec<(String, Sender<Decision>)> =
            self.pending.lock().unwrap().drain().collect();
        for (id, tx) in drained {
            let _ = tx.send(Decision::deny(id, "Session ended before approval"));
        }
    }

    fn add_allow_rule(&self, tool: &str, path_prefix: Option<&str>) -> bool {
        self.allowlist.lock().unwrap().push(AllowRule {
            tool: tool.to_string(),
            path_prefix: path_prefix.map(String::from),
        });
        true
    }
}

impl Drop for ClaudeCodeMcpBroker {
    fn drop(&mut self) {
        self.shutdown();
        let _ = std::fs::remove_dir_all(&self.tmp_dir);
    }
}

fn run_acceptor<R: tauri::Runtime>(
    server: Arc<Server>,
    app: AppHandle<R>,
    pending: PendingMap,
    allowlist: Allowlist,
    shutdown_flag: Arc<AtomicBool>,
    token: String,
    owner_label: String,
) {
    // Blocks in `recv()` until a request arrives or `shutdown` unblocks it —
    // no periodic wake-ups for the length of the session (this used to poll
    // with a 50ms `recv_timeout`).
    let rejecter = Rejecter::default();
    loop {
        if shutdown_flag.load(Ordering::SeqCst) {
            break;
        }
        let request = match server.recv() {
            Ok(r) => r,
            Err(_) => break,
        };
        if shutdown_flag.load(Ordering::SeqCst) {
            break;
        }
        // Probes with the wrong route or no valid token are rejected without
        // ever reaching the pending map, but NOT on this thread: dropping a
        // tiny_http `Request` drains its unread body (bodies > 1 KiB or
        // `Expect: 100-continue`), so a client that declares a large
        // Content-Length and then idles would park the acceptor — starving
        // real approval prompts and making `shutdown` unable to close the
        // port. Rejections go to a small capped worker pool instead.
        if let Some(rejection) = precheck(&request, &token) {
            // `respond` writes the tiny response; dropping `request` when the
            // job ends drains whatever body the client still owes.
            rejecter.run(Box::new(move || {
                let _ = request.respond(rejection);
            }));
            continue;
        }
        let app = app.clone();
        let pending = pending.clone();
        let allowlist = allowlist.clone();
        let owner_label = owner_label.clone();
        thread::spawn(move || {
            handle_request(request, app, pending, allowlist, owner_label);
        });
    }
}

/// Most rejection workers alive at once (per broker). A legitimate client
/// never gets rejected, so this only bounds what a hostile/misconfigured
/// local process can make us spawn. Beyond it, rejections queue and are
/// served by the existing workers as they free up.
const MAX_REJECT_WORKERS: usize = 4;

type RejectJob = Box<dyn FnOnce() + Send>;

/// Answers precheck failures off the acceptor thread.
///
/// Responding to / dropping a tiny_http `Request` can block for as long as
/// the client stalls (the unread body is drained first, and tiny_http 0.12
/// exposes no socket timeout), so each rejection runs on a detached worker.
/// Nothing ever joins these workers — `shutdown` and process exit never wait
/// on a stalled client; a stalled worker holds only that client's socket and
/// ends when the client closes it. Workers are spawned on demand up to
/// [`MAX_REJECT_WORKERS`]; past that, jobs wait in a queue that the live
/// workers drain before exiting. Each queued job is an already-parsed request
/// whose connection already pins one of tiny_http's own per-connection
/// threads, so the queue adds no new unbounded resource.
#[derive(Default, Clone)]
struct Rejecter {
    state: Arc<Mutex<RejecterState>>,
}

#[derive(Default)]
struct RejecterState {
    workers: usize,
    queue: std::collections::VecDeque<RejectJob>,
}

impl Rejecter {
    fn run(&self, job: RejectJob) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.workers >= MAX_REJECT_WORKERS {
            state.queue.push_back(job);
            return;
        }
        state.workers += 1;
        drop(state);
        let this = self.clone();
        let spawned = thread::Builder::new()
            .name("perm-reject".into())
            .spawn(move || this.work(job));
        if spawned.is_err() {
            // Couldn't get a thread (resource exhaustion): un-count it. The
            // job was dropped with the failed closure.
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.workers -= 1;
        }
    }

    fn work(&self, job: RejectJob) {
        let mut next = Some(job);
        while let Some(job) = next.take() {
            job();
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            next = state.queue.pop_front();
            if next.is_none() {
                state.workers -= 1;
            }
        }
    }
}

/// Route, method and bearer-token checks — everything that can reject a
/// request without reading its body. `None` means "authorized, go ahead".
fn precheck(
    request: &tiny_http::Request,
    token: &str,
) -> Option<Response<std::io::Cursor<Vec<u8>>>> {
    if request.method() != &Method::Post || request.url() != "/permission" {
        return Some(Response::from_string("not found").with_status_code(404));
    }

    // Bearer-token auth. tiny_http exposes headers as a slice.
    let authorized = request.headers().iter().any(|h| {
        h.field.equiv("Authorization")
            && h.value.as_str().trim_start_matches("Bearer ").trim() == token
    });
    if !authorized {
        return Some(Response::from_string("unauthorized").with_status_code(401));
    }
    None
}

/// Serve one request that already passed [`precheck`].
fn handle_request<R: tauri::Runtime>(
    mut request: tiny_http::Request,
    app: AppHandle<R>,
    pending: PendingMap,
    allowlist: Allowlist,
    owner_label: String,
) {
    let mut body = String::new();
    if request.as_reader().take(MAX_BODY_BYTES).read_to_string(&mut body).is_err() {
        let _ = request.respond(Response::from_string("bad body").with_status_code(400));
        return;
    }
    // `take` silently truncates if the body is larger; a truncated JSON
    // payload will fail `serde_json::from_str` below, so the 400 path
    // covers it. We don't 413 explicitly because tiny_http doesn't
    // expose Content-Length without reading first anyway.

    let wire: WireRequest = match serde_json::from_str(&body) {
        Ok(w) => w,
        Err(_) => {
            let _ = request.respond(Response::from_string("invalid json").with_status_code(400));
            return;
        }
    };

    // Session allowlist short-circuit: never bother the user for things
    // they've already blanket-allowed.
    if matches_any(&allowlist.lock().unwrap(), &wire) {
        let decision = Decision::allow(""); // id unused by MCP server side
        let _ = request.respond(json_response(&decision));
        return;
    }

    let id = generate_request_id();
    let (tx, rx) = mpsc::channel::<Decision>();
    pending.lock().unwrap().insert(id.clone(), tx);

    // `wire` is not needed past this point: move its payload into the event
    // instead of cloning it (tool inputs can carry whole file contents).
    let WireRequest {
        tool,
        input,
        tool_use_id,
    } = wire;
    let event = PermissionEvent {
        id: id.clone(),
        tool,
        input,
        tool_use_id,
    };
    emit_permission_request(&app, &owner_label, &event);

    // Wait — possibly for minutes — for the UI to respond. Shutdown
    // drains the sender, so this will unblock cleanly on session end.
    let decision = match rx.recv() {
        Ok(d) => d,
        Err(_) => Decision::deny(id.clone(), "Permission broker channel closed"),
    };
    // Belt-and-braces: shutdown drains via remove already, but harmless.
    pending.lock().unwrap().remove(&id);

    let _ = request.respond(json_response(&decision));
}

/// Address an approval request at the session's owning window.
///
/// A broadcast `emit` puts the card in every open window, and since
/// `respond_permission` resolves by opaque id against the one process-global
/// broker, whichever window answers first authorizes a tool call inside the
/// *owner's* vault. `emit_to` is half the fix; the receiving side has to
/// register against its own label too (`listenForThisWindow`).
pub(crate) fn emit_permission_request<R: tauri::Runtime>(
    app: &AppHandle<R>,
    owner_label: &str,
    event: &PermissionEvent,
) {
    let _ = app.emit_to(owner_label, "ai-permission", event);
}

fn json_response(decision: &Decision) -> Response<std::io::Cursor<Vec<u8>>> {
    let body = serde_json::to_vec(decision).unwrap_or_else(|_| b"{}".to_vec());
    Response::from_data(body)
        .with_status_code(200)
        .with_header(Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap())
}

fn matches_any(rules: &[AllowRule], req: &WireRequest) -> bool {
    rules.iter().any(|r| matches_rule(r, req))
}

fn matches_rule(rule: &AllowRule, req: &WireRequest) -> bool {
    if !tool_matches(&rule.tool, &req.tool) { return false; }
    let Some(prefix) = &rule.path_prefix else { return true; };
    // Apply prefix matching to the conventional path-shaped input fields.
    if let Some(path) = req.input.get("file_path").and_then(|v| v.as_str()) {
        return path.starts_with(prefix);
    }
    if let Some(path) = req.input.get("path").and_then(|v| v.as_str()) {
        return path.starts_with(prefix);
    }
    false
}

fn tool_matches(rule_tool: &str, req_tool: &str) -> bool {
    if rule_tool == "*" { return true; }
    rule_tool.eq_ignore_ascii_case(req_tool)
}

/// Insert `extras` immediately before the first `--` separator in `args`.
/// Falls back to appending if there's no `--` (e.g. an adapter that
/// builds args without a positional-terminator). Pulled out so we can
/// unit-test the ordering logic — broken flag placement is a silent
/// failure mode (the MCP server gets registered as part of the prompt
/// and never runs).
fn insert_before_terminator(args: &mut Vec<String>, extras: &[String]) {
    let pos = args.iter().position(|a| a == "--");
    match pos {
        Some(i) => {
            for (n, s) in extras.iter().enumerate() {
                args.insert(i + n, s.clone());
            }
        }
        None => args.extend_from_slice(extras),
    }
}

/// Build the JSON written to the `--mcp-config` file. One server, named
/// `mdwriter` (so the tool surfaces as `mcp__mdwriter__approve`).
pub fn mcp_config_json(exe_path: &Path, port: u16, token: &str) -> serde_json::Value {
    serde_json::json!({
        "mcpServers": {
            "mdwriter": {
                "command": exe_path.to_string_lossy(),
                "args": [],
                "env": {
                    super::embedded_mcp::ENV_PORT: port.to_string(),
                    super::embedded_mcp::ENV_TOKEN: token,
                }
            }
        }
    })
}

/// 128-bit bearer token, hex-encoded to 32 chars. Sourced from the OS
/// CSPRNG via `getrandom` — this token gates an HTTP endpoint that can
/// authorize arbitrary tool calls (Edit/Write/Bash) inside the user's
/// vault, so predictable token material would be a local-privilege
/// escalation surface for any other process on the same machine.
fn generate_token() -> String {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).expect("system RNG unavailable");
    let mut out = String::with_capacity(32);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Process-wide sequence for permission request ids.
static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

/// Unique per process. Ids used to be wall-clock nanoseconds, which collide
/// when Claude Code fans out parallel tool calls (clock granularity is often
/// coarser than a nanosecond) — and a collision overwrites the first call's
/// pending sender, stranding it until the session ends.
fn generate_request_id() -> String {
    let n = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    format!("req-{}-{n}", std::process::id())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(tool: &str, path: Option<&str>) -> WireRequest {
        let input = match path {
            Some(p) => serde_json::json!({ "file_path": p }),
            None => serde_json::json!({}),
        };
        WireRequest { tool: tool.into(), input, tool_use_id: None }
    }

    #[test]
    fn rule_with_no_prefix_matches_any_input() {
        let r = AllowRule { tool: "Bash".into(), path_prefix: None };
        assert!(matches_rule(&r, &req("Bash", None)));
        assert!(matches_rule(&r, &req("Bash", Some("/x/y"))));
        assert!(!matches_rule(&r, &req("Read", None)));
    }

    #[test]
    fn rule_with_prefix_matches_path_inputs() {
        let r = AllowRule {
            tool: "Read".into(),
            path_prefix: Some("/Users/me/vault/".into()),
        };
        assert!(matches_rule(&r, &req("Read", Some("/Users/me/vault/note.md"))));
        assert!(!matches_rule(&r, &req("Read", Some("/etc/passwd"))));
        // No path-shaped field at all -> no match (don't blanket-allow).
        assert!(!matches_rule(&r, &req("Read", None)));
    }

    #[test]
    fn star_tool_matches_anything() {
        let r = AllowRule { tool: "*".into(), path_prefix: None };
        assert!(matches_rule(&r, &req("Bash", None)));
        assert!(matches_rule(&r, &req("Read", Some("/x"))));
    }

    #[test]
    fn tool_match_is_case_insensitive() {
        let r = AllowRule { tool: "bash".into(), path_prefix: None };
        assert!(matches_rule(&r, &req("Bash", None)));
    }

    #[test]
    fn insert_before_terminator_splices_in_front_of_dashdash() {
        let mut args: Vec<String> = vec!["--print", "--add-dir", "/x", "--", "prompt"]
            .into_iter().map(String::from).collect();
        let extras: Vec<String> = vec!["--permission-prompt-tool", "name", "--mcp-config", "/c"]
            .into_iter().map(String::from).collect();
        insert_before_terminator(&mut args, &extras);
        assert_eq!(
            args,
            vec![
                "--print", "--add-dir", "/x",
                "--permission-prompt-tool", "name", "--mcp-config", "/c",
                "--", "prompt",
            ],
        );
    }

    #[test]
    fn insert_before_terminator_appends_when_no_dashdash() {
        let mut args: Vec<String> = vec!["--print"].into_iter().map(String::from).collect();
        let extras: Vec<String> = vec!["--flag", "value"].into_iter().map(String::from).collect();
        insert_before_terminator(&mut args, &extras);
        assert_eq!(args, vec!["--print", "--flag", "value"]);
    }

    #[test]
    fn mcp_config_points_at_exe_and_uses_envs() {
        let cfg = mcp_config_json(Path::new("/bin/mdwriter"), 12345, "tok");
        let srv = &cfg["mcpServers"]["mdwriter"];
        assert_eq!(srv["command"], "/bin/mdwriter");
        assert_eq!(srv["env"][super::super::embedded_mcp::ENV_PORT], "12345");
        assert_eq!(srv["env"][super::super::embedded_mcp::ENV_TOKEN], "tok");
    }

    #[test]
    fn generated_tokens_are_32_hex_chars() {
        // Guards against accidentally returning a short/empty/non-hex
        // token — the security boundary in `handle_request` checks for
        // an exact match, so format drift would silently break auth.
        let t = generate_token();
        assert_eq!(t.len(), 32);
        assert!(t.chars().all(|c| c.is_ascii_hexdigit()), "token contained non-hex chars: {t}");
    }

    /// The owner label has to survive `spawn` — the acceptor thread it starts is
    /// what addresses every `ai-permission` event, and a broker that lost the
    /// label would have nothing to address them to.
    #[test]
    fn a_spawned_broker_remembers_which_window_owns_it() {
        let app = tauri::test::mock_app();
        let broker = ClaudeCodeMcpBroker::spawn(
            app.handle().clone(),
            // Never executed: nothing runs the MCP server in this test.
            PathBuf::from("/nonexistent/mdwriter"),
            "w-second".to_string(),
        )
        .expect("the broker binds a loopback port");

        assert_eq!(broker.owner_label, "w-second");
        // Stop the acceptor thread before the test ends; `Drop` also removes the
        // generated mcp-config directory.
        broker.shutdown();
    }

    #[test]
    fn request_ids_are_unique_across_parallel_callers() {
        // Parallel tool calls in one turn each park a sender under their id;
        // two equal ids means one sender silently replaces the other.
        let handles: Vec<_> = (0..16)
            .map(|_| thread::spawn(|| (0..500).map(|_| generate_request_id()).collect::<Vec<_>>()))
            .collect();
        let mut seen = std::collections::HashSet::new();
        for handle in handles {
            for id in handle.join().unwrap() {
                assert!(seen.insert(id.clone()), "duplicate request id {id}");
            }
        }
        assert_eq!(seen.len(), 16 * 500);
    }

    /// Send one raw HTTP request to the broker and return the whole response.
    fn http(port: u16, request: &str) -> String {
        use std::io::Write;
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        // A broker bug must fail the test, never hang it.
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(15)))
            .unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        response
    }

    /// The app is returned so it outlives the broker's `AppHandle`.
    fn spawn_test_broker() -> (tauri::App<tauri::test::MockRuntime>, ClaudeCodeMcpBroker) {
        let app = tauri::test::mock_app();
        let broker = ClaudeCodeMcpBroker::spawn(
            app.handle().clone(),
            PathBuf::from("/nonexistent/mdwriter"),
            "w-test".to_string(),
        )
        .expect("the broker binds a loopback port");
        (app, broker)
    }

    #[test]
    fn probes_are_rejected_without_a_handler_thread() {
        let (_app, broker) = spawn_test_broker();

        let wrong_route = http(
            broker.port,
            "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
        );
        assert!(wrong_route.starts_with("HTTP/1.1 404"), "{wrong_route}");

        let no_token = http(
            broker.port,
            "POST /permission HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
        );
        assert!(no_token.starts_with("HTTP/1.1 401"), "{no_token}");

        let wrong_token = http(
            broker.port,
            "POST /permission HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer nope\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
        );
        assert!(wrong_token.starts_with("HTTP/1.1 401"), "{wrong_token}");
        assert!(broker.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn an_authorized_request_parks_until_the_ui_answers() {
        let (_app, broker) = spawn_test_broker();
        let port = broker.port;
        let request = format!(
            "POST /permission HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {}\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{{\"tool\":\"Bash\"}}",
            broker.token
        );
        let client = thread::spawn(move || http(port, &request));

        // Wait for the handler thread to register the pending request.
        let id = (0..200)
            .find_map(|_| {
                let id = broker.pending.lock().unwrap().keys().next().cloned();
                if id.is_none() {
                    thread::sleep(std::time::Duration::from_millis(10));
                }
                id
            })
            .expect("the authorized request never reached the pending map");
        assert!(broker.respond(Decision::allow(id)));

        let response = client.join().unwrap();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.contains(r#""decision":"allow""#), "{response}");
    }

    #[test]
    fn shutdown_stops_the_acceptor_and_closes_the_port() {
        // The acceptor parks in a blocking `recv()` now; shutdown has to wake it,
        // and its exit is what drops the server and frees the port.
        let (_app, broker) = spawn_test_broker();
        let port = broker.port;
        broker.shutdown();
        drop(broker);

        let closed = (0..200).any(|_| {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
                return true;
            }
            thread::sleep(std::time::Duration::from_millis(10));
            false
        });
        assert!(
            closed,
            "the broker's port was still accepting after shutdown"
        );
    }

    /// Open a connection that sends `head` (declaring a body it never
    /// finishes) and then idles. tiny_http drains unread bodies > 1 KiB when a
    /// request is dropped, so whoever answers this one blocks until the
    /// returned stream is closed.
    fn stalled_probe(port: u16, head: &str) -> std::net::TcpStream {
        use std::io::Write;
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.write_all(head.as_bytes()).unwrap();
        stream
    }

    fn wait_for_pending(broker: &ClaudeCodeMcpBroker, n: usize) -> bool {
        (0..300).any(|_| {
            if broker.pending.lock().unwrap().len() >= n {
                return true;
            }
            thread::sleep(std::time::Duration::from_millis(10));
            false
        })
    }

    fn authorized_request(token: &str) -> String {
        format!(
            "POST /permission HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{{\"tool\":\"Bash\"}}"
        )
    }

    /// Regression: rejections used to be answered on the acceptor thread, so
    /// one stalled unauthenticated probe starved every real approval prompt.
    #[test]
    fn a_stalled_unauthorized_probe_does_not_block_real_requests() {
        let (_app, broker) = spawn_test_broker();
        let port = broker.port;
        let stalled = stalled_probe(
            port,
            "POST /permission HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\n0123456789",
        );
        thread::sleep(std::time::Duration::from_millis(200));
        let request = authorized_request(&broker.token);
        let _client = thread::spawn(move || http(port, &request));
        let reached = wait_for_pending(&broker, 1);
        drop(stalled);
        assert!(
            reached,
            "authorized request starved behind a stalled 401 probe"
        );
        broker.shutdown();
    }

    #[test]
    fn a_stalled_wrong_route_probe_does_not_block_real_requests() {
        let (_app, broker) = spawn_test_broker();
        let port = broker.port;
        let stalled = stalled_probe(
            port,
            "PUT /x HTTP/1.1\r\nHost: x\r\nContent-Length: 5000\r\n\r\nabc",
        );
        thread::sleep(std::time::Duration::from_millis(200));
        let request = authorized_request(&broker.token);
        let _client = thread::spawn(move || http(port, &request));
        let reached = wait_for_pending(&broker, 1);
        drop(stalled);
        assert!(
            reached,
            "authorized request starved behind a stalled 404 probe"
        );
        broker.shutdown();
    }

    #[test]
    fn shutdown_with_a_stalled_probe_still_frees_the_port() {
        let (_app, broker) = spawn_test_broker();
        let port = broker.port;
        let stalled = stalled_probe(
            port,
            "GET /x HTTP/1.1\r\nHost: x\r\nContent-Length: 5000\r\n\r\nabc",
        );
        thread::sleep(std::time::Duration::from_millis(200));
        broker.shutdown();
        drop(broker);
        let closed = (0..200).any(|_| {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
                return true;
            }
            thread::sleep(std::time::Duration::from_millis(10));
            false
        });
        drop(stalled);
        assert!(
            closed,
            "port still open after shutdown while a probe stalls"
        );
    }

    /// A flood of stalled probes never blocks real requests, and every queued
    /// rejection is still answered once the stalled clients go away.
    #[test]
    fn a_flood_of_stalled_probes_does_not_block_real_requests() {
        let (_app, broker) = spawn_test_broker();
        let port = broker.port;
        let mut stalled = Vec::new();
        for _ in 0..MAX_REJECT_WORKERS + 4 {
            stalled.push(stalled_probe(
                port,
                "PUT /x HTTP/1.1\r\nHost: x\r\nContent-Length: 5000\r\n\r\nabc",
            ));
            // Spaced out: tiny_http 0.12's connection pool can park a
            // connection that arrives in the same instant as another behind
            // a busy (here: stalled) pool thread — its race, not the broker's.
            thread::sleep(std::time::Duration::from_millis(30));
        }
        thread::sleep(std::time::Duration::from_millis(200));
        let request = authorized_request(&broker.token);
        let client = thread::spawn(move || http(port, &request));
        let reached = wait_for_pending(&broker, 1);
        // Released on every path (incl. a failed assert) so nothing outlives
        // the test.
        drop(stalled);
        assert!(reached, "authorized request starved by a probe flood");

        // Queued rejections are served once the stalled clients are gone.
        let wrong_route = http(
            port,
            "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
        );
        assert!(wrong_route.starts_with("HTTP/1.1 404"), "{wrong_route}");

        let id = broker
            .pending
            .lock()
            .unwrap()
            .keys()
            .next()
            .cloned()
            .unwrap();
        assert!(broker.respond(Decision::allow(id)));
        assert!(client.join().unwrap().starts_with("HTTP/1.1 200"));
        broker.shutdown();
    }

    #[test]
    fn the_rejecter_caps_its_workers_and_drains_its_queue() {
        // Socket-free and deterministic: jobs that block until released.
        use std::sync::mpsc::channel;
        let rejecter = Rejecter::default();
        let total = MAX_REJECT_WORKERS + 3;
        let (release_tx, release_rx) = channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let (done_tx, done_rx) = channel::<()>();
        for _ in 0..total {
            let release_rx = release_rx.clone();
            let done_tx = done_tx.clone();
            rejecter.run(Box::new(move || {
                let _ = release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(std::time::Duration::from_secs(10));
                let _ = done_tx.send(());
            }));
        }
        {
            let state = rejecter.state.lock().unwrap();
            assert_eq!(state.workers, MAX_REJECT_WORKERS);
            assert_eq!(state.queue.len(), total - MAX_REJECT_WORKERS);
        }
        for _ in 0..total {
            release_tx.send(()).unwrap();
        }
        for i in 0..total {
            done_rx
                .recv_timeout(std::time::Duration::from_secs(10))
                .unwrap_or_else(|_| panic!("job {i} never ran"));
        }
        let wound_down = (0..300).any(|_| {
            let state = rejecter.state.lock().unwrap();
            if state.workers == 0 && state.queue.is_empty() {
                return true;
            }
            drop(state);
            thread::sleep(std::time::Duration::from_millis(10));
            false
        });
        assert!(wound_down, "rejection workers never wound down");
    }

    /// Allowlist short-circuit: when a rule matches, the broker resolves
    /// the request immediately without parking on a oneshot. We can't
    /// test the event-emission absence without a Tauri AppHandle, but
    /// we can test that the match function is the only gate.
    #[test]
    fn allowlist_short_circuit_matches_before_event() {
        let allowlist = vec![AllowRule { tool: "Read".into(), path_prefix: Some("/vault/".into()) }];
        let inside = WireRequest { tool: "Read".into(), input: serde_json::json!({"file_path":"/vault/a.md"}), tool_use_id: None };
        let outside = WireRequest { tool: "Read".into(), input: serde_json::json!({"file_path":"/etc/passwd"}), tool_use_id: None };
        assert!(matches_any(&allowlist, &inside));
        assert!(!matches_any(&allowlist, &outside));
    }
}
