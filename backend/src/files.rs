use crate::{BASE64, Connection};
use anyhow::{Result, ensure};
use base64::Engine;
use russh_sftp::{
    client::{SftpSession, error::Error, fs::File},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{Mutex, OnceCell},
};

#[derive(Default)]
pub struct Files {
    session: OnceCell<SftpSession>,
    handles: Mutex<HashMap<String, Arc<Mutex<File>>>>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Request {
    List {
        path: String,
    },
    Stat {
        path: String,
    },
    Mkdir {
        path: String,
    },
    Rename {
        path: String,
        to: String,
        replace: bool,
    },
    Delete {
        path: String,
        directory: bool,
    },
    Chmod {
        path: String,
        mode: u32,
    },
    Open {
        path: String,
        handle: String,
        write: bool,
    },
    Read {
        handle: String,
    },
    Write {
        handle: String,
        data: String,
    },
    Close {
        handle: String,
    },
}

fn entry(name: &str, attrs: FileAttributes) -> Value {
    let kind = if attrs.is_symlink() {
        "link"
    } else if attrs.is_dir() {
        "directory"
    } else if attrs.is_regular() {
        "file"
    } else {
        "other"
    };
    json!({"name":name,"kind":kind,"size":attrs.size,"modified":attrs.mtime.map(|s| u64::from(s)*1000),"mode":attrs.permissions.map(|p|p&0o7777),"uid":attrs.uid,"gid":attrs.gid})
}

impl Files {
    async fn file(&self, handle: &str) -> Result<Arc<Mutex<File>>> {
        self.handles
            .lock()
            .await
            .get(handle)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("File is closed"))
    }
    pub async fn execute(&self, ssh: Connection, request: Request) -> Result<Value> {
        let session = self
            .session
            .get_or_try_init(|| async {
                let channel = ssh.channel_open_session().await?;
                channel.request_subsystem(true, "sftp").await?;
                Ok::<_, anyhow::Error>(SftpSession::new(channel.into_stream()).await?)
            })
            .await?;
        match request {
            Request::List { path } => {
                let dir = session.canonicalize(path).await?;
                let mut entries = Vec::new();
                for item in session.read_dir(dir.clone()).await? {
                    let filename = item.file_name();
                    let name = filename.as_str();
                    ensure!(
                        !name.contains(['/', '\0']) && !name.is_empty(),
                        "Invalid remote filename"
                    );
                    entries.push(entry(name, item.metadata()));
                }
                return Ok(json!({"path":dir,"entries":entries}));
            }
            Request::Stat { path } => {
                return match session.symlink_metadata(&path).await {
                    Ok(attrs) => Ok(entry(path.rsplit('/').next().unwrap(), attrs)),
                    Err(Error::Status(s)) if s.status_code == StatusCode::NoSuchFile => {
                        Ok(Value::Null)
                    }
                    Err(e) => Err(e.into()),
                };
            }
            Request::Mkdir { path } => session.create_dir(path).await?,
            Request::Rename { path, to, replace } => {
                if replace {
                    ensure!(
                        session.posix_rename(path, to).await?,
                        "Server does not support atomic replacement"
                    );
                } else {
                    session.rename(path, to).await?;
                }
            }
            Request::Delete { path, directory } => {
                if directory {
                    session.remove_dir(path).await?;
                } else {
                    session.remove_file(path).await?;
                }
            }
            Request::Chmod { path, mode } => {
                session
                    .set_metadata(
                        path,
                        FileAttributes {
                            permissions: Some(mode),
                            ..FileAttributes::empty()
                        },
                    )
                    .await?
            }
            Request::Open {
                path,
                handle,
                write,
            } => {
                let file = if write {
                    session
                        .open_with_flags_and_attributes(
                            path,
                            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                            FileAttributes {
                                permissions: Some(0o600),
                                ..FileAttributes::empty()
                            },
                        )
                        .await?
                } else {
                    session.open(path).await?
                };
                self.handles
                    .lock()
                    .await
                    .insert(handle, Arc::new(Mutex::new(file)));
            }
            Request::Read { handle } => {
                let mut buf = vec![0; 64 * 1024];
                let n = self
                    .file(&handle)
                    .await?
                    .lock()
                    .await
                    .read(&mut buf)
                    .await?;
                return Ok(json!(BASE64.encode(&buf[..n])));
            }
            Request::Write { handle, data } => {
                self.file(&handle)
                    .await?
                    .lock()
                    .await
                    .write_all(&BASE64.decode(data)?)
                    .await?
            }
            Request::Close { handle } => {
                if let Some(file) = self.handles.lock().await.remove(&handle) {
                    let file =
                        Arc::try_unwrap(file).map_err(|_| anyhow::anyhow!("File is busy"))?;
                    file.into_inner().close().await?;
                }
            }
        }
        Ok(Value::Null)
    }
}
