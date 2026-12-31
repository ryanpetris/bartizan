use super::*;
use messages::Reader;
use russh::{Channel, ChannelMsg, client, keys::ssh_key::private::Ed25519Keypair, server};
use std::{
    io::Write,
    process::{Command, Stdio},
    sync::{Arc, LazyLock},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
    time::{Duration, timeout},
};

fn parse(value: Value) -> Result<Message> {
    Reader::default()
        .read(&serde_json::to_vec(&value)?)?
        .context("Expected complete message")
}

fn session(key: &str, source: &str) -> Value {
    json!({"source":source,"key":key,"label":"build","group":"tmux","detail":"2 windows","attached":false,
        "commands":{"resume":"exec tmux attach-session -t '$0'"}})
}

fn snapshot(sources: Value, sessions: Value, errors: Value) -> Value {
    json!({"type":"sessions.snapshot","sources":sources,"sessions":sessions,"errors":errors})
}

#[test]
fn session_commands_are_literal_and_display_fields_are_sanitized() -> Result<()> {
    let mut record = session("a", "one");
    record["label"] = json!("work\u{1b}\u{202e}end");
    record["commands"]["resume"] = json!("printf '%s' '\u{96ea}\nquoted'");
    record["error"] = json!("not a local error");
    let value = parse(snapshot(json!(["one"]), json!([record]), json!([])))?;
    let parsed = &json!(value)["sessions"][0];
    assert_eq!(parsed["label"], "work  end");
    assert_eq!(parsed["commands"], record["commands"]);
    assert!(parsed.get("error").is_none());
    assert!(parse(snapshot(json!([]), json!([record]), json!([]))).is_err());
    assert!(parse(snapshot(json!(["one"]), json!([record, record]), json!([]))).is_err());
    for invalid in [
        json!("null\0byte"),
        Value::Null,
        json!(""),
        json!("x".repeat(32769)),
    ] {
        record["commands"]["resume"] = invalid;
        assert!(parse(snapshot(json!(["one"]), json!([record]), json!([]))).is_err());
    }
    Ok(())
}

#[test]
fn takeover_requires_an_available_command_and_falls_back_to_resume() -> Result<()> {
    let mut session: Session = serde_json::from_value(session("a", "one"))?;
    assert_eq!(session.command(false), session.commands.resume.as_deref());
    session.attached = true;
    assert!(session.command(false).is_none());
    assert_eq!(session.command(true), session.commands.resume.as_deref());
    session.commands.takeover = Some("take over".into());
    assert_eq!(session.command(true), Some("take over"));
    session.commands.takeover = None;
    session.commands.resume = None;
    assert!(session.command(true).is_none());
    Ok(())
}

#[test]
fn session_actions_follow_attachment_and_the_live_terminal_on_this_connection() -> Result<()> {
    let remote = Remote::default();
    let mut record = session("k", "one");
    record["commands"]["stop"] = json!("stop");
    let mut state = State {
        sessions: Some(Sessions::default()),
        ..Default::default()
    };
    state.receive(&parse(snapshot(
        json!(["one"]),
        json!([record]),
        json!([]),
    ))?);
    remote.0.lock().insert("c".into(), state);
    let listed = |tabs| remote.info("c", tabs, true)["remoteSessions"]["sessions"][0].clone();
    let detached = listed(None);
    assert!(detached.get("commands").is_none());
    assert_eq!(detached["action"], "resume");
    assert_eq!(detached["canResume"], true);
    assert_eq!(detached["canTakeOver"], false);
    assert_eq!(detached["canStop"], true);
    let tabs = HashMap::from([("k".into(), "terminal".into())]);
    let open = listed(Some(&tabs));
    assert_eq!(open["terminalId"], "terminal");
    assert_eq!(open["action"], "goTo");
    assert_eq!(open["canResume"], false);
    assert_eq!(open["canStop"], true);
    let mut session = remote.session("c", "k")?.unwrap();
    let empty = parse(snapshot(json!([]), json!([]), json!([])))?;
    remote.0.lock().get_mut("c").unwrap().receive(&empty);
    assert!(remote.session("c", "k")?.is_none());
    remote.terminal_ended("c", session.clone(), Some("failed".into()));
    assert_eq!(listed(None)["action"], "retry");
    assert_eq!(
        remote.session("c", "k")?.unwrap().command(false),
        session.command(false)
    );
    session.error = Some("failed".into());
    session.attached = true;
    session.commands.takeover = Some("take".into());
    let attached = session.info(None);
    assert_eq!(attached["action"], "takeOver");
    assert_eq!(attached["canTakeOver"], true);
    assert_eq!(attached["canResume"], false);
    Ok(())
}

