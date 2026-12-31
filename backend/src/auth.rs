use crate::{Connection, Core, Runtime, config};
use anyhow::{Result, bail, ensure};
use russh::{
    MethodKind,
    client::{self, AuthResult, KeyboardInteractiveAuthResponse as Interactive},
    keys::{
        self, PrivateKeyWithHashAlg, PublicKeyOrCertificate,
        agent::{AgentIdentity, AgentSessionBinding, client::AgentClient},
        signature::Signer,
        ssh_encoding::Encode,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};
use tokio::{net::TcpStream, sync::Notify};

#[derive(Deserialize)]
pub struct Options {
    host: String,
    port: u16,
    user: String,
    method: String,
    #[serde(default)]
    has_password: bool,
    keys: Vec<PathBuf>,
    agent: Option<String>,
    pins: Vec<String>,
    trust: String,
    tcp_timeout: Option<u64>,
    keepalive_interval: Option<u64>,
    keepalive_max: Option<usize>,
    pub forward_agent: Option<bool>,
    compression: Option<bool>,
}

#[derive(Clone)]
pub struct Client {
    runtime: Weak<Runtime>,
    pub connection: String,
    options: Arc<Options>,
    binding: Arc<OnceLock<AgentSessionBinding>>,
    pub closed: Arc<Notify>,
}

// russh asks for a signature only after the server accepts the public key.
struct LockedIdentity<'a> {
    client: &'a Client,
    path: &'a Path,
}

impl russh::Signer for LockedIdentity<'_> {
    type Error = anyhow::Error;

    async fn auth_sign(
        &mut self,
        _: &AgentIdentity,
        hash: Option<keys::HashAlg>,
        mut data: Vec<u8>,
    ) -> Result<Vec<u8>> {
        let pass = self.client.passphrase(self.path).await?;
        let key = keys::load_secret_key(self.path, Some(&pass))?;
        let signature: keys::ssh_key::Signature = match key.key_data().rsa() {
            Some(rsa) => (rsa, hash).try_sign(&data)?,
            None => key.try_sign(&data)?,
        };
        signature.encode_prefixed(&mut data)?;
        Ok(data)
    }
}

