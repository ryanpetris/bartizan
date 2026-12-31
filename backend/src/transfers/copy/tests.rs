use super::*;
use crate::transfers::{Active, Queue, Selection, Status as TransferStatus};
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
        "session":"session","upload":true,"source":"/source","target":"/target",
        "entries":[{"name":"input","kind":"file"}]
    }))
    .unwrap();
    let mut item = selection.items().unwrap().pop().unwrap();
    item.id = id.into();
    item.status = TransferStatus::Transferring;
    let cancel = CancellationToken::new();
    let mut queue = Queue::default();
    queue.history.insert(id.into(), item);
    queue.active = Some(Active {
        id: id.into(),
        cancel: cancel.clone(),
        answer: None,
    });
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
    let data = vec![255; 150000];
    fs::write(&from, &data)?;
    fs::write(&to, "original")?;
    fs::set_permissions(&to, fs::Permissions::from_mode(0o750))?;
    let mut job = start(&core, "copy");
    job.choice = Some(Choice::Replace);
    job.progress -= Duration::from_secs(1);
    let (result, ()) = tokio::join!(
        job.copy(from.to_str().unwrap(), to.to_str().unwrap()),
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
    assert_eq!(result.unwrap_err().to_string(), "Cancelled");
    assert!(job.bytes > 0 && job.bytes < data.len() as u64);
    assert_eq!(job.committed, 0);
    assert_eq!(fs::read(&to)?, b"original");
    assert_eq!(fs::read_dir(root.path())?.count(), 3);
    let mut retry = start(&core, "copy");
    retry.choice = Some(Choice::Replace);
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
    fs::write(root.path().join("report.tar (2).gz"), "original")?;
    let mut job = start(&core, "copy");
    let path = path.to_str().unwrap();
    let (result, answer) = tokio::join!(job.copy(path, path), async {
        let event = events.recv().await.unwrap();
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
    assert!(result?);
    assert!(job.choice == Some(Choice::Keep));
    let resolved = root.path().join("report.tar (3).gz");
    assert_eq!(replay(&core)[0]["items"][0]["to"], json!(resolved));
    assert_eq!(fs::read(resolved)?, b"report");
    Ok(())
}

#[tokio::test]
async fn publish_requires_consent_for_replacement_and_reports_final_bytes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let mut events = core.subscribe();
    let staged = root.path().join("staged");
    let to = root.path().join("download");
    fs::write(&staged, "contents")?;
    fs::write(&to, "original")?;
    let mut args = [
        json!("connection"),
        json!("download"),
        json!(staged),
        json!({"remote":false,"path":to}),
    ];
    assert_eq!(
        core.transfers()
            .request(&core, "transfer-publish", &args)
            .await
            .unwrap_err()
            .to_string(),
        "Destination already exists"
    );
    assert_eq!(fs::read(&to)?, b"original");
    args[3]["replace"] = json!(true);
    core.transfers()
        .request(&core, "transfer-publish", &args)
        .await?;
    assert_eq!(fs::read(&to)?, b"contents");
    assert_eq!(
        events.recv().await.unwrap(),
        json!({"type":"publish-progress","id":"download","bytes":8})
    );
    assert!(replay(&core).is_empty());
    Ok(())
}

struct FailedClose;
impl russh_sftp::server::Handler for FailedClose {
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
        } else {
            Err(StatusCode::Eof)
        }
    }

    async fn close(&mut self, _: u32, _: SftpHandle) -> Result<Status, StatusCode> {
        Err(StatusCode::ConnectionLost)
    }
}

#[tokio::test]
async fn remote_reader_must_close_before_publication() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let to = root.path().join("download");
    fs::write(&to, "original")?;
    let (client, server) = tokio::io::duplex(4096);
    tokio::spawn(russh_sftp::server::run(server, FailedClose));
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
async fn disconnect_drains_browser_publication_after_the_request_is_dropped() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = desktop(root.path());
    let staged = root.path().join("staged");
    let to = root.path().join("download");
    fs::write(&staged, "contents")?;
    let args = [
        json!("connection"),
        json!("download"),
        json!(staged),
        json!({"remote":false,"path":to}),
    ];
    {
        let mut request =
            std::pin::pin!(core.transfers().request(&core, "transfer-publish", &args));
        assert!(futures::poll!(&mut request).is_pending());
    }
    core.transfers().disconnect("connection").await;
    assert!(
        core.transfers().queues.lock()["connection"]
            .publications
            .is_empty()
    );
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
        queue.active = None;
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
    transfers.request(&core, "transfer-retry", &args).await?;
    let snapshot = replay(&core);
    let items = snapshot[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["status"], "Queued");
    assert!(items[0].get("finished").is_none());
    transfers.disconnect("connection").await;
    assert_eq!(replay(&core)[0]["items"][0]["expired"], true);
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
