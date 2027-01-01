use super::*;
use crate::transfers::{Queue, Selection, Status as TransferStatus};
use russh_sftp::protocol::{
    Data, FileAttributes, Handle, OpenFlags, SftpHandle, SftpString, Status, StatusCode,
};
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::Path,
};

fn desktop(root: &Path) -> Core {
    Core::new(root.join("config"), json!({"localFiles":true})).unwrap()
}

fn replay(core: &Core) -> Vec<Value> {
    let mut events = core.subscribe();
    core.transfers().replay(core);
    std::iter::from_fn(|| events.try_recv().ok()).collect()
}

fn start<'a>(core: &'a Core, id: &'a str) -> CopyJob<'a> {
    let selection: Selection = serde_json::from_value(json!({
        "session":"session","tabId":"files","upload":true,"source":"/source","target":"/target",
        "entries":[{"name":"input","kind":"file"}]
    }))
    .unwrap();
    let mut item = selection.items().unwrap().pop().unwrap();
    item.id = id.into();
    item.status = TransferStatus::Uploading;
    let cancel = item.cancel.clone();
    let mut queue = Queue::default();
    queue.history.insert(id.into(), item);
    core.transfers()
        .queues
        .lock()
        .insert("connection".into(), queue);
    CopyJob::new(core, "connection", id, cancel)
}

fn permissions(path: impl AsRef<Path>) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[tokio::test]
async fn cancel_mid_copy_preserves_the_destination_and_retry_preserves_its_mode() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let mut events = core.subscribe();
    let from = root.path().join("input");
    let to = root.path().join("output");
    let data = b"newest";
    fs::write(&from, data)?;
    fs::write(&to, "original")?;
    fs::set_permissions(&to, fs::Permissions::from_mode(0o750))?;
    let mut job = start(&core, "copy");
    let (client, server) = tokio::io::duplex(4096);
    let source = TestSource::PauseAfterFirstRead(job.cancel.clone());
    tokio::spawn(russh_sftp::server::run(server, source));
    job.source = Some(Arc::new(SftpSession::new(client).await?));
    job.progress -= Duration::from_secs(1);
    let entry = json!({"size":data.len()});
    let existing = json!({"mode":0o750});
    let (result, ()) = tokio::join!(
        job.file("source", to.to_str().unwrap(), &entry, &existing),
        async {
            while let Some(event) = events.recv().await {
                if event["type"] == "transfer-progress" {
                    core.transfers()
                        .request(
                            &core,
                            "transfer-cancel",
                            &[json!("connection"), json!("copy")],
                        )
                        .await
                        .unwrap();
                    break;
                }
            }
        }
    );
    assert_eq!(result.as_ref().unwrap_err().to_string(), "Cancelled");
    assert_eq!(job.bytes, 3);
    assert_eq!(job.committed, 0);
    assert_eq!(fs::read(&to)?, b"original");
    assert_eq!(fs::read_dir(root.path())?.count(), 3);
    {
        let mut queues = core.transfers().queues.lock();
        job.finish(queues.get_mut("connection").unwrap(), result.map(|_| true));
    }
    let cancelled = events.try_recv().unwrap();
    assert_eq!(cancelled["items"][0]["status"], "Cancelled");
    assert_eq!(cancelled["refresh"]["directory"], "/target");
    let mut retry = start(&core, "copy");
    retry.choice = Some(Choice::Replace);
    retry.prepare(to.to_str().unwrap(), false, "file").await?;
    assert!(
        retry
            .copy(from.to_str().unwrap(), to.to_str().unwrap())
            .await?
    );
    assert_eq!(fs::read(&to)?, data);
    assert_eq!(permissions(to), 0o750);
    Ok(())
}