impl Client {
    pub fn new(core: &Core, connection: &str, spec: &Value) -> Result<Self> {
        let auth = &spec["auth"];
        let agent = match &auth["agent"] {
            Value::String(path) => Some(path.clone()),
            Value::Bool(false) => None,
            _ => std::env::var("SSH_AUTH_SOCK").ok(),
        };
        let pins: Vec<_> = spec["trust"]["pinned"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(config::key_material)
            .collect();
        let mut options = json!({
            "host": spec["host"], "user": spec["user"], "port": spec["port"],
            "method": auth["method"], "keys": auth["key_files"], "agent": agent,
            "pins": pins, "trust": spec["trust"]["on_unknown"],
            "has_password": auth["password"].is_object()
        });
        if let Some(ssh) = spec["ssh"].as_object() {
            options.as_object_mut().unwrap().extend(ssh.clone());
        }
        Ok(Self {
            runtime: Arc::downgrade(&core.0),
            connection: connection.into(),
            options: Arc::new(serde_json::from_value(options)?),
            binding: Default::default(),
            closed: Default::default(),
        })
    }
    fn core(&self) -> Result<Core> {
        self.runtime
            .upgrade()
            .map(Core)
            .ok_or_else(|| anyhow::anyhow!("Backend is closed"))
    }
    async fn ask(&self, prompt: &str, kind: &str) -> Result<String> {
        self.core()?.ask(self, prompt, kind).await
    }
    async fn passphrase(&self, path: &Path) -> Result<String> {
        self.ask(&format!("Passphrase for {}", path.display()), "passphrase")
            .await
    }

    pub async fn connect(&self) -> Result<Connection> {
        let o = &self.options;
        let socket = TcpStream::connect((o.host.as_str(), o.port));
        let stream = match o.tcp_timeout {
            Some(secs) => tokio::time::timeout(Duration::from_secs(secs), socket)
                .await
                .map_err(|_| anyhow::anyhow!("Connection timed out"))??,
            None => socket.await?,
        };
        self.core()?.observe(
            self,
            json!({"localAddress":stream.local_addr()?, "remoteAddress":stream.peer_addr()?}),
        );
        let mut config = client::Config::default();
        if !o.pins.is_empty() {
            let pins = o
                .pins
                .iter()
                .map(|s| keys::PublicKey::from_openssh(s).map(|k| k.algorithm()))
                .collect::<Result<Vec<_>, _>>()?;
            config.preferred.key.to_mut().sort_by_key(|algorithm| {
                !pins.iter().any(|pin| {
                    pin == algorithm || pin.clone().is_rsa() && algorithm.clone().is_rsa()
                })
            });
        }
        config.keepalive_interval = o.keepalive_interval.map(Duration::from_secs);
        if let Some(n) = o.keepalive_max {
            config.keepalive_max = n;
        }
        if o.compression == Some(true) {
            config.preferred.compression = std::borrow::Cow::Owned(vec![
                russh::compression::ZLIB_LEGACY,
                russh::compression::ZLIB,
                russh::compression::NONE,
            ]);
        }
        let mut ssh = client::connect_stream(Arc::new(config), stream, self.clone()).await?;
        if let Some(binding) = ssh.agent_session_binding() {
            let _ = self.binding.set(binding.clone());
        }
        self.authenticate(&mut ssh).await?;
        Ok(Arc::new(ssh))
    }

    async fn authenticate(&self, ssh: &mut client::Handle<Client>) -> Result<()> {
        let o = &self.options;
        let user = &o.user;
        let auto = o.method == "auto";
        let mut result = ssh.authenticate_none(user).await?;
        let mut tried = Vec::new();
        let mut partial = false;
        let mut prompted = false;
        while let AuthResult::Failure {
            remaining_methods,
            partial_success,
        } = result
        {
            if partial_success && !matches!(tried.last(), Some(MethodKind::PublicKey)) {
                tried.retain(|kind| *kind != MethodKind::PublicKey);
            }
            if partial_success {
                prompted = false;
                partial = true;
            }
            let available = |kind: MethodKind, method: &str| {
                (auto || partial || o.method == method)
                    && remaining_methods.contains(&kind)
                    && !tried.contains(&kind)
            };
            let files = !o.keys.is_empty() && available(MethodKind::PublicKey, "key");
            let agent = (o.keys.is_empty() || o.method == "agent")
                && available(MethodKind::PublicKey, "agent");
            if files || agent {
                tried.push(MethodKind::PublicKey);
                result = self
                    .public_keys(ssh, files)
                    .await?
                    .unwrap_or(AuthResult::Failure {
                        remaining_methods,
                        partial_success,
                    });
            } else if available(MethodKind::Password, "password")
                && (o.has_password
                    || !available(MethodKind::KeyboardInteractive, "keyboard-interactive"))
            {
                tried.push(MethodKind::Password);
                let password = self.ask("Password", "password").await?;
                prompted = true;
                result = ssh.authenticate_password(user, password).await?;
            } else if available(MethodKind::KeyboardInteractive, "keyboard-interactive") {
                tried.push(MethodKind::KeyboardInteractive);
                result = self.interactive(ssh, &mut prompted).await?;
            } else if prompted {
                // Try each offered method before asking again. Never repeat automatic key attempts.
                tried.retain(|kind| *kind == MethodKind::PublicKey);
                prompted = false;
                result = AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                };
            } else {
                bail!("Authentication failed")
            }
        }
        let method = tried.last().unwrap_or(&MethodKind::None);
        self.core()?.observe(
            self,
            json!({"authentication":String::from(method), "multiStep":partial}),
        );
        Ok(())
    }
    fn next_identity(mut result: AuthResult, last: &mut Option<AuthResult>) -> bool {
        let more = if let AuthResult::Failure {
            remaining_methods,
            partial_success,
        } = &mut result
        {
            *partial_success |= matches!(
                last,
                Some(AuthResult::Failure {
                    partial_success: true,
                    ..
                })
            );
            remaining_methods.contains(&MethodKind::PublicKey)
        } else {
            false
        };
        *last = Some(result);
        more
    }
    async fn public_keys(
        &self,
        ssh: &mut client::Handle<Client>,
        explicit: bool,
    ) -> Result<Option<AuthResult>> {
        let o = &self.options;
        let mut last = None;
        let mut offered = Vec::new();
        let defaults;
        let paths = if explicit {
            o.keys.as_slice()
        } else {
            match self.agent(ssh, &mut offered).await {
                Ok(Some(result)) => {
                    if !Self::next_identity(result, &mut last) {
                        return Ok(last);
                    }
                }
                Err(e) if o.method == "agent" => return Err(e),
                _ => {}
            }
            if o.method != "auto" {
                return Ok(last);
            }
            let Some(home) = std::env::home_dir() else {
                return Ok(last);
            };
            let directory = home.join(".ssh");
            defaults = ["id_mldsa44_ed25519", "id_ed25519", "id_ecdsa", "id_rsa"]
                .map(|name| directory.join(name));
            &defaults
        };
        let mut last_error = None;
        for path in paths {
            let mut key = keys::load_secret_key(path, None);
            let locked = if !explicit && matches!(key, Err(keys::Error::KeyIsEncrypted)) {
                // OpenSSH embeds the public key. Encrypted PEM keeps it in a separate file.
                keys::PrivateKey::read_openssh_file(path)
                    .map(|key| key.public_key().clone())
                    .or_else(|_| keys::load_public_key(path.with_extension("pub")))
                    .ok()
            } else {
                None
            };
            let (public, private) = if let Some(public) = locked {
                (public, None)
            } else {
                if matches!(key, Err(keys::Error::KeyIsEncrypted)) {
                    let pass = self.passphrase(path).await?;
                    key = keys::load_secret_key(path, Some(&pass));
                }
                match key {
                    Ok(key) => (key.public_key().clone(), Some(key)),
                    Err(e) => {
                        last_error = Some(e);
                        continue;
                    }
                }
            };
            if offered.iter().any(|k| k.key_data() == public.key_data()) {
                continue;
            }
            let hash = ssh.best_supported_rsa_hash().await?.flatten();
            let result = if let Some(key) = private {
                ssh.authenticate_publickey(&o.user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                    .await?
            } else {
                let mut signer = LockedIdentity { client: self, path };
                match ssh
                    .authenticate_publickey_with(&o.user, public, hash, &mut signer)
                    .await
                {
                    Ok(result) => result,
                    Err(e) if e.is::<keys::Error>() => continue,
                    Err(e) => return Err(e),
                }
            };
            if !Self::next_identity(result, &mut last) {
                break;
            }
        }
        if last.is_some() {
            return Ok(last);
        }
        if o.method == "key"
            && let Some(e) = last_error
        {
            return Err(e.into());
        }
        Ok(None)
    }
    async fn agent(
        &self,
        ssh: &mut client::Handle<Client>,
        offered: &mut Vec<keys::PublicKey>,
    ) -> Result<Option<AuthResult>> {
        let path = self
            .options
            .agent
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("SSH agent unavailable"))?;
        let mut agent = AgentClient::connect_uds(path).await?;
        if let Some(binding) = self.binding.get() {
            let _ = agent.bind_session(binding, false).await;
        }
        let mut last = None;
        for identity in agent.request_identities().await? {
            if let AgentIdentity::PublicKey { key, .. } = identity {
                let hash = ssh.best_supported_rsa_hash().await?.flatten();
                let result = match ssh
                    .authenticate_publickey_with(&self.options.user, key.clone(), hash, &mut agent)
                    .await
                {
                    Ok(result) => result,
                    Err(russh::AgentAuthError::Key(_)) => continue,
                    Err(e) => return Err(e.into()),
                };
                offered.push(key);
                if !Self::next_identity(result, &mut last) {
                    break;
                }
            }
        }
        Ok(last)
    }
    async fn interactive(
        &self,
        ssh: &mut client::Handle<Client>,
        prompted: &mut bool,
    ) -> Result<AuthResult> {
        let user = &self.options.user;
        let mut response = ssh
            .authenticate_keyboard_interactive_start(user, None)
            .await?;
        loop {
            match response {
                Interactive::Success => return Ok(AuthResult::Success),
                Interactive::Failure {
                    remaining_methods,
                    partial_success,
                } => {
                    return Ok(AuthResult::Failure {
                        remaining_methods,
                        partial_success,
                    });
                }
                Interactive::InfoRequest {
                    name,
                    instructions,
                    prompts,
                } => {
                    let mut replies = Vec::new();
                    for p in prompts {
                        *prompted = true;
                        let prompt = format!("{name}\n{instructions}\n{}", p.prompt);
                        replies.push(
                            self.ask(prompt.trim(), if p.echo { "text" } else { "secret" })
                                .await?,
                        );
                    }
                    response = ssh
                        .authenticate_keyboard_interactive_respond(replies)
                        .await?;
                }
            }
        }
    }
}

