use super::*;
use std::process::{Command, Stdio};

fn fixture() -> Core {
    let root = tempfile::tempdir().unwrap();
    Core::new(root.path().to_owned(), json!({})).unwrap()
}

#[test]
fn fastest_attached_client_paces_the_pty_in_utf16_units() {
    let tabs = Terminals::default();
    let id = tabs.0.lock().allocate("c", None);
    let sent = |size| tabs.0.lock().tabs[&id].sent(&"x".repeat(size));
    let paused = || tabs.0.lock().tabs[&id].paused;
    sent(PAUSE * 4);
    assert!(!paused());
    tabs.attach("a");
    tabs.attach("b");
    sent(PAUSE - 2);
    tabs.0.lock().tabs[&id].sent("\u{10400}");
    assert!(!paused());
    sent(1);
    assert!(paused());
    tabs.processed("b", &id, PAUSE - RESUME);
    assert!(paused());
    tabs.processed("b", &id, 1);
    assert!(!paused());
    sent(PAUSE);
    tabs.detach("b");
    assert!(paused());
    assert!(tabs.behind("a", &id, PAUSE * 2));
    assert!(!tabs.behind("b", &id, 0));
    tabs.processed("missing", &id, PAUSE);
    tabs.processed("a", &id, PAUSE * 10);
    assert!(!paused());
    sent(PAUSE + 1);
    assert!(paused());
    tabs.attach("a");
    assert!(!paused());
    sent(PAUSE + 1);
    assert!(paused());
    tabs.detach("a");
    assert!(!paused());
}

#[test]
fn interrupted_terminals_keep_ownership_and_only_live_attempts_accept_input() {
    let core = fixture();
    let tabs = core.terminals();
    let id = tabs.0.lock().allocate("c", None);
    let mut events = core.subscribe();
    let mut state = tabs.0.lock();
    let tab = &mut state.tabs[&id];
    let _first = tab.start(&core);
    let attempt = tab.input("first", None).unwrap();
    assert_eq!(tab.snapshot()["attempt"], attempt);
    tab.stop();
    assert_eq!(tab.snapshot()["status"], "closed");
    assert!(tab.snapshot().get("attempt").is_none());
    assert!(tab.input("late", None).is_err());
    tab.stop();
    assert_eq!(tab.snapshot()["reconnect"], true);
    let _second = tab.start(&core);
    assert_eq!(
        events.try_recv().unwrap(),
        json!({"type":"data","id":id,"data":FRESH})
    );
    assert_eq!(
        tab.input("stale", attempt.as_str())
            .unwrap_err()
            .to_string(),
        CLOSED
    );
    assert_ne!(tab.input("next", tab.attempt.as_deref()).unwrap(), attempt);
    tab.fail(&core, "Session not found");
    tab.stop();
    assert_eq!(tab.snapshot()["reconnect"], false);
    assert_eq!(tab.snapshot()["failure"], "Session not found");
    let error = events.try_recv().unwrap();
    let message = error["data"].as_str().unwrap();
    assert!(message.ends_with("\x1b[31mSession not found\x1b[0m\r\n"));
    assert!(
        !message.contains("\x1b[2J") && !message.contains("\x1b[3J") && !message.contains("\x1bc")
    );
    drop(state);
    assert!(tabs.has("c"));
    tabs.remove("c");
    assert!(!tabs.has("c"));
}

#[test]
fn queued_failure_goes_to_one_terminal_and_keeps_it_eligible_for_reconnect() {
    let core = fixture();
    let tabs = core.terminals();
    let mut events = core.subscribe();
    let first = tabs.0.lock().allocate("c", None);
    tabs.0.lock().allocate("c", None);
    tabs.disconnect("c");
    tabs.failure(&core, "c", "SSH failed");
    assert_eq!(
        events.try_recv().unwrap(),
        json!({"type":"data","id":first,"data":"SSH failed\r\n"})
    );
    assert!(events.try_recv().is_err());
    assert_eq!(tabs.0.lock().tabs[&first].snapshot()["reconnect"], true);
}

#[test]
fn closed_saved_tabs_reuse_the_id_and_pick_up_command_edits() {
    let core = fixture();
    let tabs = core.terminals();
    let mut state = tabs.0.lock();
    let first = json!({"command":"run"});
    let edited = json!({"name":"New", "command":"other","reconnect":"restart"});
    let id = state.allocate("c", Some(("key", &first)));
    assert_eq!(state.tabs[&id].snapshot()["saved"]["name"], "key");
    let _pty = state.tabs[&id].start(&core);
    assert_eq!(state.allocate("c", Some(("key", &edited))), id);
    assert_eq!(state.tabs[&id].command, Some(login_command("run")));
    state.tabs[&id].stop();
    assert_eq!(state.tabs[&id].snapshot()["reconnect"], false);
    assert_eq!(state.allocate("c", Some(("key", &edited))), id);
    let tab = &mut state.tabs[&id];
    assert_eq!(tab.snapshot()["saved"]["name"], "New");
    assert_eq!(tab.command, Some(login_command("other")));
    let _pty = tab.start(&core);
    tab.stop();
    assert_eq!(tab.snapshot()["reconnect"], true);
    drop(state);
    assert!(tabs.has_saved("c"));
    assert!(!tabs.has_saved("other"));
}