#[tokio::test]
async fn folders_skip_links_keep_owner_access_and_merge_existing_directories() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let from = root.path().join("from");
    let to = root.path().join("to");
    fs::create_dir_all(from.join("nested"))?;
    fs::write(from.join("nested/script"), "contents")?;
    fs::set_permissions(
        from.join("nested/script"),
        fs::Permissions::from_mode(0o755),
    )?;
    symlink(root.path(), from.join("outside"))?;
    fs::set_permissions(&from, fs::Permissions::from_mode(0o550))?;
    let mut job = start(&core, "copy");
    assert!(
        job.copy(from.to_str().unwrap(), to.to_str().unwrap())
            .await?
    );
    assert_eq!(job.skipped, 1);
    assert_eq!(job.committed, 8);
    assert_eq!(permissions(&to), 0o750);
    assert_eq!(permissions(to.join("nested/script")), 0o755);
    assert_eq!(fs::read_dir(&to)?.count(), 1);
    fs::set_permissions(&from, fs::Permissions::from_mode(0o700))?;
    job.choice = Some(Choice::Skip);
    assert!(
        job.copy(from.to_str().unwrap(), to.to_str().unwrap())
            .await?
    );
    assert_eq!(permissions(&to), 0o750);
    assert_eq!(job.committed, 8);
    Ok(())
}

#[tokio::test]
async fn keep_both_resolves_the_name_and_snapshot_includes_the_prompt() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let mut events = core.subscribe();
    let path = root.path().join("report.tar.gz");
    fs::write(&path, "report")?;
    let mut job = start(&core, "copy");
    let path = path.to_str().unwrap();
    let (prepared, answer) = tokio::join!(job.prepare(path, false, "file"), async {
        let event = events.recv().await.unwrap();
        assert_eq!(event["items"][0]["tabId"], "files");
        assert_eq!(
            event["items"][0]["conflict"],
            json!({"name":"report.tar.gz","replace":true})
        );
        assert_eq!(replay(&core), vec![event]);
        core.transfers()
            .request(
                &core,
                "transfer-answer",
                &[
                    json!("connection"),
                    json!("copy"),
                    json!({"choice":"keep","apply":true}),
                ],
            )
            .await
    });
    answer?;
    prepared?;
    assert!(job.choice == Some(Choice::Keep));
    fs::write(root.path().join("report.tar (2).gz"), "original")?;
    assert!(job.copy(path, path).await?);
    let resolved = root.path().join("report.tar (3).gz");
    assert_eq!(replay(&core)[0]["items"][0]["to"], json!(resolved));
    assert_eq!(fs::read(resolved)?, b"report");
    Ok(())
}

#[tokio::test]
async fn new_and_replaced_destinations_need_consent_even_with_batch_replace() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let mut events = core.subscribe();
    let from = root.path().join("source");
    let to = root.path().join("target");
    fs::write(&from, "contents")?;
    let mut job = start(&core, "copy");
    job.choice = Some(Choice::Replace);
    job.prepare(to.to_str().unwrap(), false, "file").await?;
    fs::write(&to, "first")?;
    let copy = job.copy(from.to_str().unwrap(), to.to_str().unwrap());
    tokio::pin!(copy);
    for choice in ["replace", "skip"] {
        loop {
            let event = tokio::select! {
                result = &mut copy => panic!("Copy finished without asking: {result:?}"),
                event = events.recv() => event.unwrap(),
            };
            let conflict = &event["items"][0]["conflict"];
            if !conflict.is_null() {
                assert_eq!(*conflict, json!({"name":"target","replace":true}));
                break;
            }
        }
        if choice == "replace" {
            let next = root.path().join("next");
            fs::write(&next, "other")?;
            fs::File::open(&next)?.set_modified(fs::metadata(&to)?.modified()?)?;
            fs::rename(next, &to)?;
        }
        core.transfers()
            .request(
                &core,
                "transfer-answer",
                &[
                    json!("connection"),
                    json!("copy"),
                    json!({"choice":choice,"apply":false}),
                ],
            )
            .await?;
    }
    assert!(!copy.await?);
    assert_eq!(fs::read(&to)?, b"other");
    Ok(())
}

