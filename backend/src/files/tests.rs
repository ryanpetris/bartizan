use super::*;
use russh_sftp::{
    protocol::{FileAttributes, OpenFlags, SftpHandle, Status, StatusCode},
    server,
};
use std::{
    fs, io,
    os::unix::fs::{MetadataExt, symlink},
    pin::pin,
};
use tempfile::tempdir;
use tokio::sync::Notify;

async fn local(files: &Files, request: Value) -> Result<Value> {
    Ok(files
        .execute("client", None, &request, None, async { Ok(None) })
        .await?
        .0)
}

#[tokio::test]
async fn web_requests_cannot_access_the_server_filesystem() -> Result<()> {
    let root = tempdir()?;
    let core = Core::new(root.path().into(), json!({"localFiles":false}))?;
    let files = Files::default();
    let target = root.path().join("target");
    let open = json!({"action":"open","path":target,"write":true});
    let error = files
        .request(&core, "web", &[Value::Null, open.clone()], None)
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "Local files require the desktop app");
    for session in [json!(false), json!(""), json!(crate::id())] {
        assert!(
            files
                .request(&core, "web", &[session, open.clone()], None)
                .await
                .is_err()
        );
    }
    assert!(files.handles.lock().is_empty());
    Ok(())
}

#[tokio::test]
async fn only_the_opening_client_can_publish_and_detach_discards_writes() -> Result<()> {
    let root = tempdir()?;
    let path = root.path().join("target");
    fs::write(&path, b"original")?;
    let files = Files::default();
    let handle = local(
        &files,
        json!({"action":"open","path":path,"write":true,"replace":true}),
    )
    .await?;
    let close = json!({"action":"close","handle":handle,"commit":true});
    for (owner, session) in [("other", None), ("client", Some("other"))] {
        let error = files
            .execute(owner, session, &close, None, async { Ok(None) })
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "File is closed");
    }
    files
        .execute(
            "client",
            None,
            &json!({"action":"write","handle":handle}),
            Some(b"new".to_vec()),
            async { Ok(None) },
        )
        .await?;
    files.release("client").await;
    assert_eq!(fs::read(&path)?, b"original");
    assert_eq!(fs::read_dir(root.path())?.count(), 1);
    assert_eq!(
        local(&files, close).await.unwrap_err().to_string(),
        "File is closed"
    );
    Ok(())
}

#[tokio::test]
async fn publication_does_not_clobber_a_file_created_during_upload() -> Result<()> {
    let root = tempdir()?;
    let path = root.path().join("target");
    let files = Files::default();
    let handle = local(&files, json!({"action":"open","path":path,"write":true})).await?;
    fs::write(&path, b"original")?;
    let error = local(
        &files,
        json!({"action":"close","handle":handle,"commit":true}),
    )
    .await
    .unwrap_err();
    assert_eq!(
        error.downcast_ref::<io::Error>().unwrap().kind(),
        io::ErrorKind::AlreadyExists
    );
    assert_eq!(fs::read(&path)?, b"original");
    assert_eq!(fs::read_dir(root.path())?.count(), 1);
    Ok(())
}

#[tokio::test]
async fn exclusive_copy_keeps_permissions_and_refuses_existing_files() -> Result<()> {
    let root = tempdir()?;
    let from = root.path().join("from");
    let to = root.path().join("to");
    fs::write(&from, b"original")?;
    let from = from.to_str().unwrap();
    let to = to.to_str().unwrap();
    chmod(None, from, 0o750, false).await?;
    operations::copy_exclusive(from, to).await?;
    assert_eq!(fs::metadata(to)?.mode() & 0o777, 0o750);
    fs::write(from, b"changed")?;
    assert_eq!(
        operations::copy_exclusive(from, to)
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::AlreadyExists
    );
    assert_eq!(fs::read(to)?, b"original");
    Ok(())
}

#[tokio::test]
async fn detach_during_open_removes_the_temporary_sibling() -> Result<()> {
    let root = tempdir()?;
    let files = Files::default();
    let request = json!({"action":"open","path":root.path().join("target"),"write":true});
    let open = files.execute("client", None, &request, None, async {
        tokio::task::yield_now().await;
        Ok(None)
    });
    let (result, ()) = tokio::join!(biased;open,files.release("client"));
    assert_eq!(result.unwrap_err().to_string(), "File is closed");
    assert_eq!(fs::read_dir(root.path())?.count(), 0);
    assert!(files.handles.lock().is_empty());
    Ok(())
}

