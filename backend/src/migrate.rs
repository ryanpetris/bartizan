use crate::config;
use anyhow::{Result, anyhow, bail, ensure};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

struct Write {
    before: Option<String>,
    after: String,
}

type Writes = IndexMap<PathBuf, Write>;

fn convert(
    writes: &mut Writes,
    path: &Path,
    transform: impl FnOnce(Value) -> Result<Option<String>>,
) -> Result<()> {
    let target = path
        .canonicalize()
        .map_err(|error| crate::files::fs_error(error, "realpath", path))?;
    let before = config::read(&target)?;
    let raw = config::parse(path, &before)?;
    let after = transform(raw).map_err(|_| anyhow!("{}: Invalid configuration", path.display()))?;
    if let Some(after) = after {
        config::writable(&target)?;
        writes.insert(
            target,
            Write {
                before: Some(before),
                after,
            },
        );
    }
    Ok(())
}

fn apply(writes: Writes) -> Result<()> {
    for (index, (path, change)) in writes.iter().enumerate() {
        if let Err(error) = config::write(path, &change.after, change.before.is_none()) {
            for (target, previous) in writes.iter().take(index) {
                if let Some(before) = &previous.before {
                    config::write(target, before, false)?;
                } else {
                    fs::remove_file(target)?;
                }
            }
            return Err(error);
        }
    }
    Ok(())
}

pub fn migrate(root: &Path, version: u64, marker: &str) -> Result<()> {
    let mut writes = Writes::new();
    let profiles = config::profile_paths(&root.join("profiles"))?;
    for path in &profiles {
        let name = path.file_name().unwrap().to_string_lossy();
        ensure!(
            config::valid_id(name.strip_suffix(".yaml").unwrap()),
            "{}: Invalid profile ID",
            path.display()
        );
    }
    let defaults = root.join("defaults.yaml");
    if version == 3 {
        if config::exists(&defaults)? {
            convert(&mut writes, &defaults, |raw| rename_trust(raw, true))?;
        }
        for file in profiles {
            convert(&mut writes, &file, |raw| rename_trust(raw, false))?;
        }
    } else {
        let mut shared = json!({});
        if config::exists(&defaults)? {
            convert(&mut writes, &defaults, |raw| {
                shared = connection(&raw, None)?;
                let defaults = config::validate_defaults(&shared)?;
                config::stringify(&defaults).map(Some)
            })?;
        }
        let settings = root.join("settings.yaml");
        if config::exists(&settings)? {
            convert(&mut writes, &settings, |raw| {
                preferences(&raw, &shared).map(Some)
            })?;
        } else if shared.get("terminal").is_some() || shared.get("remote_sessions").is_some() {
            let after = preferences(&json!({}), &shared)?;
            writes.insert(
                settings,
                Write {
                    before: None,
                    after,
                },
            );
        }
        for file in profiles {
            convert(&mut writes, &file, |raw| {
                let profile = connection(&raw, Some(&shared))?;
                config::stringify(&profile).map(Some)
            })?;
        }
    }
    // Commit the marker last, after every input has passed validation.
    convert(&mut writes, &root.join("config.yaml"), |raw| {
        ensure!(raw == json!({"version": version}), "Invalid version");
        Ok(Some(marker.to_owned()))
    })?;
    apply(writes)
}

fn rename_trust(mut raw: Value, defaults: bool) -> Result<Option<String>> {
    let fields = raw
        .as_object_mut()
        .ok_or_else(|| anyhow!("Expected an object"))?;
    // Only host_keys defined trust in version 3.
    let ignored = fields.shift_remove("trust");
    let keys = fields.shift_remove("host_keys");
    let rewrite = ignored.is_some() || keys.is_some();
    if let Some(keys) = keys {
        fields.insert("trust".to_owned(), keys);
    }
    fields.shift_remove("tabs");
    fields.shift_remove("default_tab");
    let checked = if defaults {
        config::validate_defaults(&raw)?
    } else {
        config::validate_profile(&raw)?
    };
    rewrite.then(|| config::stringify(&checked)).transpose()
}