#[tokio::test]
async fn a_vanished_conflict_does_not_skip_the_copy() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let from = root.path().join("source");
    let to = root.path().join("target");
    fs::write(&from, "contents")?;
    fs::write(&to, "previous")?;
    let mut job = start(&core, "copy");
    job.choice = Some(Choice::Skip);
    job.prepare(to.to_str().unwrap(), false, "file").await?;
    fs::remove_file(&to)?;
    assert!(
        job.copy(from.to_str().unwrap(), to.to_str().unwrap())
            .await?
    );
    assert_eq!(fs::read(to)?, b"contents");
    Ok(())
}

fn download(core: &Core, id: &str, staged: Option<&Path>) -> CancellationToken {
    let new = serde_json::from_value(json!({
        "workspaceId":"workspace","tabId":"page","source":"Browser","name":"input","total":8,"staged":staged
    }))
    .unwrap();
    core.transfers()
        .queues
        .lock()
        .entry("connection".into())
        .or_default()
        .start_download(core, "connection", id, new)
}

async fn save(core: &Core, id: &str, to: &Path, replace: bool) -> Result<()> {
    core.transfers()
        .request(
            core,
            "transfer-save",
            &[
                json!("connection"),
                json!(id),
                json!({"remote":false,"path":to,"replace":replace}),
            ],
        )
        .await?;
    Ok(())
}

async fn report(core: &Core, id: &str, bytes: u64, state: Value) -> Result<()> {
    core.transfers()
        .request(
            core,
            "transfer-report",
            &[
                json!("connection"),
                json!(id),
                json!({"bytes":bytes,"total":8,"state":state}),
            ],
        )
        .await?;
    Ok(())
}

#[tokio::test]
async fn publish_requires_consent_and_keeps_one_entry_for_an_immediate_download() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let staged = root.path().join("private-source");
    let to = root.path().join("download");
    fs::write(&staged, "contents")?;
    fs::write(&to, "original")?;
    let first = download(&core, "pdf", Some(&staged));
    assert_eq!(replay(&core)[0]["items"][0]["tabId"], "page");
    save(&core, "pdf", &to, false).await?;
    first.cancelled().await;
    assert_eq!(fs::read(&to)?, b"original");
    assert_eq!(replay(&core)[0]["items"][0]["status"], "Failed");
    assert_eq!(
        replay(&core)[0]["items"][0]["error"],
        "Destination already exists"
    );

    let mut events = core.subscribe();
    let done = download(&core, "instant", None);
    report(&core, "instant", 8, json!({"completed":staged})).await?;
    assert_eq!(replay(&core)[0]["items"][1]["status"], "Choosing");
    assert!(!done.is_cancelled());
    save(&core, "instant", &to, true).await?;
    done.cancelled().await;
    assert_eq!(fs::read(&to)?, b"contents");
    let refreshes: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .filter_map(|event| event.get("refresh").cloned())
        .collect();
    assert_eq!(
        refreshes,
        [json!({"connectionId":null,"directory":root.path()})]
    );
    let event = &replay(&core)[0];
    assert!(event.get("refresh").is_none());
    assert!(!event.to_string().contains("private-source"));
    let items = event["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[1]["status"], "Completed");
    assert_eq!(items[1]["entry"]["name"], "download");
    assert_eq!(items[1]["bytes"], 8);
    assert_eq!(items[1]["to"], json!(to));
    Ok(())
}