#[test]
fn split_snapshots_allow_interleaved_events_and_reject_repeated_keys() -> Result<()> {
    let mut first = snapshot(json!(["one"]), json!([session("a", "one")]), json!([]));
    first["more"] = json!(true);
    let mut reader = Reader::default();
    let bytes = serde_json::to_vec(&first)?;
    assert!(reader.read(&bytes)?.is_none());
    let event = json!({"type":"applications.spawned","launchId":"test","pid":1});
    assert_eq!(json!(reader.read(&serde_json::to_vec(&event)?)?), event);
    assert_eq!(
        reader.read(&bytes).unwrap_err().to_string(),
        "Invalid session snapshot"
    );
    let empty = snapshot(json!([]), json!([]), json!([]));
    assert_eq!(json!(parse(empty.clone())?), empty);
    Ok(())
}

#[test]
fn python_snapshot_parts_reconcile_once_after_the_final_record() -> Result<()> {
    let sessions = (0..150)
        .map(|i| {
            let mut record = session(&i.to_string(), "one");
            record["commands"]["resume"] = json!("\u{96ea}".repeat(2000));
            record
        })
        .collect::<Vec<_>>();
    let input = json!({"sources":["one"],"sessions":sessions,"errors":[{"source":"unavailable","message":"timeout"}]});
    let mut child = Command::new("python3")
        .args(["-B","-c", "import json, sys; from helper.messages import emit_snapshot; emit_snapshot(**json.load(sys.stdin))"])
        .current_dir("../src/main/remote-helper")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&input)?)?;
    let out = child.wait_with_output()?;
    assert!(out.status.success());
    let output = String::from_utf8(out.stdout)?;
    let lines = output.lines().collect::<Vec<_>>();
    assert!(lines.len() > 1);
    let mut reader = Reader::default();
    for (i, line) in lines.iter().enumerate() {
        assert!(line.len() <= 1024 * 1024);
        let part = reader.read(line.as_bytes())?;
        if i + 1 < lines.len() {
            assert!(part.is_none())
        } else {
            assert_eq!(
                json!(part),
                snapshot(json!(["one"]), json!(sessions), input["errors"].clone())
            );
        }
    }
    let sources = (0..1025).map(|i| i.to_string()).collect::<Vec<_>>();
    let errors = sources
        .iter()
        .map(|s| json!({"source":s,"message":"timeout"}))
        .collect::<Vec<_>>();
    let inventory = snapshot(json!(sources), json!([]), json!(errors));
    assert_eq!(
        json!(reader.read(&serde_json::to_vec(&inventory)?)?),
        inventory
    );
    Ok(())
}

