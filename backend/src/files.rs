mod operations;
#[cfg(test)]
mod tests;

use crate::Core;
use anyhow::{Context, Result, bail, ensure};
use futures::future::join_all;
use parking_lot::Mutex;
use russh_sftp::client::SftpSession;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{Mutex as AsyncMutex, OnceCell};

pub use operations::{Reader, Writer, destination_stat, fs_error, list, mkdir, stat};
use operations::{chmod, remove, rename};

type Session = Arc<SftpSession>;
type Slot = Arc<AsyncMutex<Option<OpenFile>>>;
type Response = (Value, Option<Vec<u8>>);

#[derive(Default)]
pub struct Files {
    sessions: Mutex<HashMap<String, Arc<OnceCell<Session>>>>,
    handles: Mutex<HashMap<String, Handle>>,
}

struct Handle {
    owner: String,
    session: Option<String>,
    write: bool,
    closing: bool,
    slot: Slot,
}

enum OpenFile {
    Reader(Reader),
    Writer(Writer),
}

impl OpenFile {
    async fn close(self, commit: bool, mode: Option<u32>) -> Result<()> {
        match self {
            Self::Reader(reader) => reader.close().await,
            Self::Writer(writer) => writer.finish(commit, mode).await,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Request {
    List {
        path: String,
    },
    Stat {
        path: String,
    },
    Mkdir {
        path: String,
        mode: Option<u32>,
    },
    Rename {
        path: String,
        to: String,
        replace: bool,
    },
    Move {
        path: String,
        names: Vec<String>,
        to: String,
    },
    Delete {
        path: String,
        names: Vec<String>,
    },
    Chmod {
        path: String,
        mode: u32,
    },
    Open {
        path: String,
        write: bool,
        #[serde(default)]
        replace: bool,
    },
    Read {
        handle: String,
    },
    Write {
        handle: String,
    },
    Close {
        handle: String,
        #[serde(default)]
        commit: bool,
        mode: Option<u32>,
    },
}

pub fn child(directory: &str, name: &str) -> Result<String> {
    ensure!(
        !matches!(name, "" | "." | "..") && !name.contains(['/', '\0']),
        "Invalid file name"
    );
    Ok(format!("{}/{name}", directory.trim_end_matches('/')))
}

fn children(directory: &str, names: &[String]) -> Result<Vec<String>> {
    names.iter().map(|name| child(directory, name)).collect()
}

impl Request {
    fn parse(input: &Value, binary: bool) -> Result<Self> {
        let request = Self::deserialize(input)?;
        for key in ["path", "to"] {
            if let Some(path) = input[key].as_str() {
                ensure!(
                    !path.is_empty() && !path.contains('\0'),
                    "Invalid file path"
                );
            }
        }
        match &request {
            Self::Mkdir { mode, .. } | Self::Close { mode, .. } => {
                ensure!(
                    mode.is_none_or(|m| m <= 0o777)
                        && !input.get("mode").is_some_and(Value::is_null),
                    "Invalid file mode"
                );
            }
            Self::Chmod { mode, .. } => ensure!(*mode <= 0o7777, "Invalid file mode"),
            _ => {}
        }
        ensure!(
            binary == matches!(request, Self::Write { .. }),
            "Invalid file data"
        );
        Ok(request)
    }
}

impl Files {
    pub async fn session(&self, core: &Core, connection: &str) -> Result<Session> {
        self.sftp(core, connection, &core.file_session(connection)?)
            .await
    }

    async fn sftp(&self, core: &Core, connection: &str, session: &str) -> Result<Session> {
        let cell = self
            .sessions
            .lock()
            .entry(session.to_owned())
            .or_default()
            .clone();
        let ssh = core.ssh(connection);
        // An old file request must never start a channel on a reconnected host.
        if core.file_session(connection).as_deref().ok() != Some(session) {
            self.sessions.lock().remove(session);
            bail!("SSH connection closed");
        }
        let ssh = ssh?;
        cell.get_or_try_init(|| async {
            let channel = ssh.channel_open_session().await?;
            channel.request_subsystem(true, "sftp").await?;
            Ok(Arc::new(SftpSession::new(channel.into_stream()).await?))
        })
        .await
        .cloned()
    }

    pub async fn request(
        &self,
        core: &Core,
        owner: &str,
        args: &[Value],
        binary: Option<Vec<u8>>,
    ) -> Result<Response> {
        let [id, input] = args else {
            bail!("Invalid file request")
        };
        match id {
            Value::Null => {
                ensure!(core.desktop(), "Local files require the desktop app");
                self.execute(owner, None, input, binary, async { Ok(None) })
                    .await
            }
            Value::String(id) => {
                let connection = core.connection_for_file(id)?;
                let remote = async { self.sftp(core, &connection, id).await.map(Some) };
                self.execute(owner, Some(id), input, binary, remote).await
            }
            _ => bail!("Invalid file session"),
        }
    }

    fn slot(&self, owner: &str, session: Option<&str>, handle: &str) -> Result<Slot> {
        self.handles
            .lock()
            .get(handle)
            .filter(|file| {
                !file.closing && file.owner == owner && file.session.as_deref() == session
            })
            .map(|file| file.slot.clone())
            .context("File is closed")
    }

    async fn execute(
        &self,
        owner: &str,
        session: Option<&str>,
        input: &Value,
        binary: Option<Vec<u8>>,
        remote: impl Future<Output = Result<Option<Session>>>,
    ) -> Result<Response> {
        let request = Request::parse(input, binary.is_some())?;
        match request {
            Request::Open {
                path,
                write,
                replace,
            } => {
                let handle = crate::id();
                let slot = Slot::default();
                // Register before the first I/O so detach can drain a pending open.
                let mut file = slot.clone().lock_owned().await;
                self.handles.lock().insert(
                    handle.clone(),
                    Handle {
                        owner: owner.to_owned(),
                        session: session.map(str::to_owned),
                        write,
                        closing: false,
                        slot,
                    },
                );
                let opened = async {
                    let remote = remote.await?;
                    if write {
                        // The transport can drop this request during shutdown.
                        // Hold the slot until release can see the created file.
                        tokio::spawn(async move {
                            *file = Some(OpenFile::Writer(
                                Writer::open(remote, &path, replace).await?,
                            ));
                            Ok(())
                        })
                        .await?
                    } else {
                        *file = Some(OpenFile::Reader(
                            Reader::open(remote.as_deref(), &path).await?,
                        ));
                        Ok(())
                    }
                }
                .await;
                if let Err(error) = opened {
                    self.handles.lock().remove(&handle);
                    return Err(error);
                }
                self.slot(owner, session, &handle)?;
                return Ok((json!(handle), None));
            }
            Request::Read { handle } => {
                let slot = self.slot(owner, session, &handle)?;
                let mut file = slot.lock().await;
                let Some(OpenFile::Reader(reader)) = file.as_mut() else {
                    bail!("File is closed")
                };
                let mut data = vec![0; 64 * 1024];
                let count = reader.read(&mut data).await?;
                data.truncate(count);
                return Ok((Value::Null, Some(data)));
            }
            Request::Write { handle } => {
                let slot = self.slot(owner, session, &handle)?;
                let mut file = slot.lock().await;
                let Some(OpenFile::Writer(writer)) = file.as_mut() else {
                    bail!("File is closed")
                };
                writer.write(&binary.unwrap()).await?;
            }
            Request::Close {
                handle,
                commit,
                mode,
            } => {
                let slot = self.slot(owner, session, &handle)?;
                let mut file = slot.lock_owned().await;
                let result = tokio::spawn(async move {
                    file.take()
                        .context("File is closed")?
                        .close(commit, mode)
                        .await
                })
                .await?;
                self.handles.lock().remove(&handle);
                result?;
            }
            Request::List { path } => {
                return Ok((list(remote.await?.as_deref(), &path).await?, None));
            }
            Request::Stat { path } => {
                return Ok((stat(remote.await?.as_deref(), &path).await?, None));
            }
            Request::Mkdir { path, mode } => mkdir(remote.await?.as_deref(), &path, mode).await?,
            Request::Delete { path, names } => {
                let paths = children(&path, &names)?;
                let session = remote.await?;
                for path in paths {
                    remove(session.as_deref(), path).await?;
                }
            }
            Request::Move { path, names, to } => {
                let sources = children(&path, &names)?;
                let targets = children(&to, &names)?;
                let session = remote.await?;
                for (from, to) in sources.iter().zip(targets) {
                    rename(session.as_deref(), from, &to, false).await?;
                }
            }
            Request::Chmod { path, mode } => {
                chmod(remote.await?.as_deref(), &path, mode, false).await?
            }
            Request::Rename { path, to, replace } => {
                rename(remote.await?.as_deref(), &path, &to, replace).await?
            }
        }
        Ok((Value::Null, None))
    }

    pub async fn release(&self, owner: &str) {
        self.drain(|file| file.owner == owner, false).await;
    }

    pub async fn disconnect(&self, session: &str) {
        self.sessions.lock().remove(session);
        self.drain(|file| file.session.as_deref() == Some(session), true)
            .await;
    }

    async fn drain(&self, matches: impl Fn(&Handle) -> bool, disconnect: bool) {
        let mut pending = Vec::new();
        self.handles.lock().retain(|id, file| {
            if matches(file) {
                if disconnect && !file.write {
                    return false;
                }
                file.closing = true;
                pending.push((id.clone(), file.slot.clone()));
            }
            true
        });
        // Keep the slot registered through close. Disconnect also waits for a
        // concurrent release or commit before the SSH channel goes away.
        join_all(pending.into_iter().map(|(id, slot)| async move {
            let mut file = slot.lock().await;
            if let Some(open) = file.take() {
                let _ = open.close(false, None).await;
            }
            self.handles.lock().remove(&id);
        }))
        .await;
    }
}
