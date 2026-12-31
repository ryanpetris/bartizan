use crate::{Connection, Core, config, id};
use anyhow::{Context, Result, bail, ensure};
use bytes::Bytes;
use indexmap::IndexMap;
use parking_lot::Mutex;
use russh::{Channel, ChannelMsg, ChannelReadHalf, ChannelWriteHalf, client};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{net::Ipv4Addr, num::NonZeroU16, sync::Arc};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

const CHUNK: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Destination {
    host: String,
    port: NonZeroU16,
}

impl Default for Destination {
    fn default() -> Self {
        Self {
            host: "localhost".into(),
            port: NonZeroU16::new(5900).unwrap(),
        }
    }
}

impl Destination {
    fn parse(value: &Value) -> Result<Self> {
        ensure!(value.is_object(), "Invalid VNC destination");
        let mut target: Self = serde_json::from_value(value.clone())?;
        target.host = config::normalize_host(&target.host)
            .context("Invalid host")?
            .to_owned();
        Ok(target)
    }
}

#[derive(Default)]
pub struct Vnc {
    tabs: Mutex<IndexMap<String, Tab>>,
}

struct Tab {
    id: String,
    connection: String,
    target: Destination,
    saved: Option<(String, Value)>,
    attempt: String,
    status: &'static str,
    exit: Option<u32>,
    error: Option<String>,
    resume: bool,
    stream: Option<Arc<Stream>>,
}

impl Tab {
    fn new(
        connection: &str,
        key: String,
        saved: Option<(&str, &Value)>,
        destination: &Value,
    ) -> Result<Self> {
        let target = if let Some((_, tab)) = saved {
            let mut destination = json!({});
            for field in ["host", "port"] {
                if let Some(value) = tab.get(field) {
                    destination[field] = value.clone();
                }
            }
            Destination::parse(&destination)?
        } else {
            Destination::parse(destination)?
        };
        Ok(Self {
            id: key,
            connection: connection.to_owned(),
            target,
            saved: saved.map(|(name, tab)| (name.to_owned(), tab.clone())),
            attempt: String::new(),
            status: "connecting",
            exit: None,
            error: None,
            resume: false,
            stream: None,
        })
    }

    fn snapshot(&self) -> Value {
        let mut info = json!({
            "id":self.id, "connectionId":self.connection, "host":self.target.host,
            "port":self.target.port, "status":self.status,"attempt":self.attempt,
        });
        if let Some((key, tab)) = &self.saved {
            info["saved"] = json!({"id":key,"name":tab["name"].as_str().unwrap_or(key)});
            info["preferences"] = json!({});
            for field in [
                "scaling",
                "zoom",
                "view_only",
                "quality",
                "compression",
                "dot_cursor",
            ] {
                if let Some(value) = tab.get(field) {
                    info["preferences"][field] = value.clone();
                }
            }
        }
        if let Some(code) = self.exit {
            info["exitCode"] = json!(code);
        }
        if let Some(error) = &self.error {
            info["error"] = json!(error);
        }
        info
    }

    fn start(&mut self, core: &Core, ssh: Connection) {
        let host = crate::ssh_host(&self.target.host);
        let port = self.target.port.get();
        let key = self.id.clone();
        let attempt = id();
        self.attempt = attempt.clone();
        self.connecting();
        self.resume = false;
        let core = core.clone();
        tokio::spawn(async move {
            let result = ssh
                .channel_open_direct_tcpip(host, port.into(), Ipv4Addr::LOCALHOST.to_string(), 0)
                .await;
            let mut tabs = core.vnc().tabs.lock();
            let Some(tab) = tabs
                .get_mut(&key)
                .filter(|t| t.attempt == attempt && t.status == "connecting")
            else {
                if let Ok(channel) = result {
                    tokio::spawn(async move {
                        let _ = channel.close().await;
                    });
                }
                return;
            };
            match result {
                Ok(channel) => tab.connected(channel),
                Err(error) => {
                    tab.fail(&error.to_string());
                    tab.exit = Some(1);
                    tab.resume = ssh.is_closed();
                }
            }
            drop(tabs);
            core.changed();
        });
    }

    fn connected(&mut self, channel: Channel<client::Msg>) {
        let (channel, write) = channel.split();
        self.stream = Some(Arc::new(Stream {
            read: AsyncMutex::new(Reader {
                channel,
                pending: Bytes::new(),
                stderr: String::new(),
                code: 0,
                source: self
                    .saved
                    .as_ref()
                    .map(|(_, tab)| (tab["username"].clone(), tab["password"].clone())),
            }),
            write,
            stopped: CancellationToken::new(),
        }));
        self.status = "connected";
    }

    fn connecting(&mut self) {
        self.status = "connecting";
        self.error = None;
        self.exit = None;
    }