#[test]
fn failed_sources_remain_listed_and_attach_errors_stay_local() -> Result<()> {
    let records = (0..101)
        .map(|i| session(&i.to_string(), "failed"))
        .collect::<Vec<_>>();
    let mut state = State {
        sessions: Some(Sessions::default()),
        ..Default::default()
    };
    assert_eq!(state.info(None)["remoteSessions"]["loading"], true);
    state.receive(&parse(snapshot(
        json!(["failed"]),
        json!(records),
        json!([]),
    ))?);
    state.sessions.as_mut().unwrap().listed["0"].error = Some("attach failed".into());
    for name in ["new", "newer"] {
        let update = snapshot(
            json!(["fresh"]),
            json!([session(name, "fresh")]),
            json!([{"source":"failed","message":"timeout"}]),
        );
        state.receive(&parse(update)?);
        let listed = &state.sessions.as_ref().unwrap().listed;
        assert_eq!(listed.len(), 102);
        assert!(listed.contains_key(name));
        assert!(listed.contains_key("0"));
    }
    let incoming = parse(snapshot(
        json!(["failed"]),
        json!([session("0", "failed")]),
        json!([]),
    ))?;
    state.receive(&incoming);
    assert_eq!(
        state.info(None)["remoteSessions"]["sessions"][0]["error"],
        "attach failed"
    );
    assert!(json!(incoming)["sessions"][0].get("error").is_none());
    state.receive(&parse(snapshot(
        json!([]),
        json!([]),
        json!([{"message":"Directory unavailable"}]),
    ))?);
    assert_eq!(state.sessions.as_ref().unwrap().listed.len(), 1);
    state.receive(&parse(snapshot(json!([]), json!([]), json!([])))?);
    assert_eq!(
        state.info(None)["remoteSessions"],
        json!({"loading":false,"refreshing":false,"sessions":[],"errors":[]})
    );
    Ok(())
}

#[test]
fn application_endpoints_and_progress_are_validated() {
    let ready = |url: &str| {
        parse(
            json!({"type":"applications.ready","launchId":"launch-1","view":{"kind":"browser","url":url}}),
        )
    };
    for url in [
        "http://127.0.0.1:12345/?tkn=secret",
        "https://[::1]/",
        "http://localhost",
    ] {
        assert!(ready(url).is_ok());
    }
    for url in [
        "file:///etc/passwd",
        "http://example.invalid",
        "http://user:password@localhost/",
        "javascript:alert(1)",
        "https://localhost.example.invalid",
    ] {
        assert!(ready(url).is_err());
    }
    for invalid in [
        json!({"type":"applications.progress","launchId":"launch-1","phase":"downloading","transfer":{"receivedBytes":-1}}),
        json!({"type":"applications.consent","launchId":"launch-1","consentId":"notice","content":{"text":""}}),
        json!({"type":"applications.spawned","launchId":"bad id","pid":1}),
        json!({"type":"helper.ready","pid":0}),
        json!({"type":"helper.ready","pid":2147483648u32}),
    ] {
        assert!(parse(invalid).is_err())
    }
}

#[test]
fn applications_publish_starting_before_launch_and_stop_after_remote_cleanup() -> Result<()> {
    let mut state = State::default();
    state.start_application("launch", applications::Builtin::Vscode);
    assert_eq!(
        state.info(None)["processes"],
        json!([{"id":"launch","name":"Visual Studio Code Server","status":"starting"}])
    );
    let progress = parse(
        json!({"type":"applications.progress","launchId":"launch","phase":"downloading","transfer":{"receivedBytes":50,"totalBytes":100}}),
    )?;
    state.receive(&progress);
    assert_eq!(
        state.info(None)["processes"][0]["message"],
        "Downloading \u{b7} 50 B of 100 B"
    );
    state.receive(&parse(
        json!({"type":"applications.spawned","launchId":"launch","pid":10}),
    )?);
    let running = state.info(None);
    assert_eq!(running["processes"][0]["pid"], 10);
    assert_eq!(running["processes"][0]["status"], "running");
    state.receive(&parse(json!({"type":"applications.ready","launchId":"launch","view":{"kind":"browser","url":"http://127.0.0.1:1234/"}}))?);
    assert!(state.stop_application("launch", false));
    state.receive(&progress);
    assert_eq!(state.info(None)["processes"][0]["status"], "stopping");
    assert!(state.info(None)["processes"][0].get("message").is_none());
    assert!(state.needed());
    state.receive(&parse(
        json!({"type":"applications.ended","launchId":"launch","reason":"stopped"}),
    )?);
    assert_eq!(state.info(None)["processes"], json!([]));
    assert!(!state.needed());
    assert_eq!(running["processes"][0]["pid"], 10);
    Ok(())
}