#[tokio::test]
async fn download_progress_cancel_and_clear_share_file_history() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let to = root.path().join("output");
    start(&core, "copy");
    let done = download(&core, "browser", None);
    save(&core, "browser", &to, false).await?;
    let mut events = core.subscribe();
    report(&core, "browser", 3, json!("progressing")).await?;
    let event = events.recv().await.unwrap();
    assert_eq!(event["type"], "transfer-progress");
    assert_eq!(event["id"], "browser");
    assert_eq!(event["bytes"], 3);
    assert_eq!(event["summary"]["bytes"], 3);
    assert!(event["summary"]["total"].is_null());
    assert_eq!(event["summary"]["down"], event["rate"]);
    let items = &replay(&core)[0]["items"];
    assert_eq!(items[0]["id"], "copy");
    assert_eq!(items[0]["status"], "Uploading");
    assert_eq!(items[1]["status"], "Downloading");
    assert_eq!(items[1]["bytes"], 3);
    let args = [json!("connection"), json!("browser")];
    core.transfers()
        .request(&core, "transfer-cancel", &args)
        .await?;
    assert!(done.is_cancelled());
    report(&core, "browser", 8, json!({"completed":to})).await?;
    let cancelled = replay(&core);
    assert_eq!(cancelled[0]["items"][1]["status"], "Cancelled");
    assert_eq!(cancelled[0]["items"][1]["canRetry"], false);
    assert!(
        core.transfers()
            .request(&core, "transfer-retry", &args)
            .await
            .is_err()
    );
    core.transfers()
        .request(&core, "transfer-clear", &args[..1])
        .await?;
    let history = replay(&core);
    let items = history[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "copy");
    Ok(())
}

enum TestSource {
    FailedClose,
    PauseAfterFirstRead(CancellationToken),
}

impl russh_sftp::server::Handler for TestSource {
    type Error = StatusCode;

    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn open(
        &mut self,
        id: u32,
        _: SftpString,
        _: OpenFlags,
        _: FileAttributes,
    ) -> Result<Handle, StatusCode> {
        Ok(Handle {
            id,
            handle: "source".into(),
        })
    }

    async fn read(
        &mut self,
        id: u32,
        _: SftpHandle,
        offset: u64,
        _: u32,
    ) -> Result<Data, StatusCode> {
        if offset == 0 {
            Ok(Data {
                id,
                data: b"new".to_vec(),
            })
        } else if offset == 3
            && let Self::PauseAfterFirstRead(cancel) = self
        {
            cancel.cancelled().await;
            Ok(Data {
                id,
                data: b"est".to_vec(),
            })
        } else {
            Err(StatusCode::Eof)
        }
    }

    async fn close(&mut self, _: u32, _: SftpHandle) -> Result<Status, StatusCode> {
        match self {
            Self::FailedClose => Err(StatusCode::ConnectionLost),
            Self::PauseAfterFirstRead(_) => Err(StatusCode::Ok),
        }
    }
}

#[tokio::test]
async fn remote_reader_must_close_before_publication() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let to = root.path().join("download");
    fs::write(&to, "original")?;
    let (client, server) = tokio::io::duplex(4096);
    tokio::spawn(russh_sftp::server::run(server, TestSource::FailedClose));
    let mut job = start(&core, "copy");
    job.source = Some(Arc::new(SftpSession::new(client).await?));
    let result = job
        .file(
            "source",
            to.to_str().unwrap(),
            &json!({"size":3}),
            &json!({"mode":0o644}),
        )
        .await;
    assert!(result.is_err());
    assert_eq!(job.bytes, 3);
    assert_eq!(job.committed, 0);
    assert_eq!(fs::read(&to)?, b"original");
    assert_eq!(fs::read_dir(root.path())?.count(), 2);
    Ok(())
}

#[tokio::test]
async fn disconnect_cancels_the_picker_and_drains_browser_publication() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let staged = root.path().join("staged");
    let to = root.path().join("download");
    fs::write(&staged, "contents")?;
    let picker = download(&core, "picker", None);
    let writing = download(&core, "download", None);
    save(&core, "download", &to, false).await?;
    report(&core, "download", 8, json!({"completed":staged})).await?;
    assert_eq!(replay(&core)[0]["items"][1]["status"], "Saving");
    core.transfers().disconnect(&core, "connection").await;
    assert!(picker.is_cancelled() && writing.is_cancelled());
    for item in replay(&core)[0]["items"].as_array().unwrap() {
        assert_eq!(item["status"], "Cancelled");
        assert_eq!(item["expired"], true);
    }
    assert!(!to.exists());
    Ok(())
}