fn copy_fields(raw: &Value, names: &[(&str, &str)]) -> Result<Value> {
    ensure!(raw.is_object(), "Expected an object");
    let mut out = json!({});
    for &(old, new) in names {
        if let Some(value) = raw.get(old) {
            ensure!(!value.is_null(), "Unexpected null");
            out[new] = value.clone();
        }
    }
    Ok(out)
}

fn connection(raw: &Value, defaults: Option<&Value>) -> Result<Value> {
    let mut out = copy_fields(
        raw,
        &[
            ("label", "name"),
            ("host", "host"),
            ("username", "user"),
            ("port", "port"),
            ("remote_sessions", "remote_sessions"),
        ],
    )?;
    if let Some(auth) = raw.get("auth") {
        let mut options = copy_fields(
            auth,
            &[("method", "method"), ("identity_files", "key_files")],
        )?;
        if let Some(agent) = auth.get("agent") {
            options["agent"] = match agent.as_str() {
                Some("SSH_AUTH_SOCK") => json!(true),
                Some("none") => json!(false),
                Some(_) => agent.clone(),
                None => bail!("Invalid agent"),
            };
        }
        for key in ["password", "passphrase"] {
            if let Some(secret) = auth.get(key) {
                options[key] = match secret["source"].as_str() {
                    Some("prompt") => json!("prompt"),
                    Some("file") => json!({"file": secret["path"]}),
                    Some("literal") => json!({"literal": secret["value"]}),
                    _ => bail!("Invalid credential"),
                };
            }
        }
        out["auth"] = options;
    }
    if let Some(keys) = raw.get("host_keys") {
        let mut trust = copy_fields(keys, &[("public_keys", "pinned")])?;
        if let Some(policy) = keys.get("policy") {
            trust["on_unknown"] = match policy.as_str() {
                Some("strict") => json!("reject"),
                Some("off") => json!("ignore"),
                Some("ask" | "accept-new") => policy.clone(),
                _ => bail!("Invalid policy"),
            };
        }
        out["trust"] = trust;
    }
    if let Some(terminal) = raw.get("terminal") {
        out["terminal"] = copy_fields(
            terminal,
            &[
                ("font", "font"),
                ("font_size", "font_size"),
                ("ligatures", "ligatures"),
                ("webgl", "webgl"),
                ("scrollback", "scrollback"),
            ],
        )?;
    }
    if let Some(ssh) = raw.get("ssh") {
        out["ssh"] = copy_fields(
            ssh,
            &[
                ("tcp_timeout", "tcp_timeout"),
                ("keepalive_interval", "keepalive_interval"),
                ("keepalive_max", "keepalive_max"),
                ("forward_agent", "forward_agent"),
                ("compression", "compression"),
            ],
        )?;
    }

    if let Some(defaults) = defaults {
        for field in ["host", "name"] {
            if out.get(field).is_none() && defaults.get(field).is_some() {
                out[field] = defaults[field].clone();
            }
        }
        if let Some(tags) = raw.get("tags") {
            out["tags"] = tags.clone();
        }
        config::validate_profile(&out)
    } else {
        config::validate_spec(&out)
    }
}