#[test]
fn consent_is_bound_to_the_launch_and_disconnect_retires_declined_launches() -> Result<()> {
    let mut state = State::default();
    for launch in ["a", "b"] {
        state.start_application(launch, applications::Builtin::Vscode);
        state.receive(&parse(json!({"type":"applications.consent","launchId":launch,"consentId":launch,"content":{"text":"Remote notice\nTerms"}}))?);
    }
    assert_eq!(
        state.info(None)["processes"][0]["message"],
        "Awaiting Approval"
    );
    assert!(state.respond("a", "b", true).is_err());
    state.respond("a", "a", true)?;
    assert!(state.respond("a", "a", true).is_err());
    state.respond("b", "b", false)?;
    assert!(state.info(None)["processes"][0].get("message").is_none());
    state.fail_processes("Connection disconnected");
    assert_eq!(
        state.info(None)["processes"],
        json!([{"id":"a","name":"Visual Studio Code Server","status":"failed","message":"Connection disconnected"}])
    );
    assert!(!state.stop_application("a", false));
    assert!(state.processes.is_empty());
    Ok(())
}

#[test]
fn failed_launch_clears_its_pid_and_stays_until_retired() -> Result<()> {
    let mut state = State::default();
    state.start_application("launch", applications::Builtin::Vscode);
    state.receive(&parse(
        json!({"type":"applications.progress","launchId":"launch","phase":"downloading",
        "component":"Server","transfer":{"receivedBytes":1250,"totalBytes":12500000}}),
    )?);
    assert_eq!(
        state.info(None)["processes"][0]["message"],
        "Downloading Server \u{b7} 1.3 KB of 13 MB"
    );
    state.receive(&parse(
        json!({"type":"applications.spawned","launchId":"launch","pid":10}),
    )?);
    state.receive(&parse(
        json!({"type":"applications.ended","launchId":"launch","reason":"failed","exitCode":1}),
    )?);
    assert_eq!(
        state.info(None)["processes"],
        json!([{"id":"launch","name":"Visual Studio Code Server","status":"failed","message":"Exit code 1"}])
    );
    assert!(!state.needed());
    assert!(!state.stop_application("launch", false));
    assert!(!state.stop_application("unknown", false));
    assert!(state.processes.is_empty());
    Ok(())
}

struct Server(mpsc::UnboundedSender<Channel<server::Msg>>);

impl server::Handler for Server {
    type Error = russh::Error;
    async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }
    async fn channel_open_session(
        &mut self,
        channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        self.0.send(channel).unwrap();
        Ok(())
    }
}

async fn transport(
    core: &Core,
) -> Result<(Connection, mpsc::UnboundedReceiver<Channel<server::Msg>>)> {
    let spec = json!({"host":"example.invalid","user":"test","port":22,"auth":{"method":"none","key_files":[]},"trust":{"on_unknown":"ignore"}});
    let handler = crate::auth::Client::new(core, "connection", &spec)?;
    let (server, client) = tokio::io::duplex(65536);
    let (tx, rx) = mpsc::unbounded_channel();
    let mut config = server::Config::default();
    config.keys.push(Ed25519Keypair::from_seed(&[0; 32]).into());
    let (server, client) = tokio::join!(
        server::run_stream(Arc::new(config), server, Server(tx)),
        client::connect_stream(Default::default(), client, handler),
    );
    tokio::spawn(server?);
    let mut client = client?;
    assert!(client.authenticate_none("test").await?.success());
    Ok((Arc::new(client), rx))
}

type Peer = BufReader<russh::ChannelStream<server::Msg>>;

fn marker(command: &str) -> &str {
    static PATTERN: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"bartizan-[0-9a-f-]{36}").unwrap());
    PATTERN.find(command).unwrap().as_str()
}

