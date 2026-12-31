mod io;
mod schema;
#[cfg(test)]
mod tests;

pub use io::*;
pub use schema::*;

use crate::files::fs_error;
use anyhow::{Result, anyhow, ensure};
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Component, Path, PathBuf};

const VERSION: u64 = 4;

#[derive(Clone, Debug, PartialEq)]
pub struct Catalog {
    pub root: PathBuf,
    pub settings: Value,
    pub saved_settings: Value,
    pub profiles: Vec<Value>,
    pub defaults: Value,
}

pub fn default_settings() -> Value {
    json!({
        "ui": {"theme":"rail", "color_mode":"system", "font":"Inter", "focus_outlines":"auto"},
        "terminal": {"color_mode":"dark", "font":"JetBrains Mono", "font_size":13, "ligatures":true, "webgl":true, "scrollback":5000},
        "remote_sessions":true
    })
}

fn connection_defaults(settings: &Value) -> Value {
    let mut terminal = settings["terminal"].clone();
    terminal.as_object_mut().unwrap().shift_remove("color_mode");
    json!({"terminal":terminal, "remote_sessions":settings["remote_sessions"]})
}

fn builtins() -> Value {
    merge(
        &json!({
            "port":22,
            "auth":{"method":"auto","key_files":[],"agent":true,"password":"prompt","passphrase":"prompt"},
            "trust":{"on_unknown":"ask"},
            "ssh":{"tcp_timeout":15,"keepalive_interval":30,"keepalive_max":3,"forward_agent":false}
        }),
        &connection_defaults(&default_settings()),
    )
}

pub fn merge(base: &Value, patch: &Value) -> Value {
    let mut result = base.clone();
    apply(&mut result, patch, None);
    result
}

// Preserve explicit nulls on disk. Resolve them only when building a connection.
fn apply(result: &mut Value, patch: &Value, reset: Option<&Value>) {
    let Some(fields) = patch.as_object() else {
        return;
    };
    for (key, value) in fields {
        if value.is_null()
            && let Some(defaults) = reset
        {
            if let Some(default) = defaults.get(key) {
                result[key] = default.clone();
            } else {
                result.as_object_mut().unwrap().shift_remove(key);
            }
        } else if value.is_object() && !matches!(key.as_str(), "password" | "passphrase") {
            if !result[key].is_object() {
                result[key] = json!({});
            }
            apply(&mut result[key], value, reset.and_then(|r| r.get(key)));
        } else {
            result[key] = value.clone();
        }
    }
}

fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        if component == Component::ParentDir {
            result.pop();
        } else {
            result.push(component);
        }
    }
    result
}

fn expand(root: &Path, value: &mut Value) -> Result<()> {
    if let Some(path) = value.as_str() {
        let path = if path == "~" || path.starts_with("~/") {
            dirs::home_dir()
                .ok_or_else(|| anyhow!("Home directory not found"))?
                .join(path.strip_prefix("~/").unwrap_or(""))
        } else {
            root.join(path)
        };
        *value = json!(normalize(&path));
    }
    Ok(())
}

fn locate(root: &Path, spec: &mut Value) -> Result<()> {
    if let Some(auth) = spec.get_mut("auth") {
        if let Some(keys) = auth.get_mut("key_files").and_then(Value::as_array_mut) {
            for path in keys {
                expand(root, path)?;
            }
        }
        for path in ["/agent", "/password/file", "/passphrase/file"] {
            if let Some(value) = auth.pointer_mut(path) {
                expand(root, value)?;
            }
        }
    }
    Ok(())
}

pub fn profile(root: &Path, id: &str, raw: &Value) -> Result<Value> {
    let mut spec = validate_profile(raw)?;
    let fields = spec.as_object_mut().unwrap();
    let tags = fields.shift_remove("tags").unwrap_or_else(|| json!([]));
    let tabs = fields.shift_remove("tabs");
    let default_tab = fields.shift_remove("default_tab");
    locate(root, &mut spec)?;
    let mut profile = json!({"id":id, "tags":tags, "spec":spec});
    if let Some(Value::Object(mut tabs)) = tabs {
        for tab in tabs.values_mut() {
            if let Some(path) = tab.pointer_mut("/password/file") {
                expand(root, path)?;
            }
        }
        profile["tabs"] = Value::Object(tabs);
    }
    if let Some(key) = default_tab {
        profile["default_tab"] = key;
    }
    Ok(profile)
}

