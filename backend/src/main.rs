mod auth;
mod config;
mod desktop;
mod errors;
mod files;
mod migrate;
mod profiles;
mod proxy;
mod remote;
mod sessions;
mod terminals;
mod transfers;
mod vnc;
mod web;

use anyhow::{Result, bail, ensure};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::mpsc;

type Connection = Arc<russh::client::Handle<auth::Client>>;
const HELPER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/helper.pyz"));
const LOADER: &str = include_str!("../../src/main/remote-helper/loader.py");

fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}
fn ssh_host(host: &str) -> String {
    if host.is_ascii() {
        host.into()
    } else {
        url::Host::parse(host)
            .map(|h| h.to_string())
            .unwrap_or_else(|_| host.into())
    }
}

#[derive(Debug)]
struct Field(String, String);
impl std::fmt::Display for Field {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.0, self.1)
    }
}
impl std::error::Error for Field {}
fn field(path: &str, message: &str) -> anyhow::Error {
    Field(path.into(), message.into()).into()
}

struct Runtime {
    capabilities: Value,
    catalog: Mutex<config::Catalog>,
    config_error: Mutex<Option<String>>,
    drafts: profiles::Drafts,
    sessions: sessions::Sessions,
    errors: errors::Errors,
    files: files::Files,
    transfers: transfers::Transfers,
    terminals: terminals::Terminals,
    remote: remote::Remote,
    vnc: vnc::Vnc,
    subscribers: Mutex<Vec<(String, mpsc::UnboundedSender<Value>)>>,
    publish: Mutex<()>,
}

#[derive(Clone)]
struct Core(Arc<Runtime>);
impl Core {
    fn new(root: PathBuf, capabilities: Value) -> Result<Self> {
        let (catalog, error) = config::load(&root, true)?;
        let core = Self(Arc::new(Runtime {
            capabilities,
            catalog: Mutex::new(catalog),
            config_error: Mutex::new(None),
            sessions: Default::default(),
            drafts: Default::default(),
            files: Default::default(),
            transfers: Default::default(),
            errors: Default::default(),
            remote: Default::default(),
            terminals: Default::default(),
            vnc: Default::default(),
            subscribers: Default::default(),
            publish: Default::default(),
        }));
        if let Some(error) = error {
            eprintln!("{error}");
            core.config_error(Some(error));
        }
        Ok(core)
    }
    fn desktop(&self) -> bool {
        self.0.capabilities["localFiles"] == true
    }
    fn terminals(&self) -> &terminals::Terminals {
        &self.0.terminals
    }
    fn vnc(&self) -> &vnc::Vnc {
        &self.0.vnc
    }
    fn remote(&self) -> &remote::Remote {
        &self.0.remote
    }
    fn files(&self) -> &files::Files {
        &self.0.files
    }
    fn transfers(&self) -> &transfers::Transfers {
        &self.0.transfers
    }