async fn start_peer(mut peer: Channel<server::Msg>) -> Result<Peer> {
    let Some(ChannelMsg::Exec { command, .. }) = peer.wait().await else {
        bail!("Missing helper command")
    };
    let command = String::from_utf8(command)?;
    let marker = marker(&command);
    let mut archive = vec![0; crate::HELPER.len()];
    peer.make_reader().read_exact(&mut archive).await?;
    assert_eq!(archive, crate::HELPER);
    let ready = json!({"type":"helper.ready","pid":123});
    peer.data_bytes(format!("banner\n{marker}\n{ready}\n"))
        .await?;
    Ok(BufReader::new(peer.into_stream()))
}

async fn request(peer: &mut Peer) -> Result<Value> {
    let mut line = String::new();
    peer.read_line(&mut line).await?;
    Ok(serde_json::from_str(&line)?)
}

#[tokio::test]
async fn helper_retries_with_the_same_id_but_fresh_commands_and_snapshot_parts() -> Result<()> {
    timeout(Duration::from_secs(15), helper_lifecycle()).await?
}

async fn helper_lifecycle() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let core = Core::new(directory.path().into(), json!({"localFiles":true}))?;
    let mut events = core.subscribe();
    let (ssh, mut channels) = transport(&core).await?;
    let remote = core.remote();
    {
        let mut entries = remote.0.lock();
        let state = entries.entry("connection".into()).or_default();
        assert!(state.sync(&core, "connection", ssh.clone(), true));
    }
    remote.application(
        &core,
        "connection",
        Some(ssh.clone()),
        "application-start",
        &[json!("connection"), json!("test"), json!("t3")],
    )?;
    let info = || remote.info("connection", None, true);
    let starting = info();
    let launch_id = starting["processes"][1]["id"].as_str().unwrap();
    let launch = json!({"type":"applications.launch","launchId":launch_id,"application":"t3"});
    assert_eq!(starting["processes"][0]["status"], "starting");
    assert_eq!(starting["processes"][1]["name"], "T3 Code Launcher");
    let id = &starting["processes"][0]["id"];
    let mut peer = start_peer(channels.recv().await.unwrap()).await?;
    let enabled = json!({"type":"sessions.configure","enabled":true});
    assert_eq!(request(&mut peer).await?, enabled);
    assert_eq!(request(&mut peer).await?, launch);
    let running = info();
    assert_eq!(running["processes"][0]["pid"], 123);
    let partial = json!({"type":"sessions.snapshot","more":true,"sources":["interrupted"],"sessions":[],"errors":[]});
    peer.write_all(format!("{partial}\n").as_bytes()).await?;
    drop(peer);
    while info()["processes"][0]["status"] != "retrying" {
        events.recv().await.context("Missing helper failure")?;
    }
    let mut retry = info();
    assert_eq!(retry["processes"][0]["status"], "retrying");
    assert!(retry["processes"][0].get("pid").is_none());
    assert_eq!(retry["processes"][1]["status"], "failed");
    retry["processes"][0]["name"] = json!("changed outside");
    assert_eq!(info()["processes"][0]["name"], "Bartizan Helper");
    assert_eq!(running["processes"][0]["pid"], 123);
    let mut peer = start_peer(channels.recv().await.unwrap()).await?;
    assert_eq!(request(&mut peer).await?, enabled);
    assert_eq!(info()["processes"][0]["id"], *id);
    let empty = snapshot(json!([]), json!([]), json!([]));
    peer.write_all(format!("{empty}\n").as_bytes()).await?;
    while info()["remoteSessions"]["errors"] != json!([]) {
        events.recv().await.context("Missing snapshot")?;
    }
    {
        let mut entries = remote.0.lock();
        let state = entries.get_mut("connection").unwrap();
        assert!(state.sync(&core, "connection", ssh.clone(), false));
        assert!(!state.sync(&core, "connection", ssh.clone(), false));
    }
    assert_eq!(
        request(&mut peer).await?,
        json!({"type":"sessions.configure","enabled":false})
    );
    channel::written(remote.refresh("connection")?).await?;
    assert_eq!(
        request(&mut peer).await?,
        json!({"type":"sessions.refresh"})
    );
    drop(peer);
    while info()["processes"].as_array().unwrap().len() != 1 {
        events.recv().await.context("Missing helper failure")?;
    }
    assert_eq!(info()["processes"].as_array().unwrap().len(), 1);
    {
        let mut entries = remote.0.lock();
        let state = entries.get_mut("connection").unwrap();
        state.stop_application(launch_id, false);
        assert!(state.sync(&core, "connection", ssh.clone(), true));
    }
    let mut peer = start_peer(channels.recv().await.unwrap()).await?;
    assert_eq!(request(&mut peer).await?, enabled);
    assert_eq!(info()["processes"][0]["id"], *id);
    drop(peer);
    while info()["processes"][0]["status"] != "retrying" {
        events.recv().await.context("Missing helper failure")?;
    }
    assert_eq!(info()["processes"][0]["status"], "retrying");
    {
        let mut entries = remote.0.lock();
        let state = entries.get_mut("connection").unwrap();
        assert!(state.sync(&core, "connection", ssh.clone(), false));
        assert!(state.processes.is_empty());
        assert!(state.sync(&core, "connection", ssh, true));
    }
    let mut peer = start_peer(channels.recv().await.unwrap()).await?;
    assert_eq!(request(&mut peer).await?, enabled);
    assert_eq!(info()["processes"][0]["id"], *id);
    remote.disconnect(&core, "connection");
    assert_eq!(info()["processes"][0]["status"], "stopping");
    assert_eq!(peer.read(&mut [0; 1]).await?, 0);
    drop(peer);
    while info()["processes"] != json!([]) {
        events.recv().await.context("Missing stopped state")?;
    }
    Ok(())
}

