#[cfg(test)]
mod tests;

use crate::{Connection, Core, auth, config, id, profiles, proxy, ssh_host};
use anyhow::{Context, Result, bail, ensure};
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{sync::Arc, time::Instant};
use tokio::{
    sync::{Mutex as Gate, oneshot},
    task::JoinHandle,
};

#[derive(Default)]
pub struct Sessions(Mutex<IndexMap<String, Entry>>);
struct Question {
    info: Value,
    answer: oneshot::Sender<String>,
}
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedPage {
    workspace_id: String,
    tab_id: String,
    failed: bool,
}

#[derive(Default)]
struct Entry {
    gate: Arc<Gate<()>>,
    profile: Option<String>,
    direct: bool,
    overrides: Value,
    spec: Value,
    active: Value,
    info: Value,
    details: Value,
    started: Option<Instant>,
    ssh: Option<Connection>,
    client: Option<auth::Client>,
    worker: Option<JoinHandle<()>>,
    proxy: Option<proxy::Proxy>,
    files_only: bool,
    files: IndexMap<String, Value>,
    pending: IndexMap<String, Value>,
    browser_tabs: bool,
    saved_browser: IndexMap<String, SavedPage>,
    question: Option<Question>,
    credentials: Vec<String>,
}

fn destination(spec: &Value) -> (String, String, u64) {
    let host = spec["host"].as_str().unwrap_or_default();
    let (address, scope) = host
        .split_once('%')
        .map_or((host, ""), |(ip, _)| (ip, &host[ip.len()..]));
    let normalized = address
        .parse::<std::net::Ipv6Addr>()
        .map(|ip| ip.to_string())
        .unwrap_or_else(|_| ssh_host(address).to_ascii_lowercase());
    (
        normalized + scope,
        spec["user"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| whoami::username().unwrap_or_default()),
        spec["port"].as_u64().unwrap_or(22),
    )
}
impl Entry {
    fn configure(&mut self, spec: Value) {
        self.info["terminal"] = spec["terminal"].clone();
        self.info["label"] = json!(
            spec["name"]
                .as_str()
                .or(self.profile.as_deref())
                .or(spec["host"].as_str())
                .or(self.info["host"].as_str())
        );
        self.spec = spec;
    }
    fn current(&self, client: &auth::Client) -> bool {
        self.client
            .as_ref()
            .is_some_and(|c| Arc::ptr_eq(&c.closed, &client.closed))
    }
    fn integrations(&self) -> bool {
        !self.files_only && self.spec["remote_sessions"] == true
    }
    fn moved(&self) -> bool {
        !self.active.is_null() && destination(&self.active) != destination(&self.spec)
    }
}