    fn config_error(&self, error: Option<String>) {
        *self.0.config_error.lock() = error.clone();
        self.0.errors.set_current(
            self,
            "config",
            error.map(|message| json!({"source":"config","label":"App","message":message})),
        );
    }
    fn report(&self, source: &str, message: &str, connection: Option<&str>) {
        let mut entry = json!({"source":source,"message":message});
        if let Some(cid) = connection {
            entry["connectionId"] = json!(cid);
        }
        self.0.errors.report(self, entry);
    }
    fn subscribe(&self) -> mpsc::UnboundedReceiver<Value> {
        self.subscribe_as("desktop")
    }
    fn subscribe_as(&self, owner: &str) -> mpsc::UnboundedReceiver<Value> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.0.subscribers.lock().push((owner.to_owned(), tx));
        rx
    }
    fn emit(&self, event: Value) {
        self.emit_to(event, |_| true);
    }
    fn emit_to(&self, event: Value, accepts: impl Fn(&str) -> bool) {
        let mut clients = self.0.subscribers.lock();
        if let [(owner, client)] = clients.as_slice() {
            if accepts(owner) && client.send(event).is_err() {
                clients.clear();
            }
        } else {
            clients.retain(|(owner, client)| !accepts(owner) || client.send(event.clone()).is_ok());
        }
    }
    fn state(&self) -> Value {
        let mut state = self.0.catalog.lock().public(self.desktop());
        if let Some(message) = self.0.config_error.lock().as_ref() {
            state["configError"] = json!(message);
        }
        state["capabilities"] = self.0.capabilities.clone();
        self.fill_sessions(&mut state);
        state["workspaces"] = json!([]);
        state["vncs"] = Value::Array(self.vnc().snapshot());
        json!({"type":"state","state":state})
    }
    fn changed(&self) {
        let _publish = self.0.publish.lock();
        self.emit(self.state());
    }
    fn snapshot(&self) -> Vec<Value> {
        vec![
            self.state(),
            json!({"type":"errors","log":self.0.errors.snapshot(),"initial":true}),
        ]
    }
    fn attach(&self, owner: &str) {
        self.terminals().attach(owner);
    }
    fn detach(&self, owner: &str) {
        self.terminals().detach(owner);
        let _ = self.remote().monitor(self, owner, None, None);
        if self.desktop() {
            self.vnc().detach(self);
        }
        let core = self.clone();
        let owner = owner.to_owned();
        tokio::spawn(async move {
            core.files().release(&owner).await;
        });
    }
    fn release(&self, owner: &str) {
        self.0.drafts.release(owner);
    }
    fn behind(&self, owner: &str, terminal: &str, limit: usize) -> bool {
        self.terminals().behind(owner, terminal, limit)
    }

    async fn dispatch(
        &self,
        owner: &str,
        request: Value,
        binary: Option<Vec<u8>>,
    ) -> (Value, Option<Vec<u8>>) {
        let id = &request["id"];
        let result = async {
            ensure!(id.as_i64().is_some(), "Invalid request");
            let method = request["method"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Invalid request"))?;
            let args = request["args"]
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("Invalid request"))?;
            self.request(owner, method, args, binary).await
        }
        .await;
        match result {
            Ok((result, data)) => (json!({"id":id,"result":result}), data),
            Err(error) => {
                let mut response = json!({"id":id,"error":error.to_string()});
                if let Some(Field(path, message)) = error.downcast_ref::<Field>() {
                    response["fields"] = json!({path:message});
                }
                (response, None)
            }
        }
    }
    async fn request(
        &self,
        owner: &str,
        method: &str,
        args: &[Value],
        binary: Option<Vec<u8>>,
    ) -> Result<(Value, Option<Vec<u8>>)> {
        let result = match method {
            "capabilities" => self.0.capabilities.clone(),
            "attach" if self.desktop() => {
                self.changed();
                self.0.errors.replay(self);
                self.transfers().replay(self);
                self.attach(owner);
                Value::Null
            }
            "detach" if self.desktop() => {
                self.detach(owner);
                Value::Null
            }
            "monitor" => {
                let scope = if self.desktop() {
                    args.get(1).and_then(Value::as_str)
                } else {
                    None
                };
                self.remote()
                    .monitor(self, owner, args.first().and_then(Value::as_str), scope)?;
                Value::Null
            }
            "graphics" => Value::Null,
            "report-error" | "clear-errors" => self.0.errors.request(self, method, args)?,
            "file" => return self.files().request(self, owner, args, binary).await,
            "new-vnc" | "close-vnc" | "reconnect-vnc" | "stop-vnc" | "read-vnc" | "write-vnc" => {
                ensure!(
                    self.0.capabilities["vnc"] == true,
                    "VNC is available only in the desktop app"
                );
                return self.vnc().request(self, method, args, binary).await;
            }
            method if self.desktop() && method.starts_with("transfer-") => {
                self.transfers().request(self, method, args).await?
            }
            "refresh-remote-sessions" | "resume-remote-sessions" | "kill-remote-session" => {
                self.remote().request(self, method, args).await?
            }
            "application-start"
            | "application-stop"
            | "application-respond"
            | "application-retry"
            | "application-navigation"
                if self.desktop() =>
            {
                self.remote().request(self, method, args).await?
            }
            "new-terminal" | "reconnect-terminal" | "close-terminal" | "input" | "resize"
            | "acknowledge" => self.terminals().request(self, owner, method, args).await?,
            "reload-config" => {
                let mut catalog = self.0.catalog.lock();
                let loaded = config::load(&catalog.root, false);
                let result = loaded.map(|(new, _)| {
                    *catalog = new;
                    Value::Null
                });
                drop(catalog);
                self.config_error(result.as_ref().err().map(|e| e.to_string()));
                self.reconfigure();
                result?
            }
            "profile-draft" | "validate-profile" | "profile-connect" | "profile-save"
            | "settings" => {
                let mut result =
                    self.0
                        .drafts
                        .request(&mut self.0.catalog.lock(), owner, method, args)?;
                if method == "profile-connect" {
                    self.start_session(None, result, None, false).await?
                } else {
                    if matches!(method, "settings" | "profile-save") {
                        self.reconfigure();
                    }
                    if method == "profile-save"
                        && args.first().is_some_and(|a| a["connect"] == true)
                    {
                        match self
                            .start_session(result["profileId"].as_str(), json!({}), None, true)
                            .await
                        {
                            Ok(id) => result["connectionId"] = id,
                            Err(e) => result["connectionError"] = json!(e.to_string()),
                        }
                    }
                    result
                }
            }
            "connect" | "disconnect" | "reconnect" | "details" | "answer" | "remove-connection"
            | "new-files" | "close-files" => self.session_request(method, args).await?,
            "enable-integration" | "browser-tabs" if self.desktop() => {
                self.session_request(method, args).await?
            }
            _ => bail!("Unsupported operation: {method}"),
        };
        Ok((result, None))
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("serve") => {
            let renderer = std::env::var_os("BARTIZAN_RENDERER")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("out/renderer"));
            let config = std::env::var_os("BARTIZAN_DATA_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| dirs::config_dir().unwrap().join("bartizan"));
            if let Err(e) = web::serve(args.collect(), renderer, config).await {
                eprintln!("{e}");
                std::process::exit(1);
            }
            Ok(())
        }
        None => desktop::run().await,
        Some(mode) => bail!("Unknown command: {mode}"),
    }
}