#[test]
fn embedded_archive_accepts_config_and_removes_temporary_files() -> Result<()> {
    let temporary = tempfile::tempdir()?;
    let mut helper = Command::new("python3")
        .args(["-u", "-c", crate::LOADER, &crate::HELPER.len().to_string()])
        .env("TMPDIR", temporary.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = helper.stdin.take().unwrap();
    input.write_all(crate::HELPER)?;
    writeln!(input, "{}", State::default().configure())?;
    drop(input);
    let pid = helper.id();
    let output = helper.wait_with_output()?;
    assert!(output.status.success());
    let mut reader = Reader::default();
    let stdout = String::from_utf8(output.stdout)?;
    let mut lines = stdout.lines();
    assert_eq!(
        json!(reader.read(lines.next().unwrap().as_bytes())?),
        json!({"type":"helper.ready","pid":pid})
    );
    assert_eq!(
        json!(reader.read(lines.next().unwrap().as_bytes())?),
        snapshot(json!([]), json!([]), json!([]))
    );
    assert!(lines.next().is_none());
    assert!(temporary.path().read_dir()?.next().is_none());
    Ok(())
}

#[tokio::test]
async fn session_commands_skip_login_output_and_return_remote_errors() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let core = Core::new(directory.path().into(), json!({}))?;
    let (ssh, mut channels) = transport(&core).await?;
    for (code, stdout, stderr, expected) in [
        (0, "t3\r\n", "", "t3\n"),
        (1, "", "\x1b[31mfailed\x1b[0m\r\n", "failed"),
        (1, "no session\n", "diagnostic", "no session"),
    ] {
        let serve = async {
            let mut peer = channels.recv().await.unwrap();
            let Some(ChannelMsg::Exec { command, .. }) = peer.wait().await else {
                bail!("Missing session command")
            };
            let script = String::from_utf8(command)?;
            assert!(script.contains("export LC_ALL=C; tmux kill-session"));
            let marker = marker(&script);
            peer.data_bytes(format!("login banner\r\n{marker}\r\n{stdout}"))
                .await?;
            peer.extended_data_bytes(1, stderr).await?;
            peer.exit_status(code).await?;
            peer.close().await?;
            Ok::<(), anyhow::Error>(())
        };
        let (result, served) = tokio::join!(command(&ssh, "tmux kill-session"), serve);
        served?;
        if code == 0 {
            assert_eq!(result?, expected)
        } else {
            assert_eq!(result.unwrap_err().to_string(), expected)
        }
    }
    Ok(())
}