impl Core {
    fn entries(&self) -> parking_lot::MutexGuard<'_, IndexMap<String, Entry>> {
        self.0.sessions.0.lock()
    }
    pub fn label(&self, cid: &str) -> Option<String> {
        self.entries().get(cid)?.info["label"]
            .as_str()
            .map(str::to_owned)
    }
    pub fn spec(&self, cid: &str) -> Result<Value> {
        Ok(self
            .entries()
            .get(cid)
            .context("Unknown connection")?
            .spec
            .clone())
    }
    pub fn ssh(&self, cid: &str) -> Result<Connection> {
        self.entries()
            .get(cid)
            .filter(|entry| entry.info["status"] == "connected")
            .and_then(|entry| entry.ssh.clone())
            .context("SSH connection closed")
    }
    pub fn file_session(&self, cid: &str) -> Result<String> {
        self.entries()
            .get(cid)
            .and_then(|entry| entry.info["fileSession"].as_str())
            .map(str::to_owned)
            .context("SSH connection closed")
    }
    pub fn connection_for_file(&self, session: &str) -> Result<String> {
        self.entries()
            .iter()
            .find(|(_, e)| e.info["fileSession"] == session)
            .map(|(cid, _)| cid.clone())
            .context("SSH connection closed")
    }
    pub fn forward_agent(&self, cid: &str) -> bool {
        self.entries()
            .get(cid)
            .is_some_and(|e| e.active["ssh"]["forward_agent"] == true)
    }
    pub fn current(&self, client: &auth::Client) -> bool {
        self.entries()
            .get(&client.connection)
            .is_some_and(|e| e.current(client))
    }
    pub fn observe(&self, client: &auth::Client, info: Value) {
        if let Some(entry) = self
            .entries()
            .get_mut(&client.connection)
            .filter(|e| e.current(client))
        {
            entry
                .details
                .as_object_mut()
                .unwrap()
                .extend(info.as_object().unwrap().clone());
        }
    }
    pub fn fill_sessions(&self, state: &mut Value) {
        let mut connections = vec![];
        let mut files = vec![];
        let mut questions = vec![];
        for entry in self.entries().values() {
            connections.push(entry.info.clone());
            files.extend(entry.files.values().cloned());
            if let Some(q) = &entry.question {
                questions.push(q.info.clone());
            }
        }
        let terminals = self.terminals().snapshot();
        for info in &mut connections {
            let id = info["id"].as_str().unwrap();
            let remote = self.remote().info(
                id,
                terminals.open.get(id),
                self.0.capabilities["embeddedBrowser"] == true,
            );
            info.as_object_mut()
                .unwrap()
                .extend(remote.as_object().unwrap().clone());
        }
        state["terminals"] = Value::Array(terminals.tabs);
        state["connections"] = Value::Array(connections);
        state["files"] = Value::Array(files);
        state["challenges"] = Value::Array(questions);
    }
    pub fn reconfigure(&self) {
        let updates = {
            let catalog = self.0.catalog.lock();
            let mut entries = self.entries();
            let mut updates = vec![];
            for (cid, entry) in entries.iter_mut() {
                let enabled = entry.integrations();
                entry.configure(catalog.settings_for(entry.profile.as_deref(), &entry.overrides));
                if entry.info["status"] == "connected" && enabled != entry.integrations() {
                    updates.push((cid.clone(), entry.integrations()));
                }
            }
            updates
        };
        for (cid, enabled) in updates {
            self.remote().sync(self, &cid, enabled);
        }
        self.changed();
    }
    pub fn enable(&self, cid: &str) {
        let enabled = {
            let mut entries = self.entries();
            let Some(entry) = entries.get_mut(cid) else {
                return;
            };
            if !entry.files_only {
                return;
            }
            entry.files_only = false;
            if entry.info["status"] != "connected" {
                return;
            }
            entry.integrations()
        };
        self.remote().sync(self, cid, enabled);
        if self.desktop() {
            self.remote().detect(self, cid);
        }
    }
    pub async fn ask(&self, client: &auth::Client, prompt: &str, kind: &str) -> Result<String> {
        let cid = &client.connection;
        let (profile, spec, configured) = {
            let mut entries = self.entries();
            let entry = entries
                .get_mut(cid)
                .filter(|e| e.current(client))
                .context("Authentication cancelled")?;
            let configured = matches!(kind, "password" | "passphrase")
                && !entry.credentials.iter().any(|k| k == kind);
            if configured {
                entry.credentials.push(kind.into());
            }
            (entry.profile.clone(), entry.active.clone(), configured)
        };
        if configured {
            match config::read_secret(&spec["auth"][kind]) {
                Ok(Some(value)) => return Ok(value),
                Ok(None) => {}
                Err(e) => self.report("credentials", &e.to_string(), Some(cid)),
            }
        }
        let answer =
            if kind == "host" && profile.is_some() && spec["trust"]["on_unknown"] == "accept-new" {
                "yes".to_string()
            } else {
                let mut info =
                    json!({"id":id(),"connectionId":cid,"prompt":prompt,"echo":kind=="text"});
                if matches!(kind, "password" | "passphrase") {
                    info["secret"] = json!(kind);
                }
                if kind == "host" {
                    info["hostKey"] = json!({"host":spec["host"],"publicKey":prompt});
                }
                let (answer, rx) = oneshot::channel();
                self.entries()
                    .get_mut(cid)
                    .filter(|e| e.current(client))
                    .context("Authentication cancelled")?
                    .question = Some(Question { info, answer });
                self.changed();
                rx.await.context("Authentication cancelled")?
            };
        if kind == "host"
            && answer == "yes"
            && let Some(profile) = profile
        {
            profiles::save_host_key(&mut self.0.catalog.lock(), &profile, &spec, prompt)
                .map_err(|e| anyhow::anyhow!("Cannot save host key: {e}"))?;
            self.reconfigure();
        }
        Ok(answer)
    }
    async fn answer(&self, key: &str, value: &Value) -> Result<()> {
        ensure!(
            value.is_null()
                || value
                    .as_str()
                    .is_some_and(|s| !s.contains(['\0', '\n', '\r'])),
            "Credential must be a single line"
        );
        let found = self.entries().iter_mut().find_map(|(cid, e)| {
            if e.question.as_ref()?.info["id"] != key {
                return None;
            }
            Some((cid.clone(), e.question.take().unwrap()))
        });
        if let Some((cid, q)) = found {
            if let Some(text) = value.as_str() {
                let _ = q.answer.send(text.into());
                self.changed();
            } else {
                self.disconnect(&cid).await?;
            }
        }
        Ok(())
    }
    fn gate(&self, cid: &str) -> Result<Arc<Gate<()>>> {
        Ok(self
            .entries()
            .get(cid)
            .context("Unknown connection")?
            .gate
            .clone())
    }
    fn has_tabs(&self, cid: &str) -> bool {
        self.entries()
            .get(cid)
            .is_some_and(|e| !e.files.is_empty() || !e.pending.is_empty() || e.browser_tabs)
            || self.terminals().has(cid)
            || self.vnc().has(cid)
    }
    fn add_files(
        &self,
        cid: &str,
        directory: Option<&str>,
        local: Option<&str>,
        saved: Option<Value>,
    ) -> Result<Value> {
        let key = id();
        let mut info = json!({"id":key,"connectionId":cid});
        if let Some(dir) = directory {
            info["directory"] = json!(dir);
        }
        if let Some(dir) = local {
            info["localDirectory"] = json!(dir);
        }
        if let Some(saved) = saved {
            info["saved"] = saved;
        }
        self.entries()
            .get_mut(cid)
            .context("Unknown connection")?
            .files
            .insert(key.clone(), info);
        self.changed();
        Ok(json!(key))
    }
    fn launch(&self, cid: &str, key: &str, tab: &Value) -> Result<()> {
        let page = self.entries()[cid].saved_browser.get(key).cloned();
        if let Some(page) = &page
            && !page.failed
            && !self.remote().application_ended(cid, &page.workspace_id)
        {
            return Ok(());
        }
        if self.entries()[cid].moved() {
            let tabs = match tab["type"].as_str() {
                Some("terminal") => self.terminals().snapshot().tabs,
                Some("vnc") => self.vnc().snapshot(),
                _ => Vec::new(),
            };
            if tabs.iter().any(|t| {
                t["connectionId"] == cid && t["saved"]["id"] == key && t["status"] != "closed"
            }) {
                return Ok(());
            }
            bail!("SSH destination changed. Close saved tabs and reconnect.");
        }
        let mut saved = json!({"id":key});
        if let Some(name) = tab.get("name") {
            saved["name"] = name.clone();
        }
        if tab["type"] == "files" {
            if !self.entries()[cid]
                .files
                .values()
                .any(|f| f["saved"]["id"] == key)
            {
                self.add_files(cid, tab["directory"].as_str(), None, Some(saved))?;
            }
        } else {
            self.enable(cid);
            match tab["type"].as_str() {
                Some("terminal") => {
                    self.terminals().open(self, cid, Some((key, tab)));
                }
                Some("vnc") => {
                    self.vnc().open(self, cid, Some((key, tab)), tab)?;
                }
                _ => {
                    if let Some(page) = page {
                        if !self
                            .remote()
                            .retry_saved_application(self, cid, &page.workspace_id)?
                            && let Some(url) = tab.get("url")
                        {
                            self.emit(
                                json!({"type":"open-saved","connectionId":cid,"action":"navigate",
                                "workspaceId":page.workspace_id,"tabId":page.tab_id,"url":url}),
                            );
                        }
                        return Ok(());
                    }
                    // Another connect can arrive while Electron is still creating the tab.
                    let mut entries = self.entries();
                    let pending = &mut entries.get_mut(cid).unwrap().pending;
                    if pending.contains_key(key) {
                        return Ok(());
                    }
                    pending.insert(key.to_owned(), tab.clone());
                    if saved.get("name").is_none() {
                        saved["name"] = json!(key);
                    }
                    let mut command = json!({"type":"open-saved","connectionId":cid,"action":"open","saved":saved});
                    if tab["type"] == "application" {
                        command["application"] =
                            tab.get("builtin").cloned().unwrap_or(json!("url"));
                    }
                    if let Some(url) = tab.get("url") {
                        command["url"] = url.clone();
                    }
                    self.emit(command);
                }
            }
        }
        Ok(())
    }
    pub async fn start_session(
        &self,
        profile: Option<&str>,
        overrides: Value,
        tab: Option<&str>,
        reuse: bool,
    ) -> Result<Value> {
        let (cid, gate, saved) = {
            let catalog = self.0.catalog.lock();
            let spec = catalog.resolve(profile, &overrides)?;
            let saved = if let Some(pid) = profile {
                let p = catalog
                    .profiles
                    .iter()
                    .find(|p| p["id"] == pid)
                    .context("Unknown profile")?;
                let available = |key: &str| config::tab_available(&p["tabs"][key], self.desktop());
                let key = tab.or_else(|| p["default_tab"].as_str().filter(|k| available(k)));
                if let Some(key) = key {
                    let saved = &p["tabs"][key];
                    ensure!(available(key), "Unknown or unavailable saved tab");
                    Some((key.to_string(), saved.clone()))
                } else {
                    None
                }
            } else {
                None
            };
            let mut entries = self.entries();
            let target = destination(&spec);
            let existing = entries
                .iter()
                .filter(|(_, e)| {
                    reuse
                        && match profile {
                            Some(pid) => e.profile.as_deref() == Some(pid),
                            None => {
                                e.direct
                                    && destination(if e.info["status"] == "closed" {
                                        &e.spec
                                    } else {
                                        &e.active
                                    }) == target
                            }
                        }
                })
                .max_by_key(|(_, e)| e.info["status"] != "closed")
                .map(|(key, _)| key.clone());
            let cid = existing.unwrap_or_else(id);
            let entry = entries.entry(cid.clone()).or_insert_with(|| {
                let mut info = json!({"id":cid,"status":"closed","host":spec["host"]});
                if let Some(pid) = profile {
                    info["profileId"] = json!(pid);
                }
                let mut entry = Entry {
                    info,
                    profile: profile.map(str::to_owned),
                    direct: profile.is_none() && reuse,
                    overrides,
                    ..Default::default()
                };
                entry.configure(spec);
                entry
            });
            (cid, entry.gate.clone(), saved)
        };
        let _guard = gate.lock().await;
        let closed = {
            let entries = self.entries();
            let e = entries.get(&cid).context("Unknown connection")?;
            e.info["status"] == "closed"
        };
        let occupied = self.has_tabs(&cid);
        if closed {
            self.begin(
                &cid,
                Some(
                    saved
                        .as_ref()
                        .is_some_and(|(_, tab)| tab["type"] == "files"),
                ),
            )?;
        }
        if let Some((key, saved)) = saved {
            if tab.is_some() || !occupied {
                if self.entries()[&cid].info["status"] == "connected" {
                    self.launch(&cid, &key, &saved)?;
                } else {
                    self.entries()
                        .get_mut(&cid)
                        .unwrap()
                        .pending
                        .insert(key, saved);
                }
            }
        } else if !occupied {
            self.terminals().open(self, &cid, None);
        }
        self.changed();
        Ok(json!(cid))
    }
    pub async fn reconnect(&self, cid: &str) -> Result<()> {
        let gate = self.gate(cid)?;
        let _guard = gate.lock().await;
        let status = self.entries().get(cid).context("Unknown connection")?.info["status"].clone();
        ensure!(status != "connected", "Disconnect before reconnecting");
        if status == "closed" {
            self.begin(cid, None)?;
            self.changed();
        }
        Ok(())
    }
    fn begin(&self, cid: &str, files_only: Option<bool>) -> Result<()> {
        let terminals = self.terminals().has(cid) || self.vnc().has(cid);
        let saved = self.terminals().has_saved(cid) || self.vnc().has_saved(cid);
        {
            let catalog = self.0.catalog.lock();
            let mut entries = self.entries();
            let e = entries.get_mut(cid).context("Unknown connection")?;
            let mut spec = catalog.resolve(e.profile.as_deref(), &e.overrides)?;
            ensure!(
                !e.moved()
                    || !(saved
                        || !e.saved_browser.is_empty()
                        || e.files.values().any(|f| f.get("saved").is_some())),
                "SSH destination changed. Close saved tabs before reconnecting."
            );
            spec["host"] = json!(ssh_host(spec["host"].as_str().unwrap()));
            if spec["user"].as_str().is_none_or(str::is_empty) {
                spec["user"] = json!(whoami::username()?);
            }
            let client = auth::Client::new(self, cid, &spec)?;
            e.details = json!({"username":spec["user"]});
            e.active = spec;
            e.credentials.clear();
            e.files_only = files_only.unwrap_or(e.files_only) && !terminals && !e.browser_tabs;
            for k in [
                "exitCode",
                "failure",
                "failureCode",
                "lost",
                "username",
                "port",
            ] {
                e.info.as_object_mut().unwrap().remove(k);
            }
            e.info["status"] = json!("connecting");
            e.info["host"] = e.spec["host"].clone();
            if let Some(user) = e.spec.get("user") {
                e.info["username"] = user.clone();
            }
            e.info["port"] = e.spec["port"].clone();
            e.client = Some(client.clone());
            let core = self.clone();
            e.worker = Some(tokio::spawn(async move {
                core.run_ssh(client).await;
            }));
        }
        self.0.errors.set_current(self, &format!("ssh:{cid}"), None);
        Ok(())
    }
    async fn run_ssh(&self, client: auth::Client) {
        let cid = &client.connection;
        let Ok(gate) = self.gate(cid) else { return };
        let result = async {
            let ssh = client.connect().await?;
            let _guard = gate.lock().await;
            if !self.current(&client) {
                return Ok::<_, anyhow::Error>(());
            }
            if self.desktop() && self.entries()[cid].proxy.is_none() {
                let proxy = proxy::Proxy::bind().await?;
                self.entries().get_mut(cid).unwrap().proxy = Some(proxy);
            }
            let (enabled, detect, pending) = {
                let mut entries = self.entries();
                let e = entries.get_mut(cid).unwrap();
                if let Some(proxy) = &e.proxy {
                    proxy.route(Some(ssh.clone()));
                    e.info["proxyPort"] = json!(proxy.port);
                }
                e.ssh = Some(ssh.clone());
                e.started = Some(Instant::now());
                e.info["fileSession"] = json!(id());
                e.info["status"] = json!("connected");
                (
                    e.integrations(),
                    !e.files_only && self.desktop(),
                    std::mem::take(&mut e.pending),
                )
            };
            self.changed();
            self.remote().sync(self, cid, enabled);
            self.remote().reconnect_applications(self, cid, ssh);
            self.terminals().ready(self, cid, &pending);
            self.vnc().ready(self, cid, &pending);
            for (key, tab) in pending {
                if let Err(e) = self.launch(cid, &key, &tab) {
                    self.report("session", &e.to_string(), Some(cid));
                }
            }
            if detect {
                self.remote().detect(self, cid);
            }
            self.changed();
            Ok(())
        }
        .await;
        let error = match result {
            Ok(()) => {
                client.closed.notified().await;
                anyhow::anyhow!("SSH connection closed")
            }
            Err(e) => e,
        };
        let _guard = gate.lock().await;
        if self.current(&client) {
            self.stop(cid, Some(error)).await;
        }
    }
    async fn stop(&self, cid: &str, error: Option<anyhow::Error>) {
        let failure = error.as_ref().map(ToString::to_string);
        let (session, label, connecting) = {
            let mut entries = self.entries();
            let Some(e) = entries.get_mut(cid) else {
                return;
            };
            if let Some(worker) = e.worker.take()
                && failure.is_none()
            {
                worker.abort();
            }
            if let Some(proxy) = &e.proxy {
                proxy.route(None);
            }
            e.client = None;
            e.started = None;
            e.pending.clear();
            e.question = None;
            let connecting = e.info["status"] == "connecting";
            let info = e.info.as_object_mut().unwrap();
            info.remove("proxyPort");
            let session = info.remove("fileSession");
            info.insert("status".into(), json!("closed"));
            if let Some(message) = &failure {
                info.insert("failure".into(), json!(message));
                if error.is_some_and(|e| e.is::<auth::HostKeyMismatch>()) {
                    info.insert("failureCode".into(), json!("host-key-mismatch"));
                }
                info.insert("exitCode".into(), json!(1));
                info.insert("lost".into(), json!(!connecting));
            } else {
                for key in ["exitCode", "failure", "failureCode", "lost"] {
                    info.remove(key);
                }
            }
            (session, e.info["label"].clone(), connecting)
        };
        if connecting && let Some(message) = &failure {
            self.terminals().failure(self, cid, message);
            self.vnc().failure(self, cid, message);
        }
        self.terminals().disconnect(cid);
        self.vnc().disconnect(self, cid);
        self.remote().disconnect(self, cid);
        let diagnostic = failure.map(|message| {
            json!({
                "source": "ssh", "message": message, "connectionId": cid, "label": label
            })
        });
        self.0
            .errors
            .set_current(self, &format!("ssh:{cid}"), diagnostic);
        self.changed();
        if let Some(session) = session.and_then(|s| s.as_str().map(str::to_owned)) {
            self.transfers().disconnect(self, cid).await;
            self.files().disconnect(&session).await;
        }
        let ssh = self.entries().get_mut(cid).unwrap().ssh.take();
        if let Some(ssh) = ssh {
            let _ = ssh
                .disconnect(russh::Disconnect::ByApplication, "", "")
                .await;
        }
    }
    async fn disconnect(&self, cid: &str) -> Result<()> {
        if let Ok(gate) = self.gate(cid) {
            let _guard = gate.lock().await;
            self.stop(cid, None).await;
        }
        Ok(())
    }
    async fn remove(&self, cid: &str) -> Result<()> {
        let Ok(gate) = self.gate(cid) else {
            return Ok(());
        };
        let _guard = gate.lock().await;
        {
            let mut entries = self.entries();
            ensure!(
                entries
                    .get(cid)
                    .is_none_or(|e| e.info["status"] == "closed"),
                "Disconnect before removing a connection"
            );
            entries.shift_remove(cid);
        }
        // Local exports can start after SSH disconnects.
        self.transfers().disconnect(self, cid).await;
        self.transfers().remove(cid);
        self.terminals().remove(cid);
        self.vnc().remove(self, cid);
        self.remote().remove(cid);
        self.0.errors.set_current(self, &format!("ssh:{cid}"), None);
        self.changed();
        Ok(())
    }
    pub async fn close(&self) {
        let ids: Vec<_> = self.entries().keys().cloned().collect();
        futures::future::join_all(ids.iter().map(|key| self.disconnect(key))).await;
        if self.desktop() {
            self.files().release("desktop").await;
        }
        self.0.subscribers.lock().clear();
    }
    pub async fn session_request(&self, method: &str, args: &[Value]) -> Result<Value> {
        let first = args.first().context("Invalid request")?;
        if method == "connect" {
            let obj = first.as_object().context("Invalid destination")?;
            if let Some(pid) = first["profileId"].as_str() {
                ensure!(
                    obj.keys()
                        .all(|k| matches!(k.as_str(), "profileId" | "tab")),
                    "Invalid destination"
                );
                return self
                    .start_session(Some(pid), json!({}), first["tab"].as_str(), true)
                    .await;
            }
            ensure!(
                first["host"].is_string()
                    && obj
                        .keys()
                        .all(|k| matches!(k.as_str(), "host" | "user" | "port")),
                "Invalid destination"
            );
            return self
                .start_session(None, config::validate_spec(first)?, None, true)
                .await;
        }
        let cid = first.as_str().context("Invalid connection")?;
        match method {
            "answer" => {
                self.answer(cid, args.get(1).context("Missing answer")?)
                    .await?
            }
            "disconnect" => self.disconnect(cid).await?,
            "remove-connection" => self.remove(cid).await?,
            "reconnect" => {
                self.reconnect(cid).await?;
                return Ok(json!(cid));
            }
            "details" => {
                let entries = self.entries();
                let entry = entries.get(cid).context("Unknown connection")?;
                let mut details = entry.details.clone();
                details["status"] = entry.info["status"].clone();
                if let Some(started) = entry.started {
                    details["duration"] = json!(format!("{}s", started.elapsed().as_secs()));
                }
                if let Some(code) = entry.info.get("exitCode") {
                    details["exitCode"] = code.clone();
                }
                return Ok(details);
            }
            "new-files" => {
                return self.add_files(
                    cid,
                    args.get(1).and_then(Value::as_str),
                    args.get(2)
                        .filter(|_| self.desktop())
                        .and_then(Value::as_str),
                    None,
                );
            }
            "close-files" => {
                let key = args.get(1).and_then(Value::as_str).context("Invalid tab")?;
                self.entries()
                    .get_mut(cid)
                    .context("Unknown connection")?
                    .files
                    .shift_remove(key);
                self.changed();
            }
            "enable-integration" => self.enable(cid),
            "browser-tabs" => {
                if let Some(entry) = self.entries().get_mut(cid) {
                    entry.browser_tabs =
                        args.get(1).and_then(Value::as_u64).unwrap_or_default() > 0;
                    entry.saved_browser = serde_json::from_value(args[2].clone())?;
                    if entry.info["status"] == "connected" {
                        for key in entry.saved_browser.keys() {
                            entry.pending.shift_remove(key);
                        }
                        if let Some(failed) = args.get(3).and_then(Value::as_str) {
                            entry.pending.shift_remove(failed);
                        }
                    }
                }
            }
            _ => bail!("Unsupported operation: {method}"),
        }
        Ok(Value::Null)
    }
}