pub fn redact(spec: &Value) -> Value {
    let mut visible = spec.clone();
    for path in ["/auth/password/literal", "/auth/passphrase/literal"] {
        if let Some(value) = visible.pointer_mut(path) {
            *value = json!(true);
        }
    }
    visible
}

pub fn tab_available(tab: &Value, desktop: bool) -> bool {
    !tab.is_null() && (desktop || matches!(tab["type"].as_str(), Some("terminal" | "files")))
}

fn public_profile(profile: &Value, desktop: bool, defaults: &Value, builtins: &Value) -> Value {
    let endpoint = |key: &str| match profile["spec"].get(key) {
        None => &defaults[key],
        Some(Value::Null) => &builtins[key],
        Some(value) => value,
    };
    let mut summary = json!({
        "id": profile["id"], "tags": profile["tags"], "spec": redact(&profile["spec"]),
        "endpoint": {"user": endpoint("user"), "port": endpoint("port")}
    });
    let Some(tabs) = profile["tabs"].as_object() else {
        return summary;
    };
    let mut available = Vec::new();
    for (id, tab) in tabs {
        if !tab_available(tab, desktop) {
            continue;
        }
        let mut item = json!({
            "id": id, "name": tab["name"].as_str().unwrap_or(id), "type": tab["type"]
        });
        if let Some(builtin) = tab.get("builtin") {
            item["builtin"] = builtin.clone();
        }
        available.push(item);
        if profile["default_tab"] == id.as_str() {
            summary["default_tab"] = json!(id);
        }
    }
    summary["tabs"] = Value::Array(available);
    summary
}

impl Catalog {
    fn inherited(&self, builtins: &Value) -> Value {
        let mut spec = builtins.clone();
        apply(&mut spec, &self.defaults, Some(builtins));
        apply(
            &mut spec,
            &connection_defaults(&self.settings),
            Some(builtins),
        );
        spec
    }

    pub fn public(&self, desktop: bool) -> Value {
        let builtins = builtins();
        let defaults = self.inherited(&builtins);
        let profiles: Vec<_> = self
            .profiles
            .iter()
            .map(|p| public_profile(p, desktop, &defaults, &builtins))
            .collect();
        json!({
            "file": self.root.join("settings.yaml"), "settings": self.settings,
            "defaults": redact(&defaults), "builtins": builtins, "profiles": profiles,
            "configured": crate::profiles::configured_fields(self)
        })
    }

    pub fn settings_for(&self, profile: Option<&str>, overrides: &Value) -> Value {
        let defaults = builtins();
        let mut spec = self.inherited(&defaults);
        if let Some(saved) = self.profiles.iter().find(|p| p["id"].as_str() == profile) {
            apply(&mut spec, &saved["spec"], Some(&defaults));
        }
        apply(&mut spec, overrides, Some(&defaults));
        spec
    }

    pub fn resolve(&self, profile: Option<&str>, overrides: &Value) -> Result<Value> {
        if let Some(id) = profile {
            ensure!(
                self.profiles.iter().any(|p| p["id"] == id),
                "Unknown profile"
            );
        }
        let spec = self.settings_for(profile, overrides);
        if spec["host"].as_str().is_none_or(str::is_empty) {
            return Err(crate::field("host", "Host is required"));
        }
        let auth = &spec["auth"];
        if auth["method"] == "agent" && auth["agent"] == false {
            return Err(crate::field(
                "auth.agent",
                "Agent authentication requires an agent",
            ));
        }
        if auth["method"] == "key" && auth["key_files"].as_array().is_none_or(Vec::is_empty) {
            return Err(crate::field("auth.key_files", "Select an identity file"));
        }
        Ok(spec)
    }
}