fn preferences(raw: &Value, defaults: &Value) -> Result<String> {
    let mut ui = copy_fields(
        raw,
        &[
            ("theme", "theme"),
            ("appearance", "color_mode"),
            ("interfaceFont", "font"),
        ],
    )?;
    if let Some(focus) = raw.get("alwaysShowFocusOutlines") {
        ui["focus_outlines"] = match focus.as_bool() {
            Some(true) => json!("always"),
            Some(false) => json!("auto"),
            None => bail!("Invalid focus setting"),
        };
    }
    let terminal = copy_fields(
        raw,
        &[
            ("terminalAppearance", "color_mode"),
            ("terminalFont", "font"),
            ("terminalFontSize", "font_size"),
            ("terminalLigatures", "ligatures"),
            ("terminalWebgl", "webgl"),
        ],
    )?;
    let mut out = copy_fields(raw, &[("remoteSessionIntegration", "remote_sessions")])?;
    if ui != json!({}) {
        out["ui"] = ui;
    }
    if terminal != json!({}) {
        out["terminal"] = terminal;
    }
    let mut settings = config::settings_file(&out)?;
    if let Some(overrides) = defaults.get("terminal").filter(|v| *v != &json!({})) {
        settings["terminal"] = config::merge(&settings["terminal"], overrides);
    }
    if let Some(value) = defaults.get("remote_sessions") {
        settings["remote_sessions"] = value.clone();
    }
    config::stringify(&config::settings_file(&settings)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::tests::KEY;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use tempfile::{TempDir, tempdir};

    fn directory(version: u64, files: &[(&str, &str)]) -> TempDir {
        let root = tempdir().unwrap();
        fs::write(
            root.path().join("config.yaml"),
            format!("version: {version}\n"),
        )
        .unwrap();
        for (name, source) in files {
            let path = root.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, source).unwrap();
        }
        root
    }

    fn text(root: &Path, name: &str) -> String {
        config::read(&root.join(name)).unwrap()
    }

    fn read(root: &Path, name: &str) -> Value {
        config::parse(&root.join(name), &text(root, name)).unwrap()
    }

    #[test]
    fn version_three_renames_host_keys_and_preserves_inheritance() {
        let settings = "terminal: {scrollback: 1200}\n";
        let inherited = "name: Inherited\n";
        let key = format!("{KEY} example comment");
        let dir = directory(
            3,
            &[
                ("settings.yaml", settings),
                ("profiles/inherited.yaml", inherited),
                (
                    "profiles/custom.yaml",
                    &json!({"tags":["work"], "host_keys":{"pinned":[key],"on_unknown":"ignore"}})
                        .to_string(),
                ),
                (
                    "profiles/reset.yaml",
                    "host_keys: {pinned: [], on_unknown: null}",
                ),
                (
                    "defaults.yaml",
                    &json!({"port":2222, "host_keys":{"on_unknown":"reject","pinned":[key]}})
                        .to_string(),
                ),
            ],
        );
        let root = dir.path();
        assert!(
            config::load(root, false)
                .unwrap_err()
                .to_string()
                .contains("unsupported version")
        );
        let (catalog, error) = config::load(root, true).unwrap();
        assert!(error.is_none());
        assert_eq!(text(root, "config.yaml"), "version: 4\n");
        assert_eq!(text(root, "settings.yaml"), settings);
        assert_eq!(text(root, "profiles/inherited.yaml"), inherited);
        assert_eq!(
            read(root, "defaults.yaml"),
            json!({"port":2222,"trust":{"on_unknown":"reject","pinned":[key]}})
        );
        assert_eq!(
            read(root, "profiles/custom.yaml"),
            json!({"tags":["work"],"trust":{"on_unknown":"ignore","pinned":[key]}})
        );
        assert!(text(root, "profiles/custom.yaml").contains(&key));
        assert_eq!(
            read(root, "profiles/reset.yaml"),
            json!({"trust":{"pinned":[],"on_unknown":null}})
        );
        let spec = catalog
            .resolve(Some("inherited"), &json!({"host":"example.invalid"}))
            .unwrap();
        assert_eq!(spec["trust"], json!({"on_unknown":"reject","pinned":[key]}));
        assert_eq!(config::load(root, false).unwrap().0, catalog);
    }

    #[test]
    fn version_three_discards_ignored_trust_and_leaves_invalid_settings_alone() {
        let dir = directory(
            3,
            &[
                (
                    "profiles/inherited.yaml",
                    "trust: {pinned: [], on_unknown: ignore}",
                ),
                (
                    "profiles/custom.yaml",
                    "host_keys: {on_unknown: reject}\ntrust: {on_unknown: ignore}",
                ),
                ("defaults.yaml", "trust: {on_unknown: ignore}"),
                ("settings.yaml", "terminal: {font_size: 40}"),
            ],
        );
        let root = dir.path();
        let (catalog, error) = config::load(root, true).unwrap();
        assert_eq!(text(root, "config.yaml"), "version: 4\n");
        assert_eq!(text(root, "settings.yaml"), "terminal: {font_size: 40}");
        assert!(error.unwrap().contains("settings.yaml"));
        assert_eq!(catalog.defaults, json!({}));
        let trust = |id| {
            catalog
                .resolve(Some(id), &json!({"host":"example.invalid"}))
                .unwrap()["trust"]
                .clone()
        };
        assert_eq!(trust("inherited"), json!({"on_unknown":"ask"}));
        assert_eq!(trust("custom"), json!({"on_unknown":"reject"}));
    }

    #[test]
    fn invalid_pins_or_credentials_leave_every_source_intact() {
        for (version, defaults, invalid) in [
            (
                3,
                "host_keys: {on_unknown: reject}",
                "host_keys: {pinned: [invalid]}",
            ),
            (
                2,
                "username: test\nremote_sessions: false",
                "auth: {password: {source: literal, value: [private]}}",
            ),
            (
                2,
                "username: test\nremote_sessions: false",
                "ssh: {forward_agent: null}",
            ),
        ] {
            let files = [
                ("profiles/first.yaml", "label: First"),
                ("profiles/invalid.yaml", invalid),
                ("defaults.yaml", defaults),
            ];
            let dir = directory(version, &files);
            let root = dir.path();
            let error = config::load(root, true).unwrap_err().to_string();
            assert!(error.contains("invalid.yaml: Invalid configuration"));
            assert!(!error.contains("private"));
            assert_eq!(text(root, "config.yaml"), format!("version: {version}\n"));
            for (name, source) in files {
                assert_eq!(text(root, name), source);
            }
            assert!(!root.join("settings.yaml").exists());
        }
    }

    #[test]
    fn version_two_preserves_effective_settings_paths_credentials_and_pins() {
        let defaults = json!({
            "host":"example.invalid", "username":"deploy","port":2222,"label":"Shared",
            "auth":{"agent":"SSH_AUTH_SOCK","identity_files":["keys/work"],
                "password":{"source":"literal","value":"private"},"passphrase":{"source":"file","path":"secret"}},
            "host_keys":{"policy":"strict","public_keys":[KEY]},"ssh":{"compression":true},
            "terminal":{"font":"Terminal","font_size":16,"scrollback":0,"webgl":false},"remote_sessions":false
        });
        let settings = json!({
            "theme":"tabs","interfaceFont":"","appearance":"light","alwaysShowFocusOutlines":true,
            "terminalAppearance":"match","terminalFontSize":11,"terminalWebgl":true,"terminalFont":"Mono",
            "terminalLigatures":false,"remoteSessionIntegration":true
        });
        let dir = directory(
            2,
            &[
                ("defaults.yaml", &defaults.to_string()),
                ("settings.yaml", &settings.to_string()),
                (
                    "profiles/work.yaml",
                    "# comment\ntags: [work]\nfuture: true\nauth: {agent: none, password: {source: prompt}}\n",
                ),
                (
                    "profiles/custom.yaml",
                    "label: Custom\nhost: other.invalid\nusername: other\nhost_keys: {policy: off, public_keys: []}\nterminal: {font_size: 19}",
                ),
            ],
        );
        let root = dir.path();
        let work = root.join("profiles/work.yaml");
        let alias = root.join("profiles/alias.yaml");
        fs::set_permissions(&work, fs::Permissions::from_mode(0o640)).unwrap();
        symlink("work.yaml", &alias).unwrap();
        assert!(config::load(root, false).is_err());
        let (catalog, error) = config::load(root, true).unwrap();
        assert!(error.is_none());
        assert_eq!(text(root, "config.yaml"), "version: 4\n");
        assert!(text(root, "defaults.yaml").contains(KEY));
        assert_eq!(
            read(root, "defaults.yaml"),
            json!({
                "user":"deploy","port":2222,
                "auth":{"agent":true,"key_files":["keys/work"],"password":{"literal":"private"},"passphrase":{"file":"secret"}},
                "trust":{"on_unknown":"reject","pinned":[KEY]},"ssh":{"compression":true}
            })
        );
        assert_eq!(
            catalog.settings,
            json!({
                "ui":{"theme":"tabs","font":"","color_mode":"light","focus_outlines":"always"},
                "terminal":{"color_mode":"match","font_size":16,"scrollback":0,"webgl":false,"font":"Terminal","ligatures":false},
                "remote_sessions":false
            })
        );
        assert_eq!(
            read(root, "profiles/work.yaml"),
            json!({"name":"Shared","host":"example.invalid","tags":["work"],"auth":{"agent":false,"password":"prompt"}})
        );
        assert!(!text(root, "profiles/work.yaml").contains("comment"));
        assert_eq!(
            fs::metadata(&work).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert!(alias.is_symlink());
        let work = catalog.resolve(Some("alias"), &json!({})).unwrap();
        assert_eq!(work["trust"], json!({"on_unknown":"reject","pinned":[KEY]}));
        assert_eq!(
            work["auth"]["passphrase"],
            json!({"file":root.join("secret")})
        );
        let custom = catalog.resolve(Some("custom"), &json!({})).unwrap();
        assert_eq!(custom["trust"], json!({"on_unknown":"ignore","pinned":[]}));
        assert_eq!(custom["name"], "Custom");
        assert_eq!(custom["host"], "other.invalid");
        assert_eq!(custom["user"], "other");
        assert_eq!(custom["terminal"]["font_size"], 19);
        assert_eq!(config::load(root, true).unwrap().0, catalog);
    }

    #[test]
    fn version_two_creates_settings_only_when_needed() {
        let dir = directory(2, &[("defaults.yaml", "remote_sessions: false\n")]);
        config::load(dir.path(), true).unwrap();
        assert_eq!(
            read(dir.path(), "settings.yaml"),
            json!({"remote_sessions":false})
        );
        let empty = directory(2, &[]);
        config::load(empty.path(), true).unwrap();
        for path in ["settings.yaml", "defaults.yaml", "profiles"] {
            assert!(!empty.path().join(path).exists());
        }
    }

    #[test]
    fn failed_profile_write_restores_sources_and_removes_new_settings() {
        let defaults = "# Shared\nusername: deploy\nremote_sessions: false\n";
        let dir = directory(
            2,
            &[
                ("defaults.yaml", defaults),
                ("profiles/work.yaml", "label: Work"),
            ],
        );
        let root = dir.path();
        let profiles = root.join("profiles");
        fs::set_permissions(&profiles, fs::Permissions::from_mode(0o500)).unwrap();
        if rustix::fs::access(&profiles, rustix::fs::Access::WRITE_OK).is_ok() {
            fs::set_permissions(&profiles, fs::Permissions::from_mode(0o700)).unwrap();
            return;
        }
        let result = config::load(root, true);
        fs::set_permissions(&profiles, fs::Permissions::from_mode(0o700)).unwrap();
        let error = result.unwrap_err();
        assert!(error.to_string().contains("EACCES"), "{error:?}");
        assert_eq!(text(root, "config.yaml"), "version: 2\n");
        assert_eq!(text(root, "defaults.yaml"), defaults);
        assert_eq!(text(root, "profiles/work.yaml"), "label: Work");
        assert!(!root.join("settings.yaml").exists());
    }
}
