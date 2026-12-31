use super::*;
use russh::{keys::ssh_key::private::Ed25519Keypair, server};
use tokio::sync::mpsc;

#[test]
fn destinations() {
    let target = Destination::parse(&json!({})).unwrap();
    assert_eq!(target.host, "localhost");
    assert_eq!(target.port.get(), 5900);
    for host in [
        "localhost",
        "vnc.example.invalid",
        "192.0.2.10",
        "::1",
        "2001:db8::1",
        "fe80::1%eth0",
        "b\u{fc}cher.invalid",
    ] {
        assert_eq!(
            Destination::parse(&json!({"host":host})).unwrap().host,
            host
        );
    }
    assert_eq!(
        Destination::parse(&json!({"host":"[::1]"})).unwrap().host,
        "::1"
    );
    for host in [
        "",
        "-option",
        "host:5900",
        "host/name",
        "user@host",
        "host\nname",
        "host;command",
        "[::1",
        "[::1]:5900",
        "1.2.3.999",
    ] {
        assert!(Destination::parse(&json!({"host":host})).is_err(), "{host}");
    }
    for invalid in [
        json!({"port":0}),
        json!({"port":65536}),
        json!({"port":"5900"}),
        json!({"username":"unexpected"}),
        json!([]),
    ] {
        assert!(Destination::parse(&invalid).is_err());
    }
}

struct Server(mpsc::UnboundedSender<Channel<server::Msg>>);

impl server::Handler for Server {
    type Error = russh::Error;

    async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<server::Msg>,
        host: &str,
        port: u32,
        _: &str,
        _: u32,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!((host, port), ("localhost", 5900));
        reply.accept().await;
        self.0.send(channel).unwrap();
        Ok(())
    }
}

struct Viewer {
    core: Core,
    args: [Value; 3],
    peer: Channel<server::Msg>,
    client: Connection,
    channels: mpsc::UnboundedReceiver<Channel<server::Msg>>,
    _dir: tempfile::TempDir,
}

impl Viewer {
    async fn open(saved: Option<&Value>) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let core = Core::new(dir.path().into(), json!({"localFiles":true,"vnc":true}))?;
        let connection = id();
        let key = id();
        let mut tab = Tab::new(
            &connection,
            key.clone(),
            saved.map(|s| ("desktop", s)),
            &json!({}),
        )?;
        let (server, client) = tokio::io::duplex(CHUNK);
        let (send, mut channels) = mpsc::unbounded_channel();
        let mut config = server::Config::default();
        config.keys.push(Ed25519Keypair::from_seed(&[0; 32]).into());
        let spec = json!({
            "host":"localhost", "user":"viewer", "port":22,
            "auth":{"method":"auto","key_files":[]},
            "trust":{"on_unknown":"reject","pinned":[config.keys[0].public_key().to_openssh()?]},
        });
        let handler = crate::auth::Client::new(&core, &connection, &spec)?;
        let (server, client) = tokio::join!(
            server::run_stream(Arc::new(config), server, Server(send)),
            client::connect_stream(Default::default(), client, handler),
        );
        tokio::spawn(server?);
        let mut client = client?;
        assert!(client.authenticate_none("viewer").await?.success());
        let client = Arc::new(client);
        let mut events = core.subscribe();
        tab.start(&core, client.clone());
        let args = [json!(connection), json!(key), json!(tab.attempt)];
        core.vnc().tabs.lock().insert(key, tab);
        let event = events.recv().await.unwrap();
        assert_eq!(event["state"]["vncs"][0]["status"], "connected", "{event}");
        Ok(Self {
            core,
            args,
            peer: channels.recv().await.unwrap(),
            channels,
            client,
            _dir: dir,
        })
    }

    async fn request(&self, method: &str) -> Result<(Value, Option<Vec<u8>>)> {
        self.core.request("desktop", method, &self.args, None).await
    }
}

#[tokio::test]
async fn pull_reads_deliver_saved_credentials_once_and_drain_before_close() -> Result<()> {
    let mut viewer = Viewer::open(Some(
        &json!({"username":"account","password":{"literal":"secret"},"view_only":true,"zoom":125}),
    ))
    .await?;
    let info = &viewer.core.vnc().snapshot()[0];
    assert_eq!(info["preferences"], json!({"view_only":true,"zoom":125}));
    assert!(!info.to_string().contains("secret"));
    assert!(!info.to_string().contains("account"));
    let mut events = viewer.core.subscribe();

    let bytes = vec![255; CHUNK * 2 + 1];
    viewer.peer.data_bytes(bytes.clone()).await?;
    viewer.peer.eof().await?;
    let mut received = Vec::new();
    while received.len() < bytes.len() {
        let (result, chunk) = viewer.request("read-vnc").await?;
        let chunk = chunk.unwrap();
        assert!(chunk.len() <= CHUNK);
        if received.is_empty() {
            assert_eq!(
                result["credentials"],
                json!({"username":"account","password":"secret"})
            );
        } else {
            assert!(result.is_null());
        }
        received.extend(chunk);
    }
    assert_eq!(received, bytes);
    let mut read = std::pin::pin!(viewer.core.vnc().request(
        &viewer.core,
        "read-vnc",
        &viewer.args,
        None
    ));
    loop {
        tokio::select! {
            result = &mut read => panic!("read finished before channel close: {result:?}"),
            msg = viewer.peer.wait() => match msg {
                Some(ChannelMsg::WindowAdjusted { .. }) => continue,
                Some(ChannelMsg::Eof) => break,
                other => panic!("expected EOF, received {other:?}"),
            }
        }
    }
    assert_eq!(viewer.core.vnc().snapshot()[0]["status"], "connected");
    assert!(events.try_recv().is_err());
    viewer.peer.close().await?;
    assert_eq!(read.await?, (Value::Null, None));
    assert_eq!(viewer.core.vnc().snapshot()[0]["exitCode"], 0);
    viewer
        .core
        .vnc()
        .disconnect(&viewer.core, viewer.args[0].as_str().unwrap());
    assert!(!viewer.core.vnc().tabs.lock()[viewer.args[1].as_str().unwrap()].resume);
    Ok(())
}