    fn stop(&mut self, interrupted: bool) {
        self.resume = interrupted && (self.resume || self.status != "closed");
        self.status = "closed";
        if let Some(stream) = self.stream.take() {
            stream.stopped.cancel();
            tokio::spawn(async move {
                let _ = stream.write.close().await;
            });
        }
    }

    fn fail(&mut self, error: &str) {
        self.stop(false);
        self.error = Some(diagnostic(error));
        self.exit = None;
    }
}

struct Stream {
    read: AsyncMutex<Reader>,
    write: ChannelWriteHalf<client::Msg>,
    stopped: CancellationToken,
}

struct Reader {
    channel: ChannelReadHalf,
    pending: Bytes,
    source: Option<(Value, Value)>,
    stderr: String,
    code: u32,
}

enum Output {
    Data(Vec<u8>, Value),
    Closed(u32, String),
    Interrupted,
    PasswordError,
}

impl Reader {
    async fn next(&mut self, stream: &Stream) -> Output {
        while self.pending.is_empty() {
            match self.channel.wait().await {
                Some(ChannelMsg::Data { data }) => self.pending = data,
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    self.stderr.push_str(&String::from_utf8_lossy(&data));
                    let tail = crate::terminals::tail(&self.stderr, 4096);
                    self.stderr.drain(..self.stderr.len() - tail.len());
                }
                Some(ChannelMsg::Eof) => {
                    let _ = stream.write.eof().await;
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => self.code = exit_status,
                Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                    self.code = 1;
                    if self.stderr.is_empty() {
                        self.stderr = format!("Remote signal {signal_name:?}");
                    }
                }
                Some(ChannelMsg::Failure) => {
                    return Output::Closed(1, "Remote channel request failed".into());
                }
                Some(ChannelMsg::Close) => {
                    return Output::Closed(self.code, diagnostic(&self.stderr));
                }
                None => return Output::Interrupted,
                _ => {}
            }
        }
        let result = if let Some((username, secret)) = self.source.take() {
            let Ok(password) = config::read_secret(&secret) else {
                return Output::PasswordError;
            };
            let mut credentials = json!({});
            if !username.is_null() {
                credentials["username"] = username;
            }
            if let Some(password) = password {
                credentials["password"] = json!(password);
            }
            json!({"credentials": credentials})
        } else {
            Value::Null
        };
        let len = self.pending.len().min(CHUNK);
        Output::Data(self.pending.split_to(len).to_vec(), result)
    }
}

fn diagnostic(text: &str) -> String {
    crate::terminals::session_error(text)
        .replace(char::is_control, " ")
        .trim()
        .to_owned()
}

impl Vnc {
    pub fn snapshot(&self) -> Vec<Value> {
        self.tabs.lock().values().map(Tab::snapshot).collect()
    }

    pub fn has(&self, connection: &str) -> bool {
        self.tabs
            .lock()
            .values()
            .any(|t| t.connection == connection)
    }

    pub fn has_saved(&self, connection: &str) -> bool {
        self.tabs
            .lock()
            .values()
            .any(|t| t.connection == connection && t.saved.is_some())
    }

    pub fn open(
        &self,
        core: &Core,
        connection: &str,
        saved: Option<(&str, &Value)>,
        destination: &Value,
    ) -> Result<String> {
        let ssh = core.ssh(connection)?;
        let mut tabs = self.tabs.lock();
        let existing = saved.and_then(|(name, _)| {
            tabs.iter().find(|(_, t)| {
                t.connection == connection && t.saved.as_ref().is_some_and(|(key, _)| key == name)
            })
        });
        let key = match existing {
            Some((key, t)) if t.status != "closed" => return Ok(key.clone()),
            Some((key, _)) => key.clone(),
            None => id(),
        };
        let mut tab = Tab::new(connection, key.clone(), saved, destination)?;
        tab.start(core, ssh);
        tabs.insert(key.clone(), tab);
        drop(tabs);
        core.enable(connection);
        core.changed();
        Ok(key)
    }

    fn for_connection(&self, core: &Core, connection: &str, mut work: impl FnMut(&mut Tab)) {
        let mut tabs = self.tabs.lock();
        let mut changed = false;
        for tab in tabs.values_mut().filter(|t| t.connection == connection) {
            work(tab);
            changed = true;
        }
        drop(tabs);
        if changed {
            core.changed();
        }
    }

    pub fn ready(&self, core: &Core, connection: &str, pending: &IndexMap<String, Value>) {
        let Ok(ssh) = core.ssh(connection) else {
            return;
        };
        self.for_connection(core, connection, |tab| {
            if tab.resume
                && !tab
                    .saved
                    .as_ref()
                    .is_some_and(|(id, _)| pending.contains_key(id))
            {
                tab.start(core, ssh.clone());
            }
        });
    }

