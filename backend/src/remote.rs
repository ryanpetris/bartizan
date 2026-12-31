mod applications;
mod channel;
mod messages;
mod monitor;
mod processes;
#[cfg(test)]
mod tests;

use crate::{Connection, Core};
use anyhow::{Context, Result, bail, ensure};
use channel::{DISCONNECTED, Helper, Receipt, command};
use indexmap::IndexMap;
pub(crate) use messages::Session;
use messages::{Failure, Message, Snapshot};
use parking_lot::Mutex;
use processes::Process;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokio_util::sync::CancellationToken;

const UNAVAILABLE: &str = "Session integration is unavailable";

#[derive(Default)]
pub struct Remote(Mutex<HashMap<String, State>>);

#[derive(Default)]
struct State {
    monitor: monitor::Monitor,
    sessions: Option<Sessions>,
    t3_installed: bool,
    detection: Option<CancellationToken>,
    processes: IndexMap<String, Process>,
    applications: IndexMap<String, applications::Application>,
    helper: Option<Helper>,
}

#[derive(Default)]
struct Sessions {
    listed: IndexMap<String, Session>,
    errors: Vec<Failure>,
    loaded: bool,
    refreshing: bool,
}

impl Sessions {
    fn reconcile(&mut self, snapshot: &Snapshot) {
        let previous = std::mem::take(&mut self.listed);
        for mut session in snapshot.sessions.iter().cloned() {
            session.error = previous.get(&session.key).and_then(|s| s.error.clone());
            self.listed.insert(session.key.clone(), session);
        }
        let covered: HashSet<_> = snapshot.sources.iter().collect();
        let failed: HashSet<_> = snapshot.errors.iter().map(|e| e.source.as_ref()).collect();
        for (key, session) in previous {
            if !covered.contains(&session.source)
                && (failed.contains(&None) || failed.contains(&Some(&session.source)))
            {
                self.listed.entry(key).or_insert(session);
            }
        }
        self.errors.clone_from(&snapshot.errors);
        self.loaded = true;
        self.refreshing = false;
    }
}

impl State {
    fn info(&self, open: Option<&HashMap<String, String>>) -> Value {
        let mut info = json!({"processes":self.processes.values().collect::<Vec<_>>()});
        if let Some(sessions) = &self.sessions {
            let listed: Vec<_> = sessions
                .listed
                .values()
                .map(|s| s.info(open.and_then(|tabs| tabs.get(&s.key)).map(String::as_str)))
                .collect();
            info["remoteSessions"] = json!({"sessions":listed,
                "loading":!sessions.loaded,"refreshing":sessions.refreshing,"errors":sessions.errors});
        }
        info
    }

    fn sync(&mut self, core: &Core, connection: &str, ssh: Connection, enabled: bool) -> bool {
        if self.sessions.is_some() == enabled {
            return false;
        }
        self.sessions = enabled.then(Sessions::default);
        self.ensure_helper(core, connection, ssh);
        if self.ready() {
            let _ = self.send(self.configure());
        }
        true
    }

    fn configure(&self) -> Value {
        json!({"type":"sessions.configure","enabled":self.sessions.is_some()})
    }

    fn receive(&mut self, message: &Message) {
        if let Message::Snapshot(snapshot) = message {
            if let Some(sessions) = &mut self.sessions {
                sessions.reconcile(snapshot)
            }
        } else {
            self.application_event(message);
        }
    }

    fn disconnect(&mut self) {
        self.monitor = monitor::Monitor::default();
        self.sessions = None;
        self.t3_installed = false;
        if let Some(token) = self.detection.take() {
            token.cancel()
        }
        self.stop_helper();
    }
}

impl Remote {
    pub fn info(
        &self,
        connection: &str,
        open: Option<&HashMap<String, String>>,
        embedded_browser: bool,
    ) -> Value {
        let entries = self.0.lock();
        let state = entries.get(connection);
        let mut info = state
            .map(|state| state.info(open))
            .unwrap_or_else(|| json!({"processes":[]}));
        info["availableApplications"] = if !embedded_browser {
            json!([])
        } else if state.is_some_and(|s| s.t3_installed) {
            json!(["t3", "vscode"])
        } else {
            json!(["vscode"])
        };
        info
    }

    pub fn sync(&self, core: &Core, connection: &str, enabled: bool) {
        let Ok(ssh) = core.ssh(connection) else {
            return;
        };
        let changed = self
            .0
            .lock()
            .entry(connection.to_owned())
            .or_default()
            .sync(core, connection, ssh, enabled);
        if changed {
            core.changed();
        }
    }

    pub fn detect(&self, core: &Core, connection: &str) {
        if !core.desktop() {
            return;
        }
        let Ok(ssh) = core.ssh(connection) else {
            return;
        };
        let token = CancellationToken::new();
        let connection = connection.to_owned();
        let core = core.clone();
        let mut entries = self.0.lock();
        let state = entries.entry(connection.clone()).or_default();
        if state.detection.is_some() {
            return;
        }
        state.detection = Some(token.clone());
        tokio::spawn(async move {
            let probe = r#"if command -v t3 >/dev/null 2>&1 || { [ -f "$HOME/.local/bin/t3" ] && [ -x "$HOME/.local/bin/t3" ]; }; then echo t3; fi"#;
            let output = command(&ssh, probe).await.unwrap_or_default();
            if !output.lines().any(|line| line == "t3") {
                return;
            }
            {
                let mut entries = core.remote().0.lock();
                let Some(state) = entries
                    .get_mut(&connection)
                    .filter(|_| !token.is_cancelled())
                else {
                    return;
                };
                state.t3_installed = true;
            }
            core.changed();
        });
    }