async fn application_event(events: &mut mpsc::UnboundedReceiver<Value>) -> Result<Value> {
    loop {
        let event = events.recv().await.context("Missing application event")?;
        if event["type"] == "application" {
            assert_eq!(event["connectionId"], "connection");
            return Ok(event);
        }
    }
}

#[tokio::test]
async fn retries_follow_sign_in_and_wait_for_the_previous_launch_to_stop() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let dir = tempfile::tempdir()?;
        let core = Core::new(dir.path().into(), json!({"localFiles":true}))?;
        let (ssh, mut channels) = transport(&core).await?;
        let mut events = core.subscribe();
        let remote = core.remote();
        let call = |method, arg, data| remote.application(&core, "connection", Some(ssh.clone()),
            method, &[json!("connection"), json!("workspace"), arg, data]);
        call("application-start", json!("t3"), Value::Null)?;
        let first = application_event(&mut events).await?;
        let launch = &first["state"]["event"]["launchId"];
        assert_eq!(first["state"]["event"]["phase"], "starting");
        let mut peer = start_peer(channels.recv().await.unwrap()).await?;
        assert_eq!(request(&mut peer).await?["type"], "sessions.configure");
        assert_eq!(request(&mut peer).await?["launchId"], *launch);
        let ready = |id| json!({"type":"applications.ready","launchId":id,"view":{"kind":"browser","url":"http://localhost/login"}});
        peer.write_all(format!("{}\n", ready(launch)).as_bytes()).await?;
        assert_eq!(application_event(&mut events).await?["action"], "navigate");
        for committed in ["", "http://localhost/login", "http://localhost:8080/"] {
            call("application-navigation", launch.clone(), json!({"type":"page","committed":committed,"loading":false,"loaded":true}))?;
        }
        call("application-retry", Value::Null, Value::Null)?;
        call("application-retry", Value::Null, Value::Null)?;
        assert_eq!(request(&mut peer).await?, json!({"type":"applications.stop","launchId":launch}));
        assert_eq!(remote.info("connection", None, true)["processes"][0]["status"], "stopping");
        let stopped = json!({"type":"applications.ended","launchId":launch,"reason":"stopped"});
        peer.write_all(format!("{stopped}\n").as_bytes()).await?;
        let next = request(&mut peer).await?;
        let fresh = &next["launchId"];
        assert_ne!(fresh, launch);
        assert_eq!(application_event(&mut events).await?["state"]["event"]["launchId"], *fresh);
        peer.write_all(format!("{}\n", ready(fresh)).as_bytes()).await?;
        assert_eq!(application_event(&mut events).await?["action"], "navigate");
        call("application-navigation", launch.clone(), json!({"type":"failed"}))?;
        for (committed, loading, page) in [("http://localhost/login?query#token",true,"loading"), ("http://localhost/",false,"open")] {
            call("application-navigation", fresh.clone(), json!({"type":"page","committed":committed,"loading":loading,"loaded":true}))?;
            assert_eq!(application_event(&mut events).await?["state"]["page"], page);
        }
        call("application-retry", Value::Null, Value::Null)?;
        assert_eq!(application_event(&mut events).await?["action"], "reload");
        call("application-navigation", fresh.clone(), json!({"type":"failed"}))?;
        let failure = application_event(&mut events).await?;
        assert_eq!(failure["state"]["event"]["error"]["message"], "Could not open application");
        assert_eq!(request(&mut peer).await?, json!({"type":"applications.stop","launchId":fresh}));
        call("application-stop", Value::Null, Value::Null)?;
        assert_eq!(remote.info("connection", None, true)["processes"].as_array().unwrap().len(), 1);
        remote.disconnect(&core, "connection");
        Ok(())
    }).await?
}

