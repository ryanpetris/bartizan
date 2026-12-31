mod commands;
mod pty;
#[cfg(test)]
mod tests;

use crate::{Core, id, remote::Session};
use anyhow::{Context, Result, bail, ensure};
pub(crate) use commands::{login_command, quote_shell, session_error, tail};
use indexmap::IndexMap;
use parking_lot::Mutex;
use pty::{Flow, Input, Process, Pty, Size};
use russh::ChannelId;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const FRESH: &str = "\x1b[?1049l\x1b[!p\x1b[?1000;1006;1016l\x1b[65535;1H\r\n";
const PAUSE: usize = 256 * 1024;
const RESUME: usize = 64 * 1024;
const CLOSED: &str = "Terminal session is closed";
const DUPLICATE: &str = "Session is already open in another terminal";

#[derive(Default)]
pub struct Terminals(Mutex<State>);

#[derive(Default)]
struct State {
    clients: HashSet<String>,
    tabs: IndexMap<String, Terminal>,
}

#[derive(Default)]
pub struct Snapshot {
    pub tabs: Vec<Value>,
    pub open: HashMap<String, HashMap<String, String>>,
}

struct Terminal {
    id: String,
    connection: String,
    saved: Option<Value>,
    manual: bool,
    remote: Option<Session>,
    command: Option<String>,
    size: Size,
    status: &'static str,
    reconnect: bool,
    attempt: Option<String>,
    process: Option<Process>,
    exit: Option<u32>,
    failure: Option<String>,
    unprocessed: HashMap<String, usize>,
    paused: bool,
}

impl Terminal {
    fn new(connection: &str, clients: &HashSet<String>) -> Self {
        Self {
            id: id(),
            connection: connection.to_owned(),
            saved: None,
            manual: false,
            remote: None,
            command: None,
            size: Size {
                cols: 100,
                rows: 30,
            },
            status: "connecting",
            reconnect: true,
            attempt: None,
            process: None,
            exit: None,
            failure: None,
            unprocessed: clients.iter().map(|name| (name.clone(), 0)).collect(),
            paused: false,
        }
    }

    fn configure(&mut self, key: &str, tab: &Value) {
        self.saved = Some(json!({"id":key, "name":tab["name"].as_str().unwrap_or(key)}));
        let command = tab["command"].as_str();
        self.manual =
            tab["reconnect"] == "manual" || (command.is_some() && tab["reconnect"].is_null());
        self.command = commands::terminal_command(tab["directory"].as_str(), command);
        self.reconnect = true;
    }

    fn snapshot(&self) -> Value {
        let mut info = json!({"id":self.id,"connectionId":self.connection,"status":self.status,"reconnect":self.reconnect});
        if let Some(saved) = &self.saved {
            info["saved"] = saved.clone();
        }
        if let Some(session) = &self.remote {
            info["remoteSession"] = session.identity();
        }
        if self.process.is_some() {
            info["attempt"] = json!(self.attempt);
        }
        if let Some(code) = self.exit {
            info["exitCode"] = code.into();
        }
        if let Some(error) = &self.failure {
            info["failure"] = json!(error);
        }
        info
    }

    fn key(&self) -> Option<&str> {
        self.remote.as_ref().map(|s| s.key.as_str())
    }

    fn start(&mut self, core: &Core) -> Pty {
        if self.attempt.is_some() {
            self.output(core, FRESH);
        }
        self.attempt = Some(id());
        self.status = "connected";
        self.failure = None;
        self.exit = None;
        self.reconnect = false;
        let (process, pty) = Pty::new(self);
        self.process = Some(process);
        pty
    }

    fn stop(&mut self) {
        if self.process.take().is_some() {
            self.reconnect = !self.manual;
        }
        self.status = "closed";
    }

    fn fail(&mut self, core: &Core, message: &str) {
        self.stop();
        self.reconnect = false;
        self.failure = Some(message.to_owned());
        self.output(core, &error_text(message));
    }

    fn input(&self, data: &str, expected: Option<&str>) -> Result<Value> {
        let process = self.process.as_ref().context(CLOSED)?;
        let attempt = self.attempt.as_deref().context(CLOSED)?;
        ensure!(expected.is_none_or(|id| id == attempt), CLOSED);
        process
            .input
            .send(Input::Text(data.to_owned()))
            .ok()
            .context(CLOSED)?;
        Ok(json!(attempt))
    }

    fn pace(&mut self) {
        let limit = if self.paused { RESUME } else { PAUSE };
        let pause = !self.unprocessed.is_empty() && self.unprocessed.values().all(|&n| n > limit);
        if self.paused != pause {
            self.paused = pause;
            if let Some(process) = &self.process {
                process.flow.send_if_modified(|flow| {
                    if *flow == Flow::Drain {
                        return false;
                    }
                    *flow = Flow::from_paused(pause);
                    true
                });
            }
        }
    }