    pub fn disconnect(&self, core: &Core, connection: &str) {
        if let Some(state) = self.0.lock().get_mut(connection) {
            state.fail_applications(core, connection, "Connection disconnected");
            state.disconnect()
        }
        core.changed();
    }

    pub fn remove(&self, connection: &str) {
        if let Some(mut state) = self.0.lock().remove(connection) {
            state.disconnect()
        }
    }

    pub fn terminal_ended(&self, connection: &str, session: Session, error: Option<String>) {
        if let Some(error) = error {
            let mut entries = self.0.lock();
            if let Some(sessions) = entries
                .get_mut(connection)
                .and_then(|s| s.sessions.as_mut())
            {
                // Discovery can drop a session while its terminal is attaching.
                sessions
                    .listed
                    .entry(session.key.clone())
                    .or_insert(session)
                    .error = Some(error);
            }
        }
        let _ = self.refresh(connection);
    }

    fn refresh(&self, connection: &str) -> Result<Receipt> {
        self.0
            .lock()
            .get(connection)
            .context(DISCONNECTED)?
            .send(json!({"type":"sessions.refresh"}))
    }

    fn session(&self, connection: &str, key: &str) -> Result<Option<Session>> {
        let entries = self.0.lock();
        let sessions = entries
            .get(connection)
            .and_then(|s| s.sessions.as_ref())
            .context(UNAVAILABLE)?;
        Ok(sessions.listed.get(key).cloned())
    }

    fn resume(
        &self,
        core: &Core,
        connection: &str,
        keys: &[Value],
        takeover: bool,
    ) -> Result<Value> {
        ensure!(
            core.ssh(connection).is_ok()
                && self
                    .0
                    .lock()
                    .get(connection)
                    .is_some_and(|s| s.sessions.is_some()),
            UNAVAILABLE
        );
        let mut opened = Vec::new();
        let mut unique = HashSet::new();
        let keys = keys.iter().map(session_key).collect::<Result<Vec<_>>>()?;
        for key in keys.into_iter().filter(|k| unique.insert(*k)) {
            let Some(mut record) = self.session(connection, key)? else {
                continue;
            };
            record.error = None;
            let Some(command) = record.command(takeover) else {
                continue;
            };
            let result = core.terminals().resume(core, connection, &record, command);
            let error = match result {
                Ok(Some(id)) => {
                    opened.push(id);
                    None
                }
                Ok(None) => continue,
                Err(_) => Some("Could not open terminal".to_owned()),
            };
            if let Some(session) = self
                .0
                .lock()
                .get_mut(connection)
                .and_then(|s| s.sessions.as_mut())
                .and_then(|s| s.listed.get_mut(key))
            {
                session.error = error;
            }
        }
        core.changed();
        Ok(json!(opened))
    }

    pub async fn request(&self, core: &Core, method: &str, args: &[Value]) -> Result<Value> {
        let connection = args
            .first()
            .and_then(Value::as_str)
            .context("Unknown connection")?;
        core.spec(connection)?;
        let arg = args.get(1).unwrap_or(&Value::Null);
        match method {
            "refresh-remote-sessions" => {
                let receipt = {
                    let mut entries = self.0.lock();
                    let state = entries.get_mut(connection).context(UNAVAILABLE)?;
                    let sessions = state.sessions.as_ref().context(UNAVAILABLE)?;
                    if sessions.refreshing {
                        return Ok(Value::Null);
                    }
                    let sent = state.send(json!({"type":"sessions.refresh"}))?;
                    state.sessions.as_mut().unwrap().refreshing = true;
                    sent
                };
                core.changed();
                channel::written(receipt).await?;
            }
            "resume-remote-sessions" => {
                let keys = arg.as_array().context("Invalid session keys")?;
                let takeover = args
                    .get(2)
                    .and_then(Value::as_bool)
                    .context("Invalid takeover")?;
                return self.resume(core, connection, keys, takeover);
            }
            "kill-remote-session" => {
                let ssh = core.ssh(connection).context(UNAVAILABLE)?;
                let stop = self
                    .session(connection, session_key(arg)?)?
                    .and_then(|s| s.commands.stop)
                    .context("Session cannot be stopped")?;
                command(&ssh, &stop).await?;
                let _ = self.refresh(connection);
            }
            "application-start"
            | "application-stop"
            | "application-respond"
            | "application-retry"
            | "application-navigation"
                if core.desktop() =>
            {
                let result =
                    self.application(core, connection, core.ssh(connection).ok(), method, args);
                if method != "application-navigation" {
                    core.changed();
                }
                if let Some(receipt) = result? {
                    channel::written(receipt).await?;
                }
            }
            _ => bail!("Unknown request"),
        }
        Ok(Value::Null)
    }
}

fn session_key(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| s.encode_utf16().count() <= 8192)
        .context("Invalid session key")
}