#[tokio::test]
async fn queued_cancel_retry_disconnect_and_clear_keep_one_history_entry() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let transfers = core.transfers();
    let args = [json!("connection"), json!("copy")];
    start(&core, "copy");
    {
        let mut queues = transfers.queues.lock();
        let queue = queues.get_mut("connection").unwrap();
        queue.history["copy"].status = TransferStatus::Queued;
        queue.enqueue(&core, "connection", ["copy".to_owned()].into());
    }
    let mut events = core.subscribe();
    core.request("desktop", "attach", &[], None).await?;
    transfers.request(&core, "transfer-cancel", &args).await?;
    let updates: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .filter(|event| event["type"] == "transfer-update")
        .map(|event| event["items"][0]["status"].clone())
        .collect();
    assert_eq!(updates, [json!("Queued"), json!("Cancelled")]);
    assert!(
        core.snapshot()
            .iter()
            .all(|event| event["type"] != "transfer-update")
    );
    assert_eq!(replay(&core)[0]["items"][0]["canRetry"], true);
    transfers.request(&core, "transfer-retry", &args).await?;
    let snapshot = replay(&core);
    let items = snapshot[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["status"], "Queued");
    assert_eq!(items[0]["canRetry"], false);
    assert!(items[0].get("finished").is_none());
    assert!(items[0].get("tabId").is_none());
    transfers.disconnect(&core, "connection").await;
    assert_eq!(replay(&core)[0]["items"][0]["canRetry"], false);
    assert!(
        transfers
            .request(&core, "transfer-retry", &args)
            .await
            .is_err()
    );
    transfers
        .request(&core, "transfer-clear", &args[..1])
        .await?;
    assert!(replay(&core).is_empty());
    Ok(())
}

#[tokio::test]
async fn summary_tracks_both_phases_of_a_remote_save_alongside_files() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    start(&core, "copy");
    download(&core, "browser", None);
    let mut queues = core.transfers().queues.lock();
    let queue = queues.get_mut("connection").unwrap();
    queue.completed_bytes = 10;
    let copy = &mut queue.history["copy"];
    copy.entry["size"] = json!(6);
    copy.bytes = 2;
    copy.started = 1000;
    queue.save(
        &core,
        "connection",
        "browser",
        Destination {
            remote: true,
            path: "/target/input".into(),
            replace: false,
        },
    );
    let browser = &mut queue.history["browser"];
    assert_eq!(browser.snapshot(2000)["status"], "Downloading");
    browser.bytes = 6;
    browser.started = 0;
    assert_eq!(
        queue.summary(2000),
        json!({"bytes":18,"total":32,"up":2.0,"down":3.0})
    );

    queue.report(
        &core,
        "connection",
        "browser",
        serde_json::from_value(json!({
            "bytes":8,"total":8,"state":{"completed":root.path().join("staged")}
        }))?,
    );
    let browser = &mut queue.history["browser"];
    assert_eq!(browser.snapshot(2000)["status"], "Uploading");
    browser.bytes = 4;
    browser.started = 1000;
    assert_eq!(
        queue.summary(2000),
        json!({"bytes":24,"total":32,"up":6.0,"down":0.0})
    );

    queue.history["copy"].finish(TransferStatus::Completed);
    assert_eq!(
        queue.summary(2000),
        json!({"bytes":12,"total":16,"up":4.0,"down":0.0})
    );
    let browser = &mut queue.history["browser"];
    browser.upload = false;
    browser.status = TransferStatus::Saving;
    assert_eq!(
        queue.summary(2000),
        json!({"bytes":4,"total":8,"up":0.0,"down":0.0})
    );
    Ok(())
}
