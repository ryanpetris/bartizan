use super::*;
use crate::terminals::{PAUSE, login_command};
use russh::{
    keys::{PublicKeyOrCertificate, ssh_key::private::Ed25519Keypair},
    server,
};
use serde_json::json;
use std::sync::Arc;

#[test]
fn utf8_decoding_preserves_split_characters_and_replaces_invalid_input() {
    let mut stream = Decoder::default();
    assert_eq!(stream.decode(b"a\xf0\x90"), "a");
    assert_eq!(stream.decode(b"\x90\x80\xff\xe2"), "\u{10400}\u{fffd}");
    assert_eq!(stream.decode(b"\x82\xac\xc3"), "\u{20ac}");
    assert_eq!(stream.finish(), "\u{fffd}");
}

#[tokio::test]
async fn repaint_changes_one_row_then_coalesces_to_the_latest_size() {
    for (rows, temporary) in [(24, 23), (1, 2), (65535, 65534)] {
        let (send, mut input) = mpsc::unbounded_channel();
        let mut repaint = None;
        let size = Size { cols: 65535, rows };
        send.send(Input::Resize(size, true)).unwrap();
        let Some(Input::Resize(first, _)) = next_input(&mut input, &mut repaint).await else {
            panic!()
        };
        assert_eq!(
            first,
            Size {
                rows: temporary,
                ..size
            }
        );
        let latest = if rows == 24 {
            send.send(Input::Resize(
                Size {
                    cols: 100,
                    rows: 30,
                },
                false,
            ))
            .unwrap();
            let latest = Size {
                cols: 110,
                rows: 35,
            };
            send.send(Input::Resize(latest, true)).unwrap();
            latest
        } else {
            size
        };
        send.send(Input::Text("typed".to_owned())).unwrap();
        assert!(matches!(
            next_input(&mut input, &mut repaint).await,
            Some(Input::Text(_))
        ));
        let Some(Input::Resize(last, _)) = next_input(&mut input, &mut repaint).await else {
            panic!()
        };
        assert_eq!(last, latest);
        assert!(repaint.is_none());
        send.send(Input::Resize(size, true)).unwrap();
        next_input(&mut input, &mut repaint).await.unwrap();
        drop(send);
        assert!(next_input(&mut input, &mut repaint).await.is_none());
    }
}

struct Server {
    pty: bool,
    forwarding: bool,
}

impl server::Handler for Server {
    type Error = russh::Error;

    async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }
    async fn channel_open_session(
        &mut self,
        _: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }
    async fn pty_request(
        &mut self,
        channel: ChannelId,
        term: &str,
        cols: u32,
        rows: u32,
        width: u32,
        height: u32,
        modes: &[(russh::Pty, u32)],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(
            (term, cols, rows, width, height),
            ("xterm-256color", 100, 30, 0, 0)
        );
        assert!(modes.is_empty());
        self.pty = true;
        session.channel_success(channel)
    }
    async fn agent_request(
        &mut self,
        _: ChannelId,
        _: &mut server::Session,
    ) -> Result<bool, Self::Error> {
        self.forwarding = true;
        Ok(true)
    }
    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert!(self.pty && self.forwarding);
        assert_eq!(data, login_command("run").as_bytes());
        session.channel_success(channel)
    }
    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(data, b"typed");
        session.data(channel, vec![b'x'; 30 * 4096])?;
        session.extended_data(channel, 1, "diagnostic")?;
        session.exit_status_request(channel, 0)?;
        session.close(channel)
    }
}

struct Client(Core, bool);

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, _: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        Ok(true)
    }
    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if self.1 {
            self.0.terminals().disconnect("c");
        } else {
            self.0.terminals().channel_closed("c", channel);
        }
        Ok(())
    }
}

