use crate::field;
use anyhow::{Result, ensure};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::net::Ipv6Addr;
use url::{Host, Url};

#[derive(Deserialize, Serialize)]
struct Spec {
    name: Option<String>,
    host: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    auth: Option<Auth>,
    trust: Option<Trust>,
    remote_sessions: Option<bool>,
    terminal: Option<Terminal>,
    ssh: Option<Ssh>,
}

#[derive(Deserialize, Serialize)]
struct Auth {
    method: Option<Method>,
    key_files: Option<Vec<String>>,
    agent: Option<Agent>,
    password: Option<Secret>,
    passphrase: Option<Secret>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Method {
    Auto,
    Agent,
    Key,
    Password,
    KeyboardInteractive,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum Agent {
    Enabled(bool),
    Path(String),
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum Secret {
    Prompt(String),
    Source {
        literal: Option<String>,
        file: Option<String>,
    },
}

#[derive(Deserialize, Serialize)]
struct Trust {
    on_unknown: Option<Policy>,
    pinned: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Policy {
    Ask,
    Reject,
    AcceptNew,
    Ignore,
}

#[derive(Deserialize, Serialize)]
struct Ssh {
    tcp_timeout: Option<u64>,
    keepalive_interval: Option<u64>,
    keepalive_max: Option<u64>,
    forward_agent: Option<bool>,
    compression: Option<bool>,
}

#[derive(Deserialize, Serialize)]
struct Terminal {
    font: Option<String>,
    font_size: Option<u8>,
    ligatures: Option<bool>,
    webgl: Option<bool>,
    scrollback: Option<u32>,
}

#[derive(Deserialize, Serialize)]
struct Settings {
    ui: Option<Ui>,
    terminal: Option<TerminalSettings>,
    remote_sessions: Option<bool>,
}

#[derive(Deserialize, Serialize)]
struct Ui {
    theme: Option<Theme>,
    color_mode: Option<Appearance>,
    font: Option<String>,
    focus_outlines: Option<Focus>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Theme {
    Rail,
    Tabs,
    Console,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Appearance {
    Dark,
    Light,
    System,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Focus {
    Auto,
    Always,
}

#[derive(Deserialize, Serialize)]
struct TerminalSettings {
    color_mode: Option<TerminalAppearance>,
    #[serde(flatten)]
    fields: Terminal,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum TerminalAppearance {
    Match,
    Light,
    Dark,
}

#[derive(Deserialize, Serialize)]
struct ProfileFields {
    tags: Option<Vec<String>>,
    tabs: Option<IndexMap<String, SavedTab>>,
    default_tab: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum SavedTab {
    Files {
        name: Option<String>,
        directory: Option<String>,
    },
    Terminal {
        name: Option<String>,
        directory: Option<String>,
        command: Option<String>,
        reconnect: Option<Reconnect>,
    },
    Vnc {
        name: Option<String>,
        host: Option<String>,
        port: Option<u16>,
        username: Option<String>,
        password: Option<Secret>,
        scaling: Option<Scaling>,
        zoom: Option<u16>,
        view_only: Option<bool>,
        quality: Option<u8>,
        compression: Option<u8>,
        dot_cursor: Option<bool>,
    },
    Browser {
        name: Option<String>,
        url: String,
    },
    Application {
        name: Option<String>,
        url: Option<String>,
        builtin: Option<Builtin>,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Reconnect {
    Manual,
    Restart,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Scaling {
    Fit,
    Resize,
    Zoom,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Builtin {
    Vscode,
    T3,
}

fn schema<T: DeserializeOwned + Serialize>(raw: &Value) -> Result<Value> {
    ensure!(raw.is_object(), "Invalid configuration");
    let typed: T = serde_path_to_error::deserialize(raw).map_err(|error| {
        let path = error.path().to_string();
        let path = path.split('[').next().unwrap();
        let message = match path.strip_prefix("ssh.") {
            Some(key @ ("tcp_timeout" | "keepalive_interval" | "keepalive_max"))
                if raw["ssh"][key].is_string() =>
            {
                "Invalid input: expected number, received string"
            }
            _ => "Invalid input",
        };
        field(path, message)
    })?;
    Ok(serde_json::to_value(typed)?)
}

// Serde's Option represents both omitted fields and explicit nulls. Only fields
// present in the source belong in a patch, and only spec overrides allow resets.
fn supplied(raw: &Value, output: &mut Value, nullable: bool, strict: bool) -> Result<()> {
    let source = raw
        .as_object()
        .ok_or_else(|| field("", "Expected an object"))?;
    let fields = output.as_object_mut().unwrap();
    if strict && source.keys().any(|key| !fields.contains_key(key)) {
        return Err(field("", "Unrecognized setting"));
    }
    fields.retain(|key, _| source.contains_key(key));
    for (key, value) in fields {
        // Serde also accepts unit variants as maps, e.g. {ignore: null}.
        if (!nullable && value.is_null()) || (value.is_string() && !source[key].is_string()) {
            return Err(field(key, "Invalid input"));
        }
    }
    Ok(())
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id != "__proto__"
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn normalize_host(input: &str) -> Option<&str> {
    let bracketed = input.starts_with('[') || input.ends_with(']');
    let host = if bracketed {
        input.strip_prefix('[')?.strip_suffix(']')?
    } else {
        input
    };
    if host.contains(':') {
        let address = match host.split_once('%') {
            None => host,
            Some((address, scope))
                if !scope.is_empty()
                    && scope
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')) =>
            {
                address
            }
            _ => return None,
        };
        address.parse::<Ipv6Addr>().ok()?;
        return Some(host);
    }
    if bracketed
        || host
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "/\\?#@%[]".contains(c))
    {
        return None;
    }
    let ascii = Host::parse(host).ok()?.to_string();
    if ascii.bytes().all(|b| b.is_ascii_digit() || b == b'.') && ascii != host {
        return None;
    }
    let name = ascii.strip_suffix('.').unwrap_or(&ascii);
    let valid = name.len() <= 253
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        });
    valid.then_some(host)
}

fn text(path: &str, value: &str) -> Result<()> {
    if value.bytes().any(|b| b.is_ascii_control()) {
        return Err(field(path, "Control characters are not allowed"));
    }
    Ok(())
}

fn name(path: &str, value: &str) -> Result<()> {
    text(path, value)?;
    if value.is_empty() {
        return Err(field(
            path,
            "Too small: expected string to have >=1 characters",
        ));
    }
    Ok(())
}

fn literal_path(path: &str, value: &str) -> Result<()> {
    name(path, value)?;
    if value.starts_with('$') || value.contains("${") {
        return Err(field(path, "Use a literal path"));
    }
    Ok(())
}

fn secret(path: &str, source: &Value, value: &mut Value) -> Result<()> {
    if value == "prompt" || value.is_null() {
        return Ok(());
    }
    if !value.is_object() || source.get("file").is_some() == source.get("literal").is_some() {
        return Err(field(path, "Invalid input"));
    }
    supplied(source, value, false, false)?;
    if let Some(file) = value["file"].as_str() {
        literal_path(path, file)?;
    }
    if value["literal"]
        .as_str()
        .is_some_and(|s| s.contains(['\0', '\r', '\n']))
    {
        return Err(field(path, "Credential must be a single line"));
    }
    Ok(())
}

pub fn key_material(value: &str) -> String {
    value
        .trim()
        .split_ascii_whitespace()
        .take(2)
        .collect::<Vec<_>>()
        .join(" ")
}

fn destination(value: &mut Value) -> Result<()> {
    if let Some(label) = value["name"].as_str() {
        name("name", label)?;
    }
    if let Some(host) = value["host"].as_str() {
        name("host", host)?;
        value["host"] = json!(normalize_host(host).ok_or_else(|| field("host", "Invalid host"))?);
    }
    if value["port"] == 0 {
        return Err(field("port", "Too small: expected number to be >=1"));
    }
    Ok(())
}

fn font(value: &mut Value, path: &str) -> Result<()> {
    if let Some(family) = value["font"].as_str() {
        if family.encode_utf16().count() > 256 {
            return Err(field(
                path,
                "Too big: expected string to have <=256 characters",
            ));
        }
        if family.chars().any(char::is_control) {
            return Err(field(path, "Invalid font family"));
        }
        value["font"] = json!(family.trim());
    }
    Ok(())
}

fn terminal(value: &mut Value) -> Result<()> {
    font(value, "terminal.font")?;
    if let Some(size) = value["font_size"].as_u64() {
        if size < 8 {
            return Err(field(
                "terminal.font_size",
                "Too small: expected number to be >=8",
            ));
        }
        if size > 32 {
            return Err(field(
                "terminal.font_size",
                "Too big: expected number to be <=32",
            ));
        }
    }
    if value["scrollback"].as_u64().is_some_and(|n| n > 100000) {
        return Err(field(
            "terminal.scrollback",
            "Too big: expected number to be <=100000",
        ));
    }
    Ok(())
}

pub fn validate_spec(raw: &Value) -> Result<Value> {
    let mut spec = schema::<Spec>(raw)?;
    supplied(raw, &mut spec, true, false)?;
    for key in ["name", "host", "auth", "trust", "terminal", "ssh"] {
        if spec.get(key).is_some_and(Value::is_null) {
            return Err(field(key, "Invalid input"));
        }
    }
    for key in ["auth", "trust", "terminal", "ssh"] {
        if let Some(section) = spec.get_mut(key) {
            supplied(&raw[key], section, true, false)?;
        }
    }
    destination(&mut spec)?;
    if let Some(user) = spec["user"].as_str() {
        text("user", user)?;
        if user.starts_with('-') || user.chars().any(char::is_control) {
            return Err(field("user", "Invalid username"));
        }
    }
    if let Some(auth) = spec.get_mut("auth") {
        if let Some(files) = auth["key_files"].as_array() {
            for file in files {
                literal_path("auth.key_files", file.as_str().unwrap())?;
            }
        }
        if let Some(agent) = auth["agent"].as_str() {
            literal_path("auth.agent", agent)?;
        }
        for key in ["password", "passphrase"] {
            if let Some(value) = auth.get_mut(key) {
                secret(&format!("auth.{key}"), &raw["auth"][key], value)?;
            }
        }
    }
    if let Some(keys) = spec["trust"]["pinned"].as_array() {
        for key in keys {
            let key = key.as_str().unwrap();
            if key.bytes().any(|b| b.is_ascii_control() && b != b'\t')
                || russh::keys::PublicKey::from_openssh(&key_material(key)).is_err()
            {
                return Err(field("trust.pinned", "Expected a plain OpenSSH public key"));
            }
        }
    }
    if let Some(section) = spec.get_mut("terminal") {
        terminal(section)?;
    }
    for key in ["tcp_timeout", "keepalive_interval", "keepalive_max"] {
        if let Some(value) = spec["ssh"][key].as_u64() {
            let path = format!("ssh.{key}");
            if value == 0 && key != "keepalive_max" {
                return Err(field(&path, "Too small: expected number to be >0"));
            }
            if value > 9_007_199_254_740_991 {
                return Err(field(
                    &path,
                    "Too big: expected int to be <=9007199254740991",
                ));
            }
        }
    }
    Ok(spec)
}

pub fn validate_defaults(raw: &Value) -> Result<Value> {
    let mut defaults = raw.clone();
    if let Some(fields) = defaults.as_object_mut() {
        for key in ["name", "host", "terminal", "remote_sessions"] {
            fields.shift_remove(key);
        }
    }
    validate_spec(&defaults)
}

fn settings(raw: &Value, strict: bool) -> Result<Value> {
    let mut out = schema::<Settings>(raw)?;
    supplied(raw, &mut out, false, strict)?;
    for key in ["ui", "terminal"] {
        if let Some(section) = out.get_mut(key) {
            supplied(&raw[key], section, false, strict)?;
            if key == "ui" {
                font(section, "ui.font")?;
            } else {
                terminal(section)?;
            }
        }
    }
    Ok(out)
}

pub fn settings_file(raw: &Value) -> Result<Value> {
    settings(raw, false)
}

pub fn validate_settings(raw: &Value) -> Result<Value> {
    settings(raw, true)
}

pub fn validate_tags(raw: &Value) -> Result<Value> {
    let tags: Vec<&str> =
        Deserialize::deserialize(raw).map_err(|_| field("tags", "Invalid input"))?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for tag in tags {
        if tag.chars().any(char::is_control) {
            return Err(field("tags", "Control characters are not allowed"));
        }
        let tag = tag.trim();
        name("tags", tag)?;
        if seen.insert(tag.to_lowercase()) {
            out.push(tag);
        }
    }
    Ok(json!(out))
}

fn validate_tab(raw: &Value, tab: &mut Value) -> Result<()> {
    supplied(raw, tab, false, false)?;
    destination(tab)?;
    if let Some(directory) = tab["directory"].as_str() {
        literal_path("directory", directory)?;
    }
    if let Some(command) = tab["command"].as_str() {
        ensure!(
            !command.is_empty() && !command.contains('\0'),
            "Invalid command"
        );
    }
    if let Some(username) = tab["username"].as_str() {
        text("username", username)?;
    }
    if let Some(value) = tab.get_mut("password") {
        secret("password", &raw["password"], value)?;
    }
    for (key, range) in [
        ("zoom", 10..=500),
        ("quality", 0..=9),
        ("compression", 0..=9),
    ] {
        if let Some(n) = tab[key].as_u64() {
            ensure!(range.contains(&n), "Invalid {key}");
        }
    }
    if let Some(value) = tab["url"].as_str() {
        name("url", value)?;
        let valid = value.split_once("://").is_some_and(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        }) && Url::parse(value)
            .is_ok_and(|url| url.username().is_empty() && url.password().is_none());
        ensure!(valid, "Invalid URL");
    }
    if tab["type"] == "application" {
        ensure!(
            tab["url"].is_null() != tab["builtin"].is_null(),
            "Choose either a URL or a built-in application"
        );
    }
    Ok(())
}

pub fn validate_profile(raw: &Value) -> Result<Value> {
    let mut spec = validate_spec(raw)?;
    let mut extra = schema::<ProfileFields>(raw)?;
    supplied(raw, &mut extra, false, false)?;
    if let Some(tags) = extra.get_mut("tags") {
        *tags = validate_tags(tags)?;
    }
    if let Some(Value::Object(tabs)) = extra.get_mut("tabs") {
        for (id, tab) in tabs {
            ensure!(valid_id(id), "Invalid profile ID");
            validate_tab(&raw["tabs"][id], tab)?;
        }
    }
    if let Some(key) = extra["default_tab"].as_str()
        && (!valid_id(key) || extra["tabs"].get(key).is_none())
    {
        return Err(field("default_tab", "Unknown saved tab"));
    }
    spec.as_object_mut()
        .unwrap()
        .append(extra.as_object_mut().unwrap());
    Ok(spec)
}