#[test]
fn remote_launch_uses_selected_command_and_reserves_the_key_per_connection() {
    let core = fixture();
    let mut state = core.terminals().0.lock();
    let session = serde_json::from_value(json!({"key":"k","source":"test","label":"build","group":"tmux","detail":"","attached":false,
        "commands":{"resume":"attach","takeover":"take"}})).unwrap();
    let id = state.allocate_remote("c", &session, "take").unwrap();
    assert!(state.allocate_remote("c", &session, "take").is_none());
    let tab = &mut state.tabs[&id];
    assert_eq!(tab.command, Some(login_command("take")));
    assert_eq!(
        tab.snapshot()["remoteSession"],
        json!({"key":"k","label":"build","group":"tmux"})
    );
    let _pty = tab.start(&core);
    assert!(state.allocate_remote("c", &session, "take").is_none());
    let other = state.allocate_remote("other", &session, "take").unwrap();
    state.tabs[&id].stop();
    drop(state);
    let snapshot = core.terminals().snapshot();
    assert!(!snapshot.open.contains_key("c"));
    assert_eq!(snapshot.open["other"]["k"], other);
    assert!(
        core.terminals()
            .0
            .lock()
            .allocate_remote("c", &session, "take")
            .is_some()
    );
}

#[test]
fn login_shell_preserves_literal_arguments_and_directories() {
    let value = "session'; printf injected; # $(false)";
    let run = |command: String| {
        let output = Command::new("sh")
            .args(["-c", &command])
            .env("SHELL", "/bin/sh")
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
    };
    assert_eq!(
        run(login_command(&format!("printf %s {}", quote_shell(value)))),
        value
    );
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join(value);
    std::fs::create_dir(&directory).unwrap();
    assert_eq!(
        run(commands::terminal_command(directory.to_str(), Some("printf %s \"$PWD\"")).unwrap()),
        directory.to_str().unwrap()
    );
    for (path, quoted) in [
        ("~", r#""$HOME""#),
        ("~/a b", r#""$HOME"/'a b'"#),
        ("-P", "'./-P'"),
    ] {
        assert_eq!(
            commands::terminal_command(Some(path), None),
            Some(login_command(&format!(
                "cd {quoted} || exit\nexec \"$SHELL\" -i"
            )))
        );
    }
    assert!(commands::terminal_command(None, None).is_none());
}

#[test]
fn diagnostics_keep_the_last_three_nonempty_lines_and_strip_vt_sequences() {
    assert_eq!(
        session_error("old\n banner \n\nmore banner\n\x1b[31mfailed\x1b[0m\r\n"),
        "banner\nmore banner\nfailed"
    );
    assert_eq!(session_error(&"x".repeat(5000)).len(), 1024);
    assert_eq!(
        session_error(&format!("\u{10400}{}", "x".repeat(1023))),
        "x".repeat(1023)
    );
    assert_eq!(
        error_text("\x1b]0;title\x07bad\x00\x0b\nmessage"),
        format!("{FRESH}\x1b[31mbad\r\nmessage\x1b[0m\r\n")
    );
}

#[tokio::test]
async fn requests_validate_input_sizes_and_acknowledgements() {
    let core = fixture();
    let tabs = core.terminals();
    tabs.attach("client");
    let id = tabs.0.lock().allocate("c", None);
    for (method, args, error) in [
        (
            "input",
            vec![json!(id), json!("text"), json!(null)],
            "Invalid terminal input",
        ),
        (
            "resize",
            vec![json!(id), json!(0), json!(1)],
            "Invalid terminal size",
        ),
        (
            "resize",
            vec![json!(id), json!(1), json!(65536)],
            "Invalid terminal size",
        ),
        (
            "acknowledge",
            vec![json!(id), json!(-1)],
            "Invalid acknowledgement",
        ),
        (
            "acknowledge",
            vec![json!(id), json!(1_u64 << 53)],
            "Invalid acknowledgement",
        ),
    ] {
        assert_eq!(
            tabs.request(&core, "client", method, &args)
                .await
                .unwrap_err()
                .to_string(),
            error
        );
    }
    tabs.request(
        &core,
        "client",
        "resize",
        &[json!(id), json!(65535), json!(1)],
    )
    .await
    .unwrap();
    assert_eq!(
        tabs.0.lock().tabs[&id].size,
        Size {
            cols: 65535,
            rows: 1
        }
    );
    tabs.0.lock().tabs[&id].sent("text");
    assert!(tabs.behind("client", &id, 3));
    tabs.request(&core, "client", "acknowledge", &[json!(id), json!(4)])
        .await
        .unwrap();
    assert!(!tabs.behind("client", &id, 0));
}