    pub fn disconnect(&self, core: &Core, connection: &str) {
        self.for_connection(core, connection, |tab| tab.stop(true));
    }

    pub fn detach(&self, core: &Core) {
        for tab in self.tabs.lock().values_mut() {
            tab.stop(false);
        }
        core.changed();
    }

    pub fn remove(&self, core: &Core, connection: &str) {
        self.tabs.lock().retain(|_, t| {
            if t.connection != connection {
                return true;
            }
            t.stop(false);
            false
        });
        core.changed();
    }

    pub fn failure(&self, core: &Core, connection: &str, error: &str) {
        self.for_connection(core, connection, |tab| {
            if tab.resume {
                tab.fail(error);
            }
        });
    }

    pub async fn request(
        &self,
        core: &Core,
        method: &str,
        args: &[Value],
        binary: Option<Vec<u8>>,
    ) -> Result<(Value, Option<Vec<u8>>)> {
        let connection = args
            .first()
            .and_then(Value::as_str)
            .context("Unknown connection")?;
        if method == "new-vnc" {
            let key = self.open(core, connection, None, args.get(1).unwrap_or(&json!({})))?;
            return Ok((json!(key), None));
        }
        let key = args
            .get(1)
            .and_then(Value::as_str)
            .context("VNC tab is closed")?;
        let attempt = args.get(2).and_then(Value::as_str);
        let stream = {
            let mut tabs = self.tabs.lock();
            let Some(tab) = tabs.get_mut(key).filter(|t| t.connection == connection) else {
                drop(tabs);
                core.spec(connection)?;
                bail!("VNC tab does not belong to this connection");
            };
            match method {
                "close-vnc" => {
                    tab.stop(false);
                    tabs.shift_remove(key);
                    None
                }
                "reconnect-vnc" => {
                    if tab.status != "closed" {
                        return Ok((Value::Null, None));
                    }
                    tab.connecting();
                    tab.resume = true;
                    None
                }
                "stop-vnc" => {
                    if Some(tab.attempt.as_str()) != attempt {
                        return Ok((Value::Null, None));
                    }
                    tab.stop(false);
                    None
                }
                "read-vnc" | "write-vnc" => {
                    ensure!(
                        Some(tab.attempt.as_str()) == attempt,
                        "VNC attempt is no longer current"
                    );
                    let Some(stream) = &tab.stream else {
                        ensure!(method != "write-vnc", "VNC channel is closed");
                        return Ok((Value::Null, None));
                    };
                    if method == "write-vnc" && binary.as_ref().is_none_or(|b| b.len() > CHUNK) {
                        tab.fail("VNC input limit exceeded");
                        drop(tabs);
                        core.changed();
                        bail!("VNC input limit exceeded");
                    }
                    Some(stream.clone())
                }
                _ => bail!("Unsupported operation"),
            }
        };
        let Some(stream) = stream else {
            core.changed();
            if method == "reconnect-vnc" {
                if core.ssh(connection).is_ok() {
                    self.ready(core, connection, &IndexMap::new());
                } else if let Err(error) = core.reconnect(connection).await {
                    self.failure(core, connection, &error.to_string());
                }
            }
            return Ok((Value::Null, None));
        };
        if method == "write-vnc" {
            tokio::select! {
                biased;
                _ = stream.stopped.cancelled() => bail!("VNC channel is closed"),
                result = stream.write.data_bytes(binary.unwrap()) => result?,
            }
            return Ok((Value::Null, None));
        }
        self.read(core, key, &stream).await
    }

    async fn read(
        &self,
        core: &Core,
        key: &str,
        stream: &Stream,
    ) -> Result<(Value, Option<Vec<u8>>)> {
        let mut reader = stream
            .read
            .try_lock()
            .map_err(|_| anyhow::anyhow!("A VNC read is already pending"))?;
        let output = tokio::select! {
            biased;
            _ = stream.stopped.cancelled() => return Ok((Value::Null, None)),
            output = reader.next(stream) => output,
        };
        if let Output::Data(data, result) = output {
            return Ok((result, Some(data)));
        }
        let mut tabs = self.tabs.lock();
        if stream.stopped.is_cancelled() {
            return Ok((Value::Null, None));
        }
        let tab = &mut tabs[key];
        if matches!(output, Output::PasswordError) {
            tab.fail("Could not read VNC password");
        } else {
            tab.stop(matches!(output, Output::Interrupted));
        }
        if let Output::Closed(code, error) = output {
            tab.exit = Some(code);
            if code != 0 {
                tab.error = Some(if error.is_empty() {
                    format!("VNC channel exited with code {code}")
                } else {
                    error
                });
            }
        }
        drop(tabs);
        core.changed();
        Ok((Value::Null, None))
    }
}

#[cfg(test)]
mod tests;