#[tokio::test]
async fn shutdown_drains_open_and_commit_after_transport_exit() -> Result<()> {
    let root = tempdir()?;
    let files = Files::default();
    let path = root.path().join("target");
    let request = json!({"action":"open","path":path,"write":true});
    let mut open = Box::pin(files.execute("client", None, &request, None, async { Ok(None) }));
    assert!(futures::poll!(&mut open).is_pending());
    drop(open);
    files.release("client").await;
    assert_eq!(fs::read_dir(root.path())?.count(), 0);

    let handle = local(&files, request).await?;
    let close = json!({"action":"close","handle":handle,"commit":true});
    let mut commit = Box::pin(local(&files, close));
    assert!(futures::poll!(&mut commit).is_pending());
    drop(commit);
    files.release("client").await;
    assert_eq!(fs::metadata(path)?.mode() & 0o777, 0o600);
    assert_eq!(fs::read_dir(root.path())?.count(), 1);
    Ok(())
}

#[tokio::test]
async fn binary_reads_include_an_empty_eof_frame() -> Result<()> {
    let root = tempdir()?;
    let path = root.path().join("target");
    let files = Files::default();
    let data: Vec<_> = (0..=255_u8).cycle().take(150000).collect();
    let writer = local(&files, json!({"action":"open","path":path,"write":true})).await?;
    let write = json!({"action":"write","handle":writer});
    assert!(local(&files, write.clone()).await.is_err());
    files
        .execute("client", None, &write, Some(data.clone()), async {
            Ok(None)
        })
        .await?;
    assert!(!path.exists());
    local(
        &files,
        json!({"action":"close","handle":writer,"commit":true,"mode":0o750}),
    )
    .await?;
    assert_eq!(fs::metadata(&path)?.mode() & 0o777, 0o750);
    let reader = local(&files, json!({"action":"open","path":path,"write":false})).await?;
    let read = json!({"action":"read","handle":reader});
    let mut received = Vec::new();
    loop {
        let (result, binary) = files
            .execute("client", None, &read, None, async { Ok(None) })
            .await?;
        assert_eq!(result, Value::Null);
        let bytes = binary.unwrap();
        if bytes.is_empty() {
            break;
        }
        received.extend(bytes);
    }
    assert_eq!(received, data);
    local(&files, json!({"action":"close","handle":reader})).await?;
    Ok(())
}

#[tokio::test]
async fn browser_actions_preserve_links_and_unlink_only_the_link() -> Result<()> {
    let root = tempdir()?;
    let path = root.path().join("folder");
    let link = root.path().join("alias");
    let files = Files::default();
    local(&files, json!({"action":"mkdir","path":path,"mode":0o700})).await?;
    symlink(&path, &link)?;
    symlink("missing", root.path().join("broken"))?;
    let listing = local(&files, json!({"action":"list","path":root.path()})).await?;
    assert_eq!(listing["entries"][0]["linkTarget"], "directory");
    assert!(listing["entries"][1].get("linkTarget").is_none());
    assert_eq!(listing["entries"][2]["mode"], 0o700);
    assert_eq!(
        local(&files, json!({"action":"list","path":link})).await?["path"],
        json!(path.canonicalize()?)
    );
    local(
        &files,
        json!({"action":"delete","path":root.path(),"names":["alias"]}),
    )
    .await?;
    assert!(
        local(&files, json!({"action":"stat","path":link}))
            .await?
            .is_null()
    );
    let to = root.path().join("renamed");
    local(
        &files,
        json!({"action":"rename","path":path,"to":to,"replace":false}),
    )
    .await?;
    local(&files, json!({"action":"chmod","path":to,"mode":0o1750})).await?;
    assert_eq!(
        local(&files, json!({"action":"stat","path":to})).await?["mode"],
        0o1750
    );
    fs::create_dir(to.join("nested"))?;
    fs::write(to.join("nested/file"), "data")?;
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        fs::write(to.join(std::ffi::OsStr::from_bytes(b"raw-\xff")), "data")?;
    }
    symlink(root.path(), to.join("nested/parent"))?;
    local(
        &files,
        json!({"action":"delete","path":root.path(),"names":["missing","renamed","broken"]}),
    )
    .await?;
    assert!(root.path().read_dir()?.next().is_none());
    Ok(())
}

#[tokio::test]
async fn invalid_selections_leave_earlier_files_in_place() -> Result<()> {
    let files = Files::default();
    let root = tempdir()?;
    let path = root.path();
    let to = path.join("target");
    fs::create_dir(&to)?;
    fs::write(path.join("first"), "original")?;
    for request in [
        json!({"action":"delete","path":path,"names":["first",".."]}),
        json!({"action":"move","path":path,"names":["first","a/b"],"to":to}),
    ] {
        let error = local(&files, request).await.unwrap_err();
        assert_eq!(error.to_string(), "Invalid file name");
        assert_eq!(fs::read_to_string(path.join("first"))?, "original");
    }
    Ok(())
}