    fn sent(&mut self, text: &str) {
        let size = text.encode_utf16().count();
        for count in self.unprocessed.values_mut() {
            *count += size;
        }
        self.pace();
    }

    fn output(&mut self, core: &Core, text: &str) {
        if !text.is_empty() {
            self.sent(text);
            core.emit(json!({"type":"data","id":self.id,"data":text}));
        }
    }
}

fn error_text(message: &str) -> String {
    let mut text = session_error(message);
    text.retain(|c| !c.is_control() || matches!(c, '\t' | '\n'));
    format!("{FRESH}\x1b[31m{}\x1b[0m\r\n", text.replace('\n', "\r\n"))
}

impl State {
    fn conflict(&self, tab: &Terminal) -> bool {
        let Some(key) = tab.key() else { return false };
        self.tabs.values().any(|other| {
            other.connection == tab.connection
                && other.id != tab.id
                && other.status != "closed"
                && other.key() == Some(key)
        })
    }

    fn allocate(&mut self, connection: &str, saved: Option<(&str, &Value)>) -> String {
        if let Some((key, tab)) = saved
            && let Some(existing) = self.tabs.values_mut().find(|t| {
                t.connection == connection && t.saved.as_ref().is_some_and(|s| s["id"] == key)
            })
        {
            if existing.status == "closed" {
                existing.configure(key, tab);
            }
            return existing.id.clone();
        }
        let mut terminal = Terminal::new(connection, &self.clients);
        if let Some((key, tab)) = saved {
            terminal.configure(key, tab);
        }
        self.insert(terminal)
    }

    fn allocate_remote(
        &mut self,
        connection: &str,
        session: &Session,
        command: &str,
    ) -> Option<String> {
        let mut terminal = Terminal::new(connection, &self.clients);
        terminal.remote = Some(session.clone());
        if self.conflict(&terminal) {
            return None;
        }
        terminal.command = Some(login_command(command));
        Some(self.insert(terminal))
    }

    fn insert(&mut self, terminal: Terminal) -> String {
        let id = terminal.id.clone();
        self.tabs.insert(id.clone(), terminal);
        id
    }
}

impl Terminals {
    pub fn snapshot(&self) -> Snapshot {
        let mut snapshot = Snapshot::default();
        for tab in self.0.lock().tabs.values() {
            snapshot.tabs.push(tab.snapshot());
            if tab.status != "closed"
                && let Some(session) = &tab.remote
            {
                snapshot
                    .open
                    .entry(tab.connection.clone())
                    .or_default()
                    .insert(session.key.clone(), tab.id.clone());
            }
        }
        snapshot
    }

    pub fn has(&self, connection: &str) -> bool {
        self.0
            .lock()
            .tabs
            .values()
            .any(|t| t.connection == connection)
    }

    pub fn has_saved(&self, connection: &str) -> bool {
        self.0
            .lock()
            .tabs
            .values()
            .any(|t| t.connection == connection && t.saved.is_some())
    }

    pub fn attach(&self, owner: &str) {
        let mut state = self.0.lock();
        state.clients.insert(owner.to_owned());
        for tab in state.tabs.values_mut() {
            tab.unprocessed.insert(owner.to_owned(), 0);
            tab.pace();
        }
    }

    pub fn detach(&self, owner: &str) {
        let mut state = self.0.lock();
        state.clients.remove(owner);
        for tab in state.tabs.values_mut() {
            tab.unprocessed.remove(owner);
            tab.pace();
        }
    }

    pub fn behind(&self, owner: &str, terminal: &str, limit: usize) -> bool {
        self.0
            .lock()
            .tabs
            .get(terminal)
            .and_then(|t| t.unprocessed.get(owner))
            .is_some_and(|&n| n > limit)
    }

    fn processed(&self, owner: &str, terminal: &str, size: usize) {
        if let Some(tab) = self.0.lock().tabs.get_mut(terminal)
            && let Some(count) = tab.unprocessed.get_mut(owner)
        {
            *count = count.saturating_sub(size);
            tab.pace();
        }
    }

    pub fn open(&self, core: &Core, connection: &str, saved: Option<(&str, &Value)>) -> String {
        let id = self.0.lock().allocate(connection, saved);
        self.launch(core, connection, id)
    }

    pub fn resume(
        &self,
        core: &Core,
        connection: &str,
        session: &Session,
        command: &str,
    ) -> Result<Option<String>> {
        core.ssh(connection)?;
        let id = self.0.lock().allocate_remote(connection, session, command);
        Ok(id.map(|id| self.launch(core, connection, id)))
    }

    fn launch(&self, core: &Core, connection: &str, id: String) -> String {
        core.enable(connection);
        self.start(core, connection, &id);
        core.changed();
        id
    }

