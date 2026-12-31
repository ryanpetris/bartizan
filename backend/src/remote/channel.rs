use super::{
    State,
    messages::{Failure, Message, Reader},
    processes::{HELPER_NAME, Process},
};
use crate::{
    Connection, Core, HELPER, LOADER, id,
    terminals::{login_command, quote_shell, session_error},
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use russh::ChannelMsg;
use serde_json::Value;
use tokio::{
    sync::{mpsc, oneshot},
    time::{Duration, Instant, sleep, timeout, timeout_at},
};
use tokio_util::sync::CancellationToken;

const MAX_BYTES: usize = 1024 * 1024;
const TIMED_OUT: &str = "Remote helper timed out";
pub(super) const DISCONNECTED: &str = "Remote helper is disconnected";
const STOPPED: &str = "Remote helper stopped";

type Request = (Value, oneshot::Sender<Result<()>>);
pub(super) type Receipt = oneshot::Receiver<Result<()>>;

pub(super) async fn written(receipt: Receipt) -> Result<()> {
    receipt.await.context(DISCONNECTED)?
}

pub(super) struct Helper {
    id: String,
    stop: CancellationToken,
    commands: Option<mpsc::UnboundedSender<Request>>,
}

impl State {
    pub(super) fn cancel_unused_retry(&mut self) -> bool {
        if !self.needed()
            && let Some(helper) = &self.helper
            && helper.commands.is_none()
        {
            helper.stop.cancel();
            return self.processes.shift_remove(&helper.id).is_some();
        }
        false
    }

    pub(super) fn ensure_helper(&mut self, core: &Core, connection: &str, ssh: Connection) {
        if !self.needed() {
            self.cancel_unused_retry();
            return;
        }
        if self.helper.as_ref().is_some_and(|h| !h.stop.is_cancelled()) {
            return;
        }
        let id = self.helper.take().map(|h| h.id).unwrap_or_else(id);
        let (tx, rx) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        self.helper = Some(Helper {
            id: id.clone(),
            stop: stop.clone(),
            commands: Some(tx),
        });
        self.processes
            .insert(id.clone(), Process::new(&id, HELPER_NAME));
        let task = Supervisor {
            core: core.clone(),
            connection: connection.to_owned(),
            ssh,
            id,
            stop,
        };
        tokio::spawn(task.run(rx));
    }

    pub(super) fn helper_process(&self) -> Option<&Process> {
        self.helper.as_ref().and_then(|h| self.processes.get(&h.id))
    }

    pub(super) fn ready(&self) -> bool {
        self.helper_process().is_some_and(|p| p.status == "running")
    }

    pub(super) fn send(&self, message: Value) -> Result<Receipt> {
        let commands = self
            .helper
            .as_ref()
            .and_then(|h| h.commands.as_ref())
            .context(DISCONNECTED)?;
        let (tx, rx) = oneshot::channel();
        commands
            .send((message, tx))
            .map_err(|_| anyhow!(DISCONNECTED))?;
        Ok(rx)
    }

    pub(super) fn stop_helper(&mut self) {
        let Some(helper) = self.helper.take() else {
            return;
        };
        helper.stop.cancel();
        if helper.commands.is_none() {
            self.processes.shift_remove(&helper.id);
        } else if let Some(process) = self.processes.get_mut(&helper.id) {
            process.status = "stopping";
            process.message = None;
        }
    }

    fn helper_failed(&mut self, core: &Core, connection: &str, message: &str) {
        self.monitor.failed(core, connection, message);
        self.fail_applications(core, connection, message);
        if let Some(sessions) = self.sessions.as_mut() {
            sessions.loaded = true;
            sessions.refreshing = false;
            sessions.errors = vec![Failure {
                source: None,
                message: message.to_owned(),
            }];
        }
        let needed = self.needed();
        let helper = self.helper.as_mut().unwrap();
        helper.commands = None;
        if needed {
            let mut record = Process::new(&helper.id, HELPER_NAME);
            record.status = "retrying";
            record.message = Some(message.to_owned());
            self.processes.insert(helper.id.clone(), record);
        } else {
            helper.stop.cancel();
            self.processes.shift_remove(&helper.id);
        }
    }
}

struct Supervisor {
    core: Core,
    connection: String,
    ssh: Connection,
    id: String,
    stop: CancellationToken,
}

impl Supervisor {
    fn update<T>(&self, apply: impl FnOnce(&mut State) -> T) -> Result<T> {
        let mut entries = self.core.remote().0.lock();
        let state = entries
            .get_mut(&self.connection)
            .filter(|_| !self.stop.is_cancelled())
            .context(STOPPED)?;
        Ok(apply(state))
    }

    async fn run(self, mut commands: mpsc::UnboundedReceiver<Request>) {
        let mut delay = 1;
        loop {
            let error = self
                .channel(&mut commands, &mut delay)
                .await
                .unwrap_err()
                .to_string();
            let result =
                self.update(|state| state.helper_failed(&self.core, &self.connection, &error));
            commands.close();
            while let Ok((_, done)) = commands.try_recv() {
                let _ = done.send(Err(anyhow!(if result.is_ok() {
                    error.clone()
                } else {
                    STOPPED.to_owned()
                })));
            }
            if result.is_err() {
                break;
            }
            self.core.changed();
            tokio::select! {
                _ = self.stop.cancelled() => break,
                _ = sleep(Duration::from_secs(delay)) => {}
            }
            delay = (delay * 2).min(30);
            // Each channel has its own queue so a retry cannot replay a launch.
            let (tx, rx) = mpsc::unbounded_channel();
            if self
                .update(|state| state.helper.as_mut().unwrap().commands = Some(tx))
                .is_err()
            {
                break;
            }
            commands = rx;
        }
        let removed = self
            .core
            .remote()
            .0
            .lock()
            .get_mut(&self.connection)
            .is_some_and(|state| {
                if state
                    .processes
                    .get(&self.id)
                    .is_some_and(|p| p.status == "stopping")
                {
                    state.processes.shift_remove(&self.id);
                    true
                } else {
                    false
                }
            });
        if removed {
            self.core.changed()
        }
    }

    async fn channel(
        &self,
        commands: &mut mpsc::UnboundedReceiver<Request>,
        delay: &mut u64,
    ) -> Result<()> {
        let mut deadline = Instant::now() + Duration::from_secs(30);
        let channel = tokio::select! {
            _ = self.stop.cancelled() => bail!(STOPPED),
            result = timeout_at(deadline,self.ssh.channel_open_session()) => result.context(TIMED_OUT)??,
        };
        let (mut read, write) = channel.split();
        let marker = format!("bartizan-{}", id());
        let start = framed(
            &marker,
            &format!(
                "exec /usr/bin/env python3 -u -c {} {}",
                quote_shell(LOADER),
                HELPER.len()
            ),
        );
        let (initialized, ready) = oneshot::channel::<Value>();
        let send = async {
            write.exec(true, start).await?;
            write.data_bytes(HELPER).await?;
            let configuration = ready.await.context(DISCONNECTED)?;
            write.data_bytes(format!("{configuration}\n")).await?;
            while let Some((message, done)) = commands.recv().await {
                if let Err(error) = write.data_bytes(format!("{message}\n")).await {
                    let _ = done.send(Err(anyhow!("SSH channel closed")));
                    return Err(error.into());
                }
                let _ = done.send(Ok(()));
            }
            bail!(STOPPED)
        };
        let output = async {
            let mut initialized = Some(initialized);
            let mut frames = Frames::new(marker);
            let mut diagnostic = Vec::new();
            let mut exit = Err(anyhow!("SSH channel closed without exit status"));
            while let Some(msg) = timeout_at(deadline, read.wait()).await.context(TIMED_OUT)? {
                match msg {
                    ChannelMsg::Data { data } => frames.push(&data, |message| {
                        if matches!(
                            message,
                            None | Some(Message::Ready { .. } | Message::Snapshot(_))
                        ) {
                            deadline = Instant::now() + Duration::from_secs(90);
                        }
                        let Some(message) = message else {
                            return Ok(());
                        };
                        if let Message::Ready { pid } = message {
                            *delay = 1;
                            let config = self.update(|state| {
                                let process = state.processes.get_mut(&self.id).unwrap();
                                process.status = "running";
                                process.pid = Some(pid);
                                process.message = None;
                                if !state.monitor.viewers.is_empty() {
                                    state.configure_monitor();
                                }
                                state.configure()
                            })?;
                            self.core.changed();
                            if let Some(tx) = initialized.take() {
                                let _ = tx.send(config);
                            }
                        } else if let Message::Monitor { sample } = message {
                            self.update(|state| {
                                state.monitor.update(&self.core, &self.connection, *sample)
                            })?;
                        } else {
                            self.update(|state| {
                                state.receive(&message);
                                state.update_application(
                                    &self.core,
                                    &self.connection,
                                    self.ssh.clone(),
                                    message,
                                );
                            })?;
                            self.core.changed();
                        }
                        Ok(())
                    })?,
                    ChannelMsg::ExtendedData { data, .. } => {
                        diagnostic.extend_from_slice(&data);
                        diagnostic.drain(..diagnostic.len().saturating_sub(4096));
                    }
                    ChannelMsg::ExitStatus { .. } => exit = Ok(()),
                    ChannelMsg::ExitSignal { signal_name, .. } => {
                        exit = Err(anyhow!("Remote signal {signal_name:?}"))
                    }
                    ChannelMsg::Failure => bail!("Remote channel request failed"),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            exit?;
            let message = session_error(&String::from_utf8_lossy(&diagnostic));
            if message.is_empty() {
                bail!("Remote helper disconnected")
            }
            bail!(message)
        };
        let result = tokio::select! {
            result = output => result,
            result = send => result,
            _ = self.stop.cancelled() => Err(anyhow!(STOPPED)),
        };
        if self.stop.is_cancelled() {
            let _ = timeout(Duration::from_secs(25), async {
                if write.eof().await.is_ok() {
                    while let Some(message) = read.wait().await {
                        if matches!(message, ChannelMsg::Close) {
                            break;
                        }
                    }
                }
            })
            .await;
        }
        let _ = write.close().await;
        result
    }
}

struct Frames {
    marker: Option<String>,
    partial: Vec<u8>,
    reader: Reader,
}

impl Frames {
    fn new(marker: String) -> Self {
        Self {
            marker: Some(marker),
            partial: Vec::new(),
            reader: Reader::default(),
        }
    }
    fn push(
        &mut self,
        data: &[u8],
        mut receive: impl FnMut(Option<Message>) -> Result<()>,
    ) -> Result<()> {
        for chunk in data.split_inclusive(|&b| b == b'\n') {
            let end = chunk.strip_suffix(b"\n");
            self.partial.extend_from_slice(end.unwrap_or(chunk));
            if end.is_some() && self.partial.last() == Some(&b'\r') {
                self.partial.pop();
            }
            ensure!(
                self.partial.len() <= MAX_BYTES,
                "Remote helper message is too large"
            );
            if end.is_none() {
                continue;
            }
            if let Some(marker) = &self.marker {
                if self.partial == marker.as_bytes() {
                    self.marker = None
                }
            } else {
                receive(self.reader.read(&self.partial)?)?;
            }
            self.partial.clear();
        }
        Ok(())
    }
}

fn framed(marker: &str, command: &str) -> String {
    login_command(&format!(
        "printf '%s\\n' {}; {command}",
        quote_shell(marker)
    ))
}

pub(super) async fn command(ssh: &Connection, command: &str) -> Result<String> {
    let deadline = Instant::now() + Duration::from_secs(8);
    let timed_out = "The session command timed out";
    let mut channel = timeout_at(deadline, ssh.channel_open_session())
        .await
        .context(timed_out)??;
    let marker = format!("bartizan-{}", id());
    let run = async {
        channel
            .exec(
                true,
                framed(&marker, &format!("export LC_ALL=C; {command}")),
            )
            .await?;
        channel.eof().await?;
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut exit = Err(anyhow!("SSH channel closed without exit status"));
        while let Some(msg) = channel.wait().await {
            let (dest, data) = match msg {
                ChannelMsg::Data { data } => (&mut stdout, data),
                ChannelMsg::ExtendedData { data, .. } => (&mut stderr, data),
                ChannelMsg::ExitStatus { exit_status } => {
                    exit = Ok(exit_status);
                    continue;
                }
                ChannelMsg::ExitSignal { signal_name, .. } => {
                    exit = Err(anyhow!("Remote signal {signal_name:?}"));
                    continue;
                }
                ChannelMsg::Failure => bail!("Remote channel request failed"),
                ChannelMsg::Close => break,
                _ => continue,
            };
            ensure!(
                dest.len() + data.len() <= MAX_BYTES,
                "Session output too large"
            );
            dest.extend_from_slice(&data);
        }
        let output = String::from_utf8_lossy(&stdout).replace("\r\n", "\n");
        let result = output.split_once(&format!("{marker}\n")).map(|(_, s)| s);
        if !matches!(exit, Ok(0)) {
            let stderr = String::from_utf8_lossy(&stderr);
            let message = session_error(
                result
                    .filter(|s| !s.is_empty())
                    .unwrap_or(if stderr.is_empty() { &output } else { &stderr }),
            );
            if !message.is_empty() {
                bail!(message)
            }
            exit?;
            bail!("The session command failed")
        }
        Ok(result
            .context("The session command did not run")?
            .to_owned())
    };
    let result = timeout_at(deadline, run).await;
    let _ = channel.close().await;
    result.context(timed_out)?
}

#[test]
fn framing_limits_each_record_and_skips_login_output() -> Result<()> {
    let mut frames = Frames::new("marker".into());
    let snapshot = r#"{"type":"sessions.snapshot","sources":[],"sessions":[],"errors":[]}"#;
    let full = format!("{snapshot}{}", " ".repeat(MAX_BYTES - snapshot.len()));
    let mut messages = Vec::new();
    let mut receive = |message: Option<Message>| {
        messages.push(serde_json::json!(message));
        Ok(())
    };
    frames.push(b"Welcome!\nmar", &mut receive)?;
    frames.push(b"ker\r\n", &mut receive)?;
    let (head, tail) = full.split_at(MAX_BYTES - 32);
    frames.push(head.as_bytes(), &mut receive)?;
    frames.push(format!("{tail}\n{snapshot}\n").as_bytes(), &mut receive)?;
    assert_eq!(messages, vec![serde_json::from_str::<Value>(snapshot)?; 2]);
    let error = frames
        .push(format!("{full} \n").as_bytes(), |_| Ok(()))
        .unwrap_err();
    assert_eq!(error.to_string(), "Remote helper message is too large");
    Ok(())
}