#[tokio::test]
async fn only_accepted_launches_restart_after_losing_the_connection_during_consent() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let core = Core::new(dir.path().into(), json!({"localFiles":true}))?;
    let (ssh, _channels) = transport(&core).await?;
    let mut events = core.subscribe();
    let remote = core.remote();
    for (workspace, accepted) in [("a", true), ("b", false)] {
        let call = |method, arg| {
            remote.application(
                &core,
                "connection",
                Some(ssh.clone()),
                method,
                &[
                    json!("connection"),
                    json!(workspace),
                    json!(arg),
                    json!(accepted),
                ],
            )
        };
        call("application-start", "vscode")?;
        let initial = events.try_recv()?;
        let launch = &initial["state"]["event"]["launchId"];
        assert_eq!(initial["state"]["event"]["phase"], "checking");
        let consent = parse(
            json!({"type":"applications.consent","launchId":launch,"consentId":"terms","content":{"text":"Confirm"}}),
        )?;
        {
            let mut entries = remote.0.lock();
            let state = entries.get_mut("connection").unwrap();
            state.receive(&consent);
            state.update_application(&core, "connection", ssh.clone(), consent);
        }
        assert_eq!(events.try_recv()?["state"]["event"]["consentId"], "terms");
        assert!(call("application-respond", "expired").is_err());
        call("application-respond", "terms")?;
        if accepted {
            assert_eq!(events.try_recv()?["state"]["event"]["phase"], "starting");
        }
    }
    remote.disconnect(&core, "connection");
    let failed = events.try_recv()?;
    assert_eq!(failed["state"]["event"]["reason"], "failed");
    assert_eq!(events.try_recv()?["state"]["event"]["reason"], "cancelled");
    assert_eq!(events.try_recv()?["type"], "state");
    remote.reconnect_applications(&core, "connection", ssh);
    let retry = events.try_recv()?;
    assert_eq!(retry["workspaceId"], "a");
    assert_ne!(
        retry["state"]["event"]["launchId"],
        failed["state"]["event"]["launchId"]
    );
    assert!(events.is_empty());
    remote.disconnect(&core, "connection");
    Ok(())
}

#[tokio::test]
async fn three_consecutive_server_exits_use_up_automatic_restarts_until_retry() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let core = Core::new(dir.path().into(), json!({"localFiles":true}))?;
    let (ssh, _channels) = transport(&core).await?;
    let mut events = core.subscribe();
    let remote = core.remote();
    let call = |method| {
        remote.application(
            &core,
            "connection",
            Some(ssh.clone()),
            method,
            &[json!("connection"), json!("workspace"), json!("t3")],
        )
    };
    let exit = |launch: &Value| -> Result<()> {
        let ended =
            parse(json!({"type":"applications.ended","launchId":launch,"reason":"exited"}))?;
        let mut entries = remote.0.lock();
        let state = entries.get_mut("connection").unwrap();
        state.receive(&ended);
        state.update_application(&core, "connection", ssh.clone(), ended);
        Ok(())
    };
    call("application-start")?;
    let mut launch = events.try_recv()?["state"]["event"]["launchId"].clone();
    for _ in 0..3 {
        exit(&launch)?;
        let next = events.try_recv()?;
        assert_eq!(next["state"]["event"]["phase"], "starting");
        assert_ne!(next["state"]["event"]["launchId"], launch);
        launch = next["state"]["event"]["launchId"].clone();
    }
    exit(&launch)?;
    assert_eq!(events.try_recv()?["state"]["event"]["reason"], "exited");
    call("application-retry")?;
    exit(&events.try_recv()?["state"]["event"]["launchId"])?;
    assert_eq!(events.try_recv()?["state"]["event"]["phase"], "starting");
    remote.disconnect(&core, "connection");
    Ok(())
}