#[tokio::test]
async fn stale_attempts_cannot_write_or_close_the_current_stream() -> Result<()> {
    let mut viewer = Viewer::open(None).await?;
    let mut stale = viewer.args.clone();
    stale[2] = json!(id());
    for method in ["read-vnc", "write-vnc"] {
        let error = viewer
            .core
            .request("desktop", method, &stale, None)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("no longer current"));
    }
    viewer
        .core
        .request("desktop", "stop-vnc", &stale, None)
        .await?;
    let bytes = vec![255, 0, 128];
    viewer
        .core
        .request("desktop", "write-vnc", &viewer.args, Some(bytes.clone()))
        .await?;
    let Some(ChannelMsg::Data { data }) = viewer.peer.wait().await else {
        panic!()
    };
    assert_eq!(data, bytes);
    let err = viewer
        .core
        .request(
            "desktop",
            "write-vnc",
            &viewer.args,
            Some(vec![0; CHUNK + 1]),
        )
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "VNC input limit exceeded");
    assert_eq!(viewer.core.vnc().snapshot()[0]["status"], "closed");
    assert!(matches!(viewer.peer.wait().await, Some(ChannelMsg::Close)));
    Ok(())
}

#[tokio::test]
async fn only_an_ssh_interruption_resumes_a_pending_viewer() -> Result<()> {
    for action in ["disconnect", "detach", "close-vnc"] {
        let viewer = Viewer::open(None).await?;
        let mut pending = std::pin::pin!(viewer.request("read-vnc"));
        assert!(futures::poll!(&mut pending).is_pending());
        assert!(
            viewer
                .request("read-vnc")
                .await
                .unwrap_err()
                .to_string()
                .contains("already pending")
        );
        let vnc = viewer.core.vnc();
        match action {
            "disconnect" => vnc.disconnect(&viewer.core, viewer.args[0].as_str().unwrap()),
            "detach" => vnc.detach(&viewer.core),
            _ => {
                viewer.request("close-vnc").await?;
            }
        }
        assert_eq!(pending.await?, (Value::Null, None));
        if action == "close-vnc" {
            assert!(vnc.snapshot().is_empty());
        } else {
            assert_eq!(
                vnc.tabs.lock()[viewer.args[1].as_str().unwrap()].resume,
                action == "disconnect"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn unreadable_password_closes_without_disclosing_the_path() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let viewer = Viewer::open(Some(
        &json!({"password":{"file":dir.path().join("missing")}}),
    ))
    .await?;
    viewer.peer.data_bytes(vec![1]).await?;
    assert_eq!(viewer.request("read-vnc").await?, (Value::Null, None));
    let info = &viewer.core.vnc().snapshot()[0];
    assert_eq!(info["status"], "closed");
    assert_eq!(info["error"], "Could not read VNC password");
    assert!(!info.to_string().contains("missing"));
    Ok(())
}

#[tokio::test]
async fn another_connection_cannot_use_the_tab() -> Result<()> {
    let viewer = Viewer::open(None).await?;
    let mut args = viewer.args.clone();
    args[0] = json!(id());
    for method in [
        "read-vnc",
        "write-vnc",
        "close-vnc",
        "reconnect-vnc",
        "stop-vnc",
    ] {
        let error = viewer
            .core
            .request("desktop", method, &args, None)
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "Unknown connection");
    }
    assert_eq!(viewer.core.vnc().snapshot()[0]["status"], "connected");
    Ok(())
}

#[tokio::test]
async fn channel_failure_keeps_the_last_three_lines_of_plain_text() -> Result<()> {
    let viewer = Viewer::open(None).await?;
    viewer
        .peer
        .extended_data_bytes(
            1,
            b"older\nfirst\n\x1b[31msecond\x1b[0m\nthird\x07".to_vec(),
        )
        .await?;
    viewer.peer.exit_status(2).await?;
    viewer.peer.close().await?;
    assert_eq!(viewer.request("read-vnc").await?, (Value::Null, None));
    let info = &viewer.core.vnc().snapshot()[0];
    assert_eq!(info["exitCode"], 2);
    assert_eq!(info["error"], "first second third");
    Ok(())
}

#[tokio::test]
async fn a_new_attempt_reads_the_current_password_file() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("password");
    let mut viewer = Viewer::open(Some(&json!({"password":{"file":file}}))).await?;
    for password in ["one", "two"] {
        std::fs::write(&file, password)?;
        viewer.peer.data_bytes(vec![1]).await?;
        let (result, data) = viewer.request("read-vnc").await?;
        assert_eq!(data, Some(vec![1]));
        assert_eq!(result["credentials"], json!({"password":password}));
        if password == "one" {
            let vnc = viewer.core.vnc();
            vnc.disconnect(&viewer.core, viewer.args[0].as_str().unwrap());
            let mut events = viewer.core.subscribe();
            let key = viewer.args[1].as_str().unwrap();
            vnc.tabs.lock()[key].start(&viewer.core, viewer.client.clone());
            let event = events.recv().await.unwrap();
            let info = &event["state"]["vncs"][0];
            assert_eq!(info["id"], key);
            assert_ne!(info["attempt"], viewer.args[2]);
            viewer.args[2] = info["attempt"].clone();
            viewer.peer = viewer.channels.recv().await.unwrap();
        }
    }
    Ok(())
}