#[derive(Debug)]
pub struct HostKeyMismatch;

impl std::fmt::Display for HostKeyMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Host key does not match any configured public key")
    }
}

impl std::error::Error for HostKeyMismatch {}

impl client::Handler for Client {
    type Error = anyhow::Error;
    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            bail!("Host certificates are unsupported")
        };
        self.core()?.observe(
            self,
            json!({"fingerprint":key.fingerprint(keys::HashAlg::Sha256).to_string()}),
        );
        if !self.options.pins.is_empty() {
            for pin in &self.options.pins {
                if keys::PublicKey::from_openssh(pin)?.key_data() == key.key_data() {
                    return Ok(true);
                }
            }
            bail!(HostKeyMismatch)
        }
        match self.options.trust.as_str() {
            "ignore" => Ok(true),
            "reject" => bail!("Unknown host key"),
            _ => {
                let reply = self.ask(&key.to_openssh()?, "host").await?;
                ensure!(reply == "yes" || reply == "once", "Host key rejected");
                Ok(true)
            }
        }
    }
    async fn kex_done(
        &mut self,
        _: Option<&[u8]>,
        n: &russh::Names,
        session: &mut client::Session,
    ) -> Result<()> {
        use russh::cipher::{AES_128_GCM, AES_256_GCM, CHACHA20_POLY1305};
        let mac = match n.client_cipher {
            AES_128_GCM | AES_256_GCM | CHACHA20_POLY1305 => None,
            _ => Some(n.client_mac.as_ref()),
        };
        self.core()?.observe(
            self,
            json!({
                "server": String::from_utf8_lossy(session.remote_sshid()),
                "kex": n.kex.as_ref(), "hostKey": n.key.to_string(),
                "cipher": n.client_cipher.as_ref(), "mac": mac,
                "compression": format!("{:?}", n.client_compression)
            }),
        );
        Ok(())
    }
    async fn channel_close(
        &mut self,
        channel: russh::ChannelId,
        _: &mut client::Session,
    ) -> Result<()> {
        if let Ok(core) = self.core()
            && core.current(self)
        {
            core.terminals().channel_closed(&self.connection, channel);
        }
        Ok(())
    }
    async fn disconnected(&mut self, _: client::DisconnectReason<Self::Error>) -> Result<()> {
        self.closed.notify_one();
        Ok(())
    }
    async fn server_channel_open_agent_forward(
        &mut self,
        channel: russh::Channel<client::Msg>,
        reply: client::ChannelOpenHandle,
        _: &mut client::Session,
    ) -> Result<()> {
        if self.options.forward_agent == Some(true)
            && let Some(path) = self.options.agent.clone()
            && let Some(binding) = self.binding.get().cloned()
        {
            tokio::spawn(async move {
                if let Ok(mut agent) = AgentClient::connect_uds(path).await
                    && agent.bind_session(&binding, true).await.is_ok()
                {
                    reply.accept().await;
                    let _ = tokio::io::copy_bidirectional(
                        &mut channel.into_stream(),
                        &mut agent.into_inner(),
                    )
                    .await;
                }
            });
        }
        Ok(())
    }
}