fn version(root: &Path, startup: bool) -> Result<u64> {
    let path = root.join("config.yaml");
    let config = parse(&path, &read(&path)?)?;
    let version = config["version"].as_u64();
    ensure!(
        config.as_object().is_some_and(|map| map.len() == 1)
            && (version == Some(VERSION) || startup && matches!(version, Some(2 | 3))),
        "{}: Invalid configuration or unsupported version",
        path.display()
    );
    Ok(version.unwrap())
}

pub fn require_version(root: &Path) -> Result<()> {
    version(root, false).map(drop)
}

fn initialize(root: &Path, marker: &str) -> Result<u64> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(root)
        .map_err(|e| fs_error(e, "mkdir", root))?;
    let file = root.join("config.yaml");
    if !exists(&file)? {
        write(&file, marker, true)?;
    }
    version(root, true)
}

pub(crate) fn load_file(
    path: &Path,
    validate: impl FnOnce(&Value) -> Result<Value>,
) -> Result<Value> {
    let raw = parse(path, &read(path)?)?;
    validate(&raw).map_err(|_| anyhow!("{}: Invalid configuration", path.display()))
}

pub(crate) fn profile_paths(directory: &Path) -> Result<Vec<PathBuf>> {
    if !exists(directory)? {
        return Ok(Vec::new());
    }
    let error = |e| fs_error(e, "scandir", directory);
    let mut paths = Vec::new();
    for entry in fs::read_dir(directory).map_err(error)? {
        let entry = entry.map_err(error)?;
        if entry.file_name().to_string_lossy().ends_with(".yaml")
            && !entry.file_type().map_err(error)?.is_dir()
        {
            paths.push(entry.path());
        }
    }
    paths.sort();
    Ok(paths)
}

pub fn load(root: &Path, startup: bool) -> Result<(Catalog, Option<String>)> {
    let root = normalize(&std::path::absolute(root)?);
    let mut errors = Vec::new();
    let mut report = |error: anyhow::Error| -> Result<()> {
        if !startup {
            return Err(error);
        }
        errors.push(error.to_string());
        Ok(())
    };
    if startup {
        let marker = format!("version: {VERSION}\n");
        match initialize(&root, &marker) {
            Ok(v) if v != VERSION => crate::migrate::migrate(&root, v, &marker)?,
            Ok(_) => (),
            Err(e) => report(e)?,
        }
    } else {
        require_version(&root)?;
    }

    let mut optional = |file: &str, validate: fn(&Value) -> Result<Value>| -> Result<Value> {
        let path = root.join(file);
        match exists(&path).and_then(|found| {
            if found {
                load_file(&path, validate)
            } else {
                Ok(json!({}))
            }
        }) {
            Ok(data) => Ok(data),
            Err(e) => {
                report(e)?;
                Ok(json!({}))
            }
        }
    };
    let saved_settings = optional("settings.yaml", settings_file)?;
    let settings = merge(&default_settings(), &saved_settings);
    let mut defaults = optional("defaults.yaml", validate_defaults)?;
    locate(&root, &mut defaults)?;
    let mut profiles = Vec::new();
    match profile_paths(&root.join("profiles")) {
        Err(e) => report(e)?,
        Ok(paths) => {
            for path in paths {
                let name = path.file_name().unwrap().to_string_lossy();
                let id = name.strip_suffix(".yaml").unwrap();
                if !valid_id(id) {
                    report(anyhow!("{}: Invalid profile ID", path.display()))?;
                    continue;
                }
                match load_file(&path, |raw| profile(&root, id, raw)) {
                    Ok(data) => profiles.push(data),
                    Err(e) => report(e)?,
                }
            }
        }
    }
    // The launcher sorts ASCII IDs case-insensitively with lowercase first on ties.
    profiles.sort_by_cached_key(|p| {
        let id = p["id"].as_str().unwrap();
        (
            id.to_ascii_lowercase().replace('_', " "),
            std::cmp::Reverse(id.to_owned()),
        )
    });
    let error = (!errors.is_empty()).then(|| errors.join("\n"));
    Ok((
        Catalog {
            root,
            settings,
            saved_settings,
            defaults,
            profiles,
        },
        error,
    ))
}