#[tokio::test]
async fn paused_pty_drains_stdout_and_stderr_on_exit_and_interruption() {
    for interrupted in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let core = Core::new(root.path().to_owned(), json!({})).unwrap();
        let mut events = core.subscribe();
        let (peer, socket) = tokio::io::duplex(65536);
        let server = tokio::spawn(async move {
            let mut config = server::Config::default();
            config.keys.push(Ed25519Keypair::from_seed(&[1; 32]).into());
            let _ = server::run_stream(
                Arc::new(config),
                peer,
                Server {
                    pty: false,
                    forwarding: false,
                },
            )
            .await
            .unwrap()
            .await;
        });
        let mut ssh = client::connect_stream(
            Default::default(),
            socket,
            Client(core.clone(), interrupted),
        )
        .await
        .unwrap();
        assert!(ssh.authenticate_none("test").await.unwrap().success());
        let channel = ssh.channel_open_session().await.unwrap();
        core.terminals().attach("client");
        let mut pty = {
            let mut state = core.terminals().0.lock();
            let id = state.allocate(
                "c",
                Some(("key", &json!({"command":"run","reconnect":"restart"}))),
            );
            let tab = &mut state.tabs[&id];
            let pty = tab.start(&core);
            tab.sent(&"x".repeat(PAUSE + 1));
            assert!(tab.paused);
            tab.input("typed", None).unwrap();
            pty
        };
        let result = pty.session(&core, channel, true).await;
        pty.finish(&core, result, interrupted);
        let mut output = String::new();
        while let Ok(event) = events.try_recv() {
            if event["type"] == "data" {
                output.push_str(event["data"].as_str().unwrap());
            }
        }
        assert_eq!(output.len(), 30 * 4096 + "diagnostic".len());
        assert_eq!(output, format!("{}diagnostic", "x".repeat(30 * 4096)));
        let state = core.terminals().0.lock();
        let tab = &state.tabs[0];
        assert_eq!(tab.status, "closed");
        assert_eq!(tab.exit, (!interrupted).then_some(0));
        assert_eq!(tab.reconnect, interrupted);
        server.abort();
    }
}

#[test]
fn failed_requests_and_remote_exits_publish_distinct_diagnostics() {
    let root = tempfile::tempdir().unwrap();
    let core = Core::new(root.path().to_owned(), json!({})).unwrap();
    let mut events = core.subscribe();
    let mut state = core.terminals().0.lock();
    let id = state.allocate("c", None);
    let mut pty = state.tabs[&id].start(&core);
    pty.opened = true;
    drop(state);
    pty.finish(&core, Err(anyhow!("Remote channel request failed")), false);
    let info = &core.terminals().snapshot().tabs[0];
    assert_eq!(info["failure"], "Could not open terminal");
    assert_eq!(info["exitCode"], 1);
    assert!(
        events.try_recv().unwrap()["data"]
            .as_str()
            .unwrap()
            .contains("Terminal exited with code 1: Remote channel request failed")
    );
    let mut state = core.terminals().0.lock();
    let session = serde_json::from_value(json!({"key":"k","source":"test","label":"build","group":"tmux","detail":"","attached":false,"commands":{"resume":"attach"}})).unwrap();
    let id = state.allocate_remote("c", &session, "attach").unwrap();
    let mut pty = state.tabs[&id].start(&core);
    pty.opened = true;
    pty.output = Some("session missing".into());
    drop(state);
    pty.finish(&core, Ok(7), false);
    let info = &core.terminals().snapshot().tabs[1];
    assert_eq!(info["failure"], "Could not attach to session");
    assert_eq!(info["exitCode"], 7);
    assert!(!core.terminals().0.lock().tabs[&id].reconnect);
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
        event["data"]
            .as_str()
            .is_some_and(|data| data.contains("Terminal exited with code 7: session missing"))
    }));
    let event = events.try_recv().unwrap();
    assert_eq!(event["type"], "state");
    assert_eq!(event["state"]["terminals"][1]["id"], id);
    assert_eq!(event["state"]["terminals"][1]["status"], "closed");
}
