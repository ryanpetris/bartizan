use super::*;
use futures::FutureExt;

#[test]
fn destinations_compare_the_effective_host_user_and_port() {
    let loopback = destination(&json!({"host":"::1"}));
    assert_eq!(
        loopback,
        destination(
            &json!({"host":"0:0:0:0:0:0:0:1","port":22,"user":whoami::username().unwrap()})
        )
    );
    assert_ne!(loopback, destination(&json!({"host":"::1","port":2222})));
    assert_ne!(
        loopback,
        destination(&json!({"host":"::1","user":"another-account"}))
    );
    assert_eq!(
        destination(&json!({"host":"EXAMPLE.invalid"})),
        destination(&json!({"host":"example.invalid"}))
    );
    assert_ne!(
        destination(&json!({"host":"fe80::1%a"})),
        destination(&json!({"host":"fe80::1%b"}))
    );
}

#[tokio::test]
async fn pending_command_checks_the_destination_after_authentication() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let core = Core::new(dir.path().to_owned(), json!({}))?;
    let mut entry = Entry {
        info: json!({"id":"a","status":"connecting"}),
        active: json!({"host":"original.invalid"}),
        ..Entry::default()
    };
    entry.configure(json!({"host":"updated.invalid"}));
    entry.info["status"] = json!("connected");
    core.entries().insert("a".into(), entry);
    let tab = json!({"type":"terminal","command":"pwd"});
    let error = core.launch("a", "task", &tab).unwrap_err();
    assert!(error.to_string().contains("destination changed"));
    assert!(!core.terminals().has("a"));
    Ok(())
}

#[tokio::test]
async fn only_a_password_prompt_uses_a_configured_password_and_disconnect_cancels_the_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::new(dir.path().to_owned(), json!({})).unwrap();
    let active = core
        .0
        .catalog
        .lock()
        .resolve(
            None,
            &json!({
                "host":"example.invalid","user":"test","auth":{"password":{"literal":"configured"}}
            }),
        )
        .unwrap();
    let client = auth::Client::new(&core, "a", &active).unwrap();
    core.entries().insert(
        "a".into(),
        Entry {
            active,
            client: Some(client.clone()),
            info: json!({"id":"a","status":"connecting"}),
            ..Entry::default()
        },
    );
    let mut prompt = std::pin::pin!(core.ask(&client, "Password", "secret"));
    assert!(prompt.as_mut().now_or_never().is_none());
    let key = core.entries()["a"].question.as_ref().unwrap().info["id"].clone();
    core.answer(key.as_str().unwrap(), &json!("entered"))
        .await
        .unwrap();
    assert_eq!(prompt.await.unwrap(), "entered");
    assert_eq!(
        core.ask(&client, "Password", "password").await.unwrap(),
        "configured"
    );
    let mut retry = std::pin::pin!(core.ask(&client, "Password", "password"));
    assert!(retry.as_mut().now_or_never().is_none());
    core.disconnect("a").await.unwrap();
    assert!(retry.await.is_err());
    assert!(core.entries()["a"].question.is_none());
}

#[tokio::test]
async fn waiting_for_one_connections_cleanup_leaves_other_connections_free_to_start() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::new(dir.path().to_owned(), json!({})).unwrap();
    let start =
        |port| core.start_session(None, json!({"host":"127.0.0.1","port":port}), None, true);
    let first = start(1).await.unwrap();
    let cid = first.as_str().unwrap();
    core.disconnect(cid).await.unwrap();
    let gate = core.gate(cid).unwrap();
    let cleanup = gate.lock().await;
    assert!(core.reconnect(cid).now_or_never().is_none());
    assert!(core.remove(cid).now_or_never().is_none());
    assert!(start(1).now_or_never().is_none());
    assert_ne!(first, start(2).now_or_never().unwrap().unwrap());
    drop(cleanup);
    core.close().await;
}