    fn start(&self, core: &Core, connection: &str, id: &str) {
        let Ok(ssh) = core.ssh(connection) else {
            return;
        };
        let forward = core.forward_agent(connection);
        let mut state = self.0.lock();
        let Some(tab) = state.tabs.get(id).filter(|t| t.reconnect) else {
            return;
        };
        let conflict = state.conflict(tab);
        let tab = state.tabs.get_mut(id).unwrap();
        if conflict {
            tab.fail(core, DUPLICATE);
        } else {
            let pty = tab.start(core);
            tokio::spawn(pty.run(core.clone(), ssh, forward));
        }
    }

    pub fn ready(&self, core: &Core, connection: &str, pending: &IndexMap<String, Value>) {
        let ids: Vec<_> = self
            .0
            .lock()
            .tabs
            .values()
            .filter(|t| t.connection == connection && t.reconnect)
            .filter(|t| {
                !t.saved
                    .as_ref()
                    .is_some_and(|s| pending.contains_key(s["id"].as_str().unwrap()))
            })
            .map(|t| t.id.clone())
            .collect();
        for id in ids {
            self.start(core, connection, &id);
        }
    }

    pub fn channel_closed(&self, connection: &str, channel: ChannelId) {
        for tab in self.0.lock().tabs.values() {
            if tab.connection == connection
                && let Some(process) = &tab.process
                && process.channel == Some(channel)
            {
                process.flow.send_replace(Flow::Drain);
                break;
            }
        }
    }

    pub fn failure(&self, core: &Core, connection: &str, error: &str) {
        if let Some(tab) = self
            .0
            .lock()
            .tabs
            .values_mut()
            .find(|t| t.connection == connection && t.reconnect)
        {
            tab.output(core, &format!("{error}\r\n"));
        }
    }

    pub fn disconnect(&self, connection: &str) {
        for tab in self
            .0
            .lock()
            .tabs
            .values_mut()
            .filter(|t| t.connection == connection)
        {
            tab.stop();
        }
    }

    pub fn remove(&self, connection: &str) {
        self.0.lock().tabs.retain(|_, t| t.connection != connection);
    }

    async fn reconnect(&self, core: &Core, id: &str) {
        let connection = {
            let mut state = self.0.lock();
            let Some(tab) = state.tabs.get_mut(id).filter(|t| t.status == "closed") else {
                return;
            };
            tab.reconnect = true;
            tab.connection.clone()
        };
        if core.ssh(&connection).is_ok() {
            self.start(core, &connection, id);
        } else if let Err(error) = core.reconnect(&connection).await
            && let Some(tab) = self.0.lock().tabs.get_mut(id).filter(|t| t.reconnect)
        {
            tab.fail(core, &format!("Error: {error}"));
        }
        core.changed();
    }

    pub async fn request(
        &self,
        core: &Core,
        owner: &str,
        method: &str,
        args: &[Value],
    ) -> Result<Value> {
        let id = args.first().and_then(Value::as_str);
        match method {
            "new-terminal" => {
                let connection = id.context("Unknown connection")?;
                core.ssh(connection)?;
                return Ok(json!(self.open(core, connection, None)));
            }
            "reconnect-terminal" => {
                self.reconnect(core, id.context("Terminal is closed")?)
                    .await
            }
            "close-terminal" => {
                let id = id.context("Terminal is closed")?;
                let removed = self.0.lock().tabs.shift_remove(id).is_some();
                if removed {
                    core.changed();
                }
            }
            "input" => {
                let id = id.context("Invalid terminal input")?;
                let data = args
                    .get(1)
                    .and_then(Value::as_str)
                    .context("Invalid terminal input")?;
                let attempt = args
                    .get(2)
                    .map(|v| v.as_str().context("Invalid terminal input"))
                    .transpose()?;
                return self
                    .0
                    .lock()
                    .tabs
                    .get(id)
                    .context(CLOSED)?
                    .input(data, attempt);
            }
            "resize" => {
                let id = id.context("Invalid terminal size")?;
                let size = Size::parse(args)?;
                if let Some(tab) = self.0.lock().tabs.get_mut(id) {
                    tab.size = size;
                    if let Some(process) = &tab.process {
                        let repaint = args.get(3).and_then(Value::as_bool) == Some(true);
                        let _ = process.input.send(Input::Resize(size, repaint));
                    }
                }
            }
            "acknowledge" => {
                let id = id.context("Invalid acknowledgement")?;
                let size = args
                    .get(1)
                    .and_then(Value::as_u64)
                    .filter(|n| *n < 1 << 53)
                    .context("Invalid acknowledgement")?;
                self.processed(owner, id, size as usize);
            }
            _ => bail!("Unsupported operation: {method}"),
        }
        Ok(Value::Null)
    }
}
