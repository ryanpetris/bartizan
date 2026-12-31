mod channel;
mod messages;
mod processes;
#[cfg(test)]
mod tests;

use crate::{Connection, Core};
use anyhow::{Context, Result, bail, ensure};
use channel::{DISCONNECTED, Helper, Receipt, command};
use indexmap::IndexMap;
use messages::{Failure, Message, Session, Snapshot};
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
    sessions: Option<Sessions>,
    installed: Option<Vec<&'static str>>,
    detection: Option<CancellationToken>,
    processes: IndexMap<String, Process>,
    helper: Option<Helper>,
}

#[derive(Default)]
struct Sessions {
    listed: IndexMap<String, Session>,
    errors: Vec<Failure>,
    loaded: bool,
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
    }
}

impl State {
    fn info(&self) -> Value {
        let mut info = json!({"processes":self.processes.values().collect::<Vec<_>>()});
        if let Some(sessions) = &self.sessions {
            info["remoteSessions"] = json!({"sessions":sessions.listed.values().collect::<Vec<_>>(),
                "loading":!sessions.loaded,"errors":sessions.errors});
        }
        if let Some(installed) = &self.installed {
            info["installed"] = json!(installed)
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
        self.sessions = None;
        self.installed = None;
        if let Some(token) = self.detection.take() {
            token.cancel()
        }
        self.fail_applications("Connection disconnected");
        self.stop_helper();
    }
}

impl Remote {
    pub fn info(&self, connection: &str) -> Value {
        self.0
            .lock()
            .get(connection)
            .map(State::info)
            .unwrap_or_else(|| json!({"processes":[]}))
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
            {
                let mut entries = core.remote().0.lock();
                let Some(state) = entries
                    .get_mut(&connection)
                    .filter(|_| !token.is_cancelled())
                else {
                    return;
                };
                state.installed = Some(
                    output
                        .lines()
                        .filter(|line| *line == "t3")
                        .map(|_| "t3")
                        .collect(),
                );
            }
            core.changed();
        });
    }

    pub fn disconnect(&self, core: &Core, connection: &str) {
        if let Some(state) = self.0.lock().get_mut(connection) {
            state.disconnect()
        }
        core.changed();
    }

    pub fn remove(&self, connection: &str) {
        if let Some(mut state) = self.0.lock().remove(connection) {
            state.disconnect()
        }
    }

    pub fn terminal_ended(&self, core: &Core, connection: &str, key: &str, error: Option<String>) {
        if let Some(error) = error {
            // A scan may have dropped this session while its terminal was attaching.
            let original = core.terminals().snapshot().into_iter().rfind(|tab| {
                tab["connectionId"] == connection && tab["remoteSession"]["key"] == key
            });
            let mut entries = self.0.lock();
            if let Some(sessions) = entries
                .get_mut(connection)
                .and_then(|s| s.sessions.as_mut())
            {
                if let Some(record) = sessions.listed.get_mut(key) {
                    record.error = Some(error);
                } else if let Some(mut session) = original.and_then(|mut tab| {
                    serde_json::from_value::<Session>(tab["remoteSession"].take()).ok()
                }) {
                    session.error = Some(error);
                    sessions.listed.insert(key.to_owned(), session);
                }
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
            let Some(command) = record.command(takeover).map(str::to_owned) else {
                continue;
            };
            record.error = None;
            let result = core
                .terminals()
                .resume(core, connection, &json!(record), &command);
            let error = match result {
                Ok(id) => {
                    opened.push(id);
                    None
                }
                Err(e) if e.to_string() == "Session is already open in another terminal" => {
                    continue;
                }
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
            "helper-message" => {
                ensure!(arg["type"] == "sessions.refresh", "Invalid helper request");
                channel::written(self.refresh(connection)?).await?;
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
            "application-start" | "application-stop" | "application-respond" if core.desktop() => {
                let result =
                    self.application(core, connection, core.ssh(connection).ok(), method, args);
                core.changed();
                if let Some(receipt) = result? {
                    channel::written(receipt).await?;
                }
            }
            _ => bail!("Unknown request"),
        }
        Ok(Value::Null)
    }

    fn application(
        &self,
        core: &Core,
        connection: &str,
        ssh: Option<Connection>,
        method: &str,
        args: &[Value],
    ) -> Result<Option<Receipt>> {
        let launch = args
            .get(1)
            .and_then(Value::as_str)
            .context("Invalid application launch")?;
        let mut entries = self.0.lock();
        let state = entries.entry(connection.to_owned()).or_default();
        let arg = args.get(2).and_then(Value::as_str);
        let message = match method {
            "application-start" => {
                let app = arg.context("Unknown application")?;
                state.start_application(launch, app)?;
                let Some(ssh) = ssh else {
                    state.fail_applications("Connection disconnected");
                    bail!("Connection disconnected")
                };
                state.ensure_helper(core, connection, ssh);
                json!({"type":"applications.launch","launchId":launch,"application":app})
            }
            "application-stop" => {
                if !state.stop_application(launch, arg == Some("Could not open application")) {
                    return Ok(None);
                }
                json!({"type":"applications.stop","launchId":launch})
            }
            "application-respond" => {
                let consent = arg.context("Consent request expired")?;
                let accepted = args
                    .get(3)
                    .and_then(Value::as_bool)
                    .context("Invalid consent response")?;
                state.respond(launch, consent, accepted)?;
                json!({"type":"applications.respond","launchId":launch,"consentId":consent,"accepted":accepted})
            }
            _ => unreachable!(),
        };
        let sent = state.send(message);
        if sent.is_err() {
            state.fail_applications(DISCONNECTED)
        }
        sent.map(Some)
    }
}

fn session_key(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| s.encode_utf16().count() <= 8192)
        .context("Invalid session key")
}