#[tokio::test]
async fn moves_stop_at_the_first_conflict_without_replacing_files() -> Result<()> {
    let files = Files::default();
    let root = tempdir()?;
    let path = root.path();
    let to = path.join("target");
    fs::create_dir(&to)?;
    fs::write(to.join("existing"), "original")?;
    let names = ["first", "existing", "last"];
    for name in names {
        fs::write(path.join(name), "new")?;
    }
    let request = json!({"action":"move","path":path,"names":names,"to":to});
    assert!(local(&files, request).await.is_err());
    assert!(!path.join("first").exists());
    assert_eq!(fs::read_to_string(to.join("first"))?, "new");
    assert_eq!(fs::read_to_string(to.join("existing"))?, "original");
    assert!(path.join("existing").exists() && path.join("last").exists());
    Ok(())
}

#[test]
fn reject_invalid_paths_and_modes_before_opening_a_session() {
    for name in ["", ".", "..", "target/existing", "/file", "bad\0name"] {
        assert!(child("folder", name).is_err());
    }
    for request in [
        json!({"action":"list","path":""}),
        json!({"action":"rename","path":"a","to":"b\u{0}","replace":true}),
        json!({"action":"mkdir","path":"a","mode":0o1000}),
        json!({"action":"chmod","path":"a","mode":0o10000}),
        json!({"action":"close","handle":crate::id(),"mode":0o1000}),
    ] {
        assert!(Request::parse(&request, false).is_err());
    }
}

#[derive(Default)]
struct Upload {
    events: Mutex<Vec<&'static str>>,
    written: Notify,
    resume: Notify,
}

struct Server(Arc<Upload>);

impl server::Handler for Server {
    type Error = StatusCode;
    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn open(
        &mut self,
        id: u32,
        path: String,
        flags: OpenFlags,
        attrs: FileAttributes,
    ) -> Result<russh_sftp::protocol::Handle, StatusCode> {
        assert!(path.starts_with("/.bartizan-"));
        assert!(flags.contains(OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE));
        assert_eq!(attrs.permissions, Some(0o600));
        self.0.events.lock().push("open");
        Ok(russh_sftp::protocol::Handle {
            id,
            handle: path.into(),
        })
    }
    async fn write(
        &mut self,
        _: u32,
        _: SftpHandle,
        _: u64,
        data: Vec<u8>,
    ) -> Result<Status, StatusCode> {
        assert_eq!(data, b"contents");
        self.0.events.lock().push("write");
        self.0.written.notify_one();
        self.0.resume.notified().await;
        Err(StatusCode::Ok)
    }
    async fn close(&mut self, _: u32, _: SftpHandle) -> Result<Status, StatusCode> {
        self.0.events.lock().push("close");
        Err(StatusCode::Ok)
    }
    async fn remove(&mut self, _: u32, path: String) -> Result<Status, StatusCode> {
        assert!(path.starts_with("/.bartizan-"));
        self.0.events.lock().push("delete");
        Err(StatusCode::Ok)
    }
}

async fn upload_session() -> Result<(Arc<Upload>, Session)> {
    let upload = Arc::new(Upload::default());
    let (client, server) = tokio::io::duplex(8192);
    server::run(server, Server(upload.clone())).await;
    let session = Arc::new(SftpSession::new(client).await?);
    Ok((upload, session))
}

#[tokio::test]
async fn unsupported_atomic_replacement_only_removes_the_temporary_file() -> Result<()> {
    let (upload, session) = upload_session().await?;
    let writer = Writer::open(Some(session), "/target", true).await?;
    assert_eq!(
        writer.finish(true, None).await.unwrap_err().to_string(),
        "Server does not support atomic replacement"
    );
    assert_eq!(*upload.events.lock(), ["open", "close", "delete"]);
    Ok(())
}

#[tokio::test]
async fn disconnect_waits_for_an_upload_and_cleanup_but_not_a_listing() -> Result<()> {
    let files = Files::default();
    let (upload, session) = upload_session().await?;
    let listing = json!({"action":"list","path":"."});
    let mut listing = pin!(files.execute(
        "client",
        Some("remote"),
        &listing,
        None,
        std::future::pending()
    ));
    assert!(futures::poll!(&mut listing).is_pending());
    let open = json!({"action":"open","path":"/target","write":true});
    let (handle, _) = files
        .execute("client", Some("remote"), &open, None, async {
            Ok(Some(session))
        })
        .await?;
    let write = json!({"action":"write","handle":handle});
    files
        .execute(
            "client",
            Some("remote"),
            &write,
            Some(b"contents".to_vec()),
            std::future::pending(),
        )
        .await?;
    upload.written.notified().await;
    let mut release = pin!(files.release("client"));
    assert!(futures::poll!(&mut release).is_pending());
    let mut disconnect = pin!(files.disconnect("remote"));
    assert!(futures::poll!(&mut disconnect).is_pending());
    upload.resume.notify_one();
    tokio::join!(release, disconnect);
    assert_eq!(*upload.events.lock(), ["open", "write", "close", "delete"]);
    assert!(files.handles.lock().is_empty());
    Ok(())
}
