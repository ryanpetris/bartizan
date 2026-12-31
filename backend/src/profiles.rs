use crate::config::{self, Catalog, exists};
use crate::files::fs_error;
use anyhow::{Context, Result, bail, ensure};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub struct Drafts(Mutex<HashMap<String, Draft>>);

struct Draft {
    token: String,
    saved: Option<Saved>,
    raw: Value,
}

struct Saved {
    id: String,
    target: PathBuf,
    source: String,
}

fn file(root: &Path, id: &str) -> PathBuf {
    root.join("profiles").join(format!("{id}.yaml"))
}

fn canonical(path: &Path) -> Result<PathBuf> {
    path.canonicalize()
        .map_err(|error| fs_error(error, "realpath", path))
}

impl Draft {
    fn open(catalog: &Catalog, id: Option<&str>) -> Result<Self> {
        let token = crate::id();
        let Some(id) = id else {
            return Ok(Self {
                token,
                saved: None,
                raw: json!({}),
            });
        };
        ensure!(
            catalog.profiles.iter().any(|p| p["id"] == id),
            "Unknown profile"
        );
        let path = file(&catalog.root, id);
        ensure!(exists(&path)?, "Profile no longer exists");
        let target = canonical(&path)?;
        let source = config::read(&target)?;
        let raw = config::validate_profile(&config::parse(&path, &source)?)?;
        Ok(Self {
            token,
            saved: Some(Saved {
                id: id.to_owned(),
                target,
                source,
            }),
            raw,
        })
    }

    fn public(&self, root: &Path) -> Result<Value> {
        let mut reply = json!({
            "token": self.token,
            "file": root.join("profiles"),
            "spec": config::redact(&config::validate_spec(&self.raw)?),
            "tags": self.raw.get("tags").cloned().unwrap_or_else(|| json!([])),
        });
        if let Some(saved) = &self.saved {
            reply["id"] = json!(saved.id);
            reply["file"] = json!(file(root, &saved.id));
        }
        Ok(reply)
    }

    fn save(
        &mut self,
        catalog: &mut Catalog,
        id: Option<&str>,
        raw: Value,
        connect: bool,
    ) -> Result<Value> {
        let existing = self.saved.as_ref().map(|s| s.id.as_str());
        let id = id.or(existing).context("Profile ID is required")?;
        ensure!(
            existing.is_none_or(|old| old == id),
            "Profile ID cannot be changed"
        );
        let path = file(&catalog.root, id);
        if self.saved.is_none() {
            ensure!(
                !catalog.profiles.iter().any(|p| p["id"] == id) && !exists(&path)?,
                "Profile ID already exists"
            );
        }

        let raw = config::validate_profile(&raw)?;
        let profile = config::profile(&catalog.root, id, &raw)?;
        if connect {
            catalog.resolve(None, &profile["spec"])?;
        }
        let source = config::stringify(&raw)?;
        config::require_version(&catalog.root)?;
        let target = if let Some(saved) = &self.saved {
            ensure!(
                exists(&path)?
                    && canonical(&path)? == saved.target
                    && config::read(&saved.target)? == saved.source,
                "Configuration changed on disk; reopen the profile"
            );
            config::write(&saved.target, &source, false)?;
            // Multiple profile names can point to the same YAML file.
            for entry in &mut catalog.profiles {
                let alias = entry["id"].as_str().unwrap();
                if alias == id
                    || file(&catalog.root, alias).canonicalize().ok().as_ref()
                        == Some(&saved.target)
                {
                    let mut updated = profile.clone();
                    updated["id"] = json!(alias);
                    *entry = updated;
                }
            }
            saved.target.clone()
        } else {
            let directory = catalog.root.join("profiles");
            fs::DirBuilder::new()
                .mode(0o700)
                .recursive(true)
                .create(&directory)
                .map_err(|error| fs_error(error, "mkdir", &directory))?;
            config::write(&path, &source, true)?;
            let target = canonical(&path)?;
            catalog.profiles.push(profile);
            target
        };
        let reply = json!({"profileId": id});
        self.saved = Some(Saved {
            id: id.to_owned(),
            target,
            source,
        });
        self.raw = raw;
        Ok(reply)
    }
}

const FIELDS: &[&str] = &[
    "host",
    "name",
    "user",
    "port",
    "auth.method",
    "auth.key_files",
    "auth.agent",
    "auth.password",
    "auth.passphrase",
    "trust.on_unknown",
    "trust.pinned",
    "remote_sessions",
    "terminal.font",
    "terminal.font_size",
    "terminal.ligatures",
    "terminal.webgl",
    "terminal.scrollback",
    "ssh.tcp_timeout",
    "ssh.keepalive_interval",
    "ssh.keepalive_max",
    "ssh.forward_agent",
    "ssh.compression",
];

// The editor names inherited values only where settings or defaults supply one.
pub(crate) fn configured_fields(catalog: &Catalog) -> Vec<&'static str> {
    FIELDS
        .iter()
        .copied()
        .filter(|path| {
            let supplied = |spec: &Value| match path.split_once('.') {
                Some((section, key)) => !spec[section][key].is_null(),
                None => !spec[*path].is_null(),
            };
            supplied(&catalog.defaults) || supplied(&catalog.settings)
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Changes<'a> {
    token: &'a str,
    values: Value,
    reset: Vec<&'a str>,
    tags: Option<Value>,
    id: Option<&'a str>,
    connect: Option<bool>,
}

impl Changes<'_> {
    fn apply(&self, original: &Value) -> Result<Value> {
        ensure!(self.reset.len() <= FIELDS.len(), "Invalid profile reset");
        let mut raw = original.clone();
        let fields = raw.as_object_mut().unwrap();
        for path in &self.reset {
            ensure!(FIELDS.contains(path), "Invalid profile reset");
            if let Some((section, key)) = path.split_once('.') {
                if let Some(object) = fields.get_mut(section).and_then(Value::as_object_mut) {
                    object.shift_remove(key);
                    if object.is_empty() {
                        fields.shift_remove(section);
                    }
                }
            } else {
                fields.shift_remove(*path);
            }
        }
        if let Some(tags) = &self.tags {
            raw["tags"] = config::validate_tags(tags)?;
        }
        Ok(config::merge(&raw, &config::validate_spec(&self.values)?))
    }
}

impl Drafts {
    pub fn release(&self, owner: &str) {
        self.0.lock().remove(owner);
    }

    pub fn request(
        &self,
        catalog: &mut Catalog,
        owner: &str,
        method: &str,
        args: &[Value],
    ) -> Result<Value> {
        if method == "settings" {
            save_settings(catalog, args.first().context("Invalid settings")?)?;
            return Ok(Value::Null);
        }
        let mut drafts = self.0.lock();
        if method == "profile-draft" {
            let id = args.first().map(<&str>::deserialize).transpose()?;
            ensure!(id != Some(""), "Invalid profile ID");
            drafts.remove(owner);
            let draft = Draft::open(catalog, id)?;
            let reply = draft.public(&catalog.root)?;
            drafts.insert(owner.to_owned(), draft);
            return Ok(reply);
        }
        let Some(input) = args.first() else {
            bail!("Invalid profile changes")
        };
        ensure!(input.is_object(), "Invalid profile changes");
        let changes = Changes::deserialize(input)?;
        ensure!(
            input.get("tags").is_none_or(|tags| !tags.is_null()),
            "Invalid profile tags"
        );
        if method == "profile-save" {
            ensure!(changes.connect.is_some(), "Invalid profile changes");
            if input.get("id").is_some() && !changes.id.is_some_and(config::valid_id) {
                return Err(crate::field("id", "Invalid profile ID"));
            }
        } else {
            ensure!(
                input.get("connect").is_none() && input.get("id").is_none(),
                "Invalid profile changes"
            );
        }
        let draft = drafts
            .get_mut(owner)
            .filter(|d| d.token == changes.token)
            .context("Profile draft expired; reopen the profile")?;
        let raw = changes.apply(&draft.raw)?;
        let connect = method == "profile-connect" || changes.connect == Some(true);
        ensure!(
            !connect || draft.saved.is_none(),
            "Save the profile before connecting"
        );
        match method {
            "profile-save" => draft.save(catalog, changes.id, raw, connect),
            "profile-connect" | "validate-profile" => {
                let profile = config::profile(&catalog.root, "", &raw)?;
                if connect {
                    return Ok(profile["spec"].clone());
                }
                catalog.resolve(None, &profile["spec"])?;
                Ok(Value::Null)
            }
            _ => bail!("Unknown method"),
        }
    }
}

pub fn save_host_key(catalog: &mut Catalog, profile: &str, spec: &Value, key: &str) -> Result<()> {
    let mut draft = Draft::open(catalog, Some(profile))?;
    let current = config::profile(&catalog.root, profile, &draft.raw)?;
    let current = catalog.resolve(None, &current["spec"])?;
    ensure!(
        crate::ssh_host(current["host"].as_str().unwrap()) == spec["host"]
            && current["port"] == spec["port"]
            && current["trust"]["on_unknown"] == spec["trust"]["on_unknown"]
            && current["trust"]["pinned"]
                .as_array()
                .is_none_or(Vec::is_empty),
        "Host or trust settings changed. Reload configuration and reconnect."
    );
    let raw = config::merge(&draft.raw, &json!({"trust": {"pinned": [key]}}));
    draft.save(catalog, None, raw, false)?;
    Ok(())
}

fn save_settings(catalog: &mut Catalog, patch: &Value) -> Result<()> {
    config::require_version(&catalog.root)?;
    let file = catalog.root.join("settings.yaml");
    let new = !exists(&file)?;
    let (target, current) = if new {
        (file, json!({}))
    } else {
        let target = canonical(&file)?;
        let current = config::load_file(&file, config::settings_file).unwrap_or_else(|error| {
            eprintln!("{error}");
            catalog.saved_settings.clone()
        });
        (target, current)
    };
    let saved = config::merge(&current, &config::validate_settings(patch)?);
    config::write(&target, &config::stringify(&saved)?, new)?;
    catalog.settings = config::merge(&config::default_settings(), &saved);
    catalog.saved_settings = saved;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use tempfile::{TempDir, tempdir};

    pub const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDAeZZudKN3+RS1T2D61gTsSEbIDUcgzclpVsShUh5V8";

    fn fixture(files: &[(&str, &str)]) -> TempDir {
        let root = tempdir().unwrap();
        fs::write(root.path().join("config.yaml"), "version: 4\n").unwrap();
        for (path, text) in files {
            let path = root.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        root
    }

    fn load(root: &TempDir) -> Catalog {
        config::load(root.path(), false).unwrap().0
    }

    fn read(path: &Path) -> Value {
        config::parse(path, &config::read(path).unwrap()).unwrap()
    }

    fn open(drafts: &Drafts, catalog: &mut Catalog, owner: &str, id: Option<&str>) -> Value {
        let args = id.map(|id| json!(id)).into_iter().collect::<Vec<_>>();
        drafts
            .request(catalog, owner, "profile-draft", &args)
            .unwrap()
    }

    fn save(
        drafts: &Drafts,
        catalog: &mut Catalog,
        owner: &str,
        draft: &Value,
        patch: Value,
    ) -> Result<Value> {
        let input = config::merge(
            &json!({"token": draft["token"], "reset": [], "values": {}, "connect": false}),
            &patch,
        );
        drafts.request(catalog, owner, "profile-save", &[input])
    }

    #[test]
    fn edits_preserve_secrets_paths_tabs_and_permissions() {
        let tabs = json!({
            "desktop": {"type":"vnc", "password":{"file":"desktop.secret"}, "view_only":true},
            "monitor": {"type":"terminal", "command":"private-command", "reconnect":"restart"},
            "editor": {"type":"application","builtin":"vscode"},
            "dashboard": {"type":"application","url":"https://example.invalid/"},
            "docs": {"type":"browser","url":"https://example.invalid/docs"}
        });
        let auth = json!({"key_files":["keys/key"],"password":{"literal":"private-password"}});
        let source = json!({"host":"example.invalid","port":22,"tags":[" Team "],"auth":auth,"tabs":tabs,"default_tab":"desktop"});
        let root = fixture(&[
            ("profiles/edit.yaml", &source.to_string()),
            ("profiles/other.yaml", "host: other.invalid\n"),
            ("defaults.yaml", "port: 2222"),
        ]);
        let path = file(root.path(), "edit");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let mut catalog = load(&root);
        let drafts = Drafts::default();
        let draft = open(&drafts, &mut catalog, "a", Some("edit"));
        assert!(!draft.to_string().contains("private-"));
        assert_eq!(draft["spec"]["auth"]["password"], json!({"literal":true}));
        assert_eq!(draft["spec"]["auth"]["key_files"], json!(["keys/key"]));
        assert!(draft["spec"].get("tabs").is_none());
        assert_eq!(draft["tags"], json!(["Team"]));
        save(
            &drafts,
            &mut catalog,
            "a",
            &draft,
            json!({"values":{"user":""},"reset":["port"]}),
        )
        .unwrap();
        let saved = read(&path);
        assert_eq!(saved["auth"], auth);
        assert_eq!(saved["tabs"], tabs);
        assert_eq!(saved["default_tab"], "desktop");
        assert_eq!(saved["tags"], json!(["Team"]));
        assert!(saved.get("port").is_none());
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert_eq!(
            config::read(&root.path().join("defaults.yaml")).unwrap(),
            "port: 2222"
        );
        assert_eq!(
            config::read(&file(root.path(), "other")).unwrap(),
            "host: other.invalid\n"
        );
        let spec = catalog.resolve(Some("edit"), &json!({})).unwrap();
        assert_eq!(spec["port"], 2222);
        assert_eq!(spec["user"], "");
        assert_eq!(
            spec["auth"]["key_files"],
            json!([root.path().join("keys/key")])
        );
        assert!(spec.get("tabs").is_none());
        assert_eq!(catalog.profiles, load(&root).profiles);
        save(
            &drafts,
            &mut catalog,
            "a",
            &draft,
            json!({"values":{"auth":{"password":"prompt"}},"tags":[]}),
        )
        .unwrap();
        assert_eq!(
            read(&path)["auth"],
            json!({"key_files":["keys/key"],"password":"prompt"})
        );
        assert_eq!(read(&path)["tags"], json!([]));
        let before = config::read(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
        if rustix::fs::access(&path, rustix::fs::Access::WRITE_OK).is_err() {
            let error = save(
                &drafts,
                &mut catalog,
                "a",
                &draft,
                json!({"values":{"name":"Read only"}}),
            )
            .unwrap_err();
            assert!(error.to_string().contains("EACCES"));
            assert_eq!(config::read(&path).unwrap(), before);
        }
    }

    #[test]
    fn creating_profiles_checks_identity_but_allows_incomplete_saves() {
        let root = fixture(&[]);
        let mut catalog = load(&root);
        let drafts = Drafts::default();
        let draft = open(&drafts, &mut catalog, "a", None);
        let path = file(root.path(), "new");
        for patch in [
            json!({}),
            json!({"id":"../new"}),
            json!({"id":"new","connect":true}),
        ] {
            assert!(save(&drafts, &mut catalog, "a", &draft, patch).is_err());
        }
        let invalid = json!([draft["token"], {}, [], [], "new", false]);
        assert!(
            drafts
                .request(&mut catalog, "a", "profile-save", &[invalid])
                .is_err()
        );
        assert!(!path.exists());
        assert_eq!(
            save(&drafts, &mut catalog, "a", &draft, json!({"id":"new"})).unwrap(),
            json!({"profileId":"new"})
        );
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(catalog.resolve(Some("new"), &json!({})).is_err());
        assert!(save(&drafts, &mut catalog, "a", &draft, json!({"id":"renamed"})).is_err());
        let other = open(&drafts, &mut catalog, "b", None);
        assert!(
            save(&drafts, &mut catalog, "b", &other, json!({"id":"new"}))
                .unwrap_err()
                .to_string()
                .contains("already exists")
        );
        save(
            &drafts,
            &mut catalog,
            "b",
            &other,
            json!({"id":"second","values":{"name":"Second"},"tags":["team"]}),
        )
        .unwrap();
        assert_eq!(catalog.profiles, load(&root).profiles);
        let external = "{}\n# external edit\n";
        fs::write(&path, external).unwrap();
        assert!(
            save(&drafts, &mut catalog, "a", &draft, json!({}))
                .unwrap_err()
                .to_string()
                .contains("changed on disk")
        );
        assert_eq!(config::read(&path).unwrap(), external);
    }

    #[test]
    fn saves_reject_noneditable_fields_and_recheck_the_configuration_version() {
        let source = "host: example.invalid\ntabs: {shell: {type: terminal}}\n";
        let root = fixture(&[("profiles/work.yaml", source)]);
        let path = file(root.path(), "work");
        let mut catalog = load(&root);
        let drafts = Drafts::default();
        let draft = open(&drafts, &mut catalog, "a", Some("work"));
        for patch in [
            json!({"reset":["tabs"]}),
            json!({"reset":["auth"]}),
            json!({"connect":true}),
            json!({"tags":null}),
            json!({"unknown":true}),
        ] {
            assert!(save(&drafts, &mut catalog, "a", &draft, patch).is_err());
        }
        fs::write(root.path().join("config.yaml"), "version: 3\n").unwrap();
        let patch = json!({"values":{"port":2222}});
        assert!(save(&drafts, &mut catalog, "a", &draft, patch).is_err());
        assert!(save_settings(&mut catalog, &json!({"remote_sessions":false})).is_err());
        assert_eq!(config::read(&path).unwrap(), source);
        assert!(!root.path().join("settings.yaml").exists());
    }

    #[test]
    fn unsaved_connections_locate_paths_and_drafts_belong_to_one_client() {
        let root = fixture(&[]);
        let mut catalog = load(&root);
        let drafts = Drafts::default();
        let draft = open(&drafts, &mut catalog, "a", None);
        let values = json!({"host":"example.invalid","auth":{"key_files":["key"]}});
        let args = [json!({"token":draft["token"],"values":values,"reset":[]})];
        drafts
            .request(&mut catalog, "a", "validate-profile", &args)
            .unwrap();
        assert!(
            drafts
                .request(&mut catalog, "b", "profile-connect", &args)
                .is_err()
        );
        fs::create_dir(root.path().join("profiles")).unwrap();
        let bad = file(root.path(), "bad");
        fs::write(&bad, "host: [").unwrap();
        let overrides = drafts
            .request(&mut catalog, "a", "profile-connect", &args)
            .unwrap();
        assert_eq!(
            overrides["auth"]["key_files"],
            json!([root.path().join("key")])
        );
        assert!(
            save(
                &drafts,
                &mut catalog,
                "a",
                &draft,
                json!({"id":"bad","values":values})
            )
            .is_err()
        );
        assert_eq!(config::read(&bad).unwrap(), "host: [");
        save(
            &drafts,
            &mut catalog,
            "a",
            &draft,
            json!({"id":"work","values":values,"connect":true}),
        )
        .unwrap();
        assert_eq!(catalog.profiles[0]["spec"], overrides);
        assert!(
            drafts
                .request(&mut catalog, "a", "profile-connect", &args)
                .is_err()
        );
        let fresh = open(&drafts, &mut catalog, "a", None);
        assert!(
            drafts
                .request(&mut catalog, "a", "validate-profile", &args)
                .is_err()
        );
        drafts.release("a");
        assert!(save(&drafts, &mut catalog, "a", &fresh, json!({"id":"other"})).is_err());
    }

    #[test]
    fn saving_through_a_symlink_refreshes_aliases_and_rejects_stale_drafts() {
        let root = fixture(&[("profiles/work.yaml", "host: example.invalid\n")]);
        let alias = file(root.path(), "alias");
        symlink("work.yaml", &alias).unwrap();
        let mut catalog = load(&root);
        let drafts = Drafts::default();
        let a = open(&drafts, &mut catalog, "a", Some("alias"));
        let b = open(&drafts, &mut catalog, "b", Some("work"));
        save(
            &drafts,
            &mut catalog,
            "a",
            &a,
            json!({"values":{"port":2222}}),
        )
        .unwrap();
        assert!(alias.is_symlink());
        assert_eq!(catalog.profiles, load(&root).profiles);
        assert_eq!(catalog.profiles[1]["spec"]["port"], 2222);
        assert!(save(&drafts, &mut catalog, "b", &b, json!({})).is_err());
        fs::copy(&alias, root.path().join("copy")).unwrap();
        fs::remove_file(&alias).unwrap();
        symlink("../copy", &alias).unwrap();
        assert!(save(&drafts, &mut catalog, "a", &a, json!({})).is_err());
    }

    #[test]
    fn explicit_null_resets_to_builtin_and_removing_the_field_restores_inheritance() {
        let root = fixture(&[
            (
                "profiles/work.yaml",
                "host: example.invalid\nauth: {password: {literal: private}}",
            ),
            ("defaults.yaml", "port: 2222\n"),
        ]);
        let mut catalog = load(&root);
        let drafts = Drafts::default();
        let draft = open(&drafts, &mut catalog, "a", Some("work"));
        save(
            &drafts,
            &mut catalog,
            "a",
            &draft,
            json!({"values":{"port":null,"auth":{"password":{"file":"password"}}}}),
        )
        .unwrap();
        let saved = load(&root);
        assert_eq!(
            saved.profiles[0]["spec"],
            json!({"host":"example.invalid","port":null,"auth":{"password":{"file":root.path().join("password")}}})
        );
        assert_eq!(saved.resolve(Some("work"), &json!({})).unwrap()["port"], 22);
        save(
            &drafts,
            &mut catalog,
            "a",
            &draft,
            json!({"reset":["port"]}),
        )
        .unwrap();
        assert_eq!(
            load(&root).resolve(Some("work"), &json!({})).unwrap()["port"],
            2222
        );
    }

    #[test]
    fn saves_write_only_schema_fields_in_order_and_accept_comments_only() {
        let root = fixture(&[
            (
                "profiles/edit.yaml",
                "tags: [ops]\nhost: example.invalid\nextra: 1\n",
            ),
            ("profiles/empty.yaml", "# template\n"),
            ("defaults.yaml", "# port: 2222\n"),
        ]);
        let mut catalog = load(&root);
        assert_eq!(catalog.defaults, json!({}));
        let drafts = Drafts::default();
        for id in [Some("edit"), None] {
            let draft = open(&drafts, &mut catalog, "a", id);
            let name = id.unwrap_or("new");
            let patch = json!({"id":name,"values":{"port":2222,"name":"Test","host":"example.invalid"},"tags":["ops"]});
            save(&drafts, &mut catalog, "a", &draft, patch).unwrap();
            let text = config::read(&file(root.path(), name)).unwrap();
            assert!(text.starts_with("name: Test\nhost: example.invalid\nport: 2222\ntags:\n"));
            assert_eq!(text.lines().last().unwrap().trim(), "- ops");
            assert!(!text.contains("extra"));
        }
        let draft = open(&drafts, &mut catalog, "a", Some("empty"));
        assert_eq!(draft["spec"], json!({}));
        save(
            &drafts,
            &mut catalog,
            "a",
            &draft,
            json!({"values":{"host":"example.invalid"}}),
        )
        .unwrap();
        assert_eq!(
            config::read(&file(root.path(), "empty")).unwrap(),
            "host: example.invalid\n"
        );
    }

    #[test]
    fn settings_and_profile_edits_remain_independent() {
        let root = fixture(&[
            ("profiles/first.yaml", "host: first.invalid"),
            ("profiles/second.yaml", "host: second.invalid"),
        ]);
        let mut catalog = load(&root);
        assert_eq!(catalog.settings, config::default_settings());
        let drafts = Drafts::default();
        let a = open(&drafts, &mut catalog, "a", Some("first"));
        let b = open(&drafts, &mut catalog, "b", Some("second"));
        let settings = json!({
            "ui":{"theme":"tabs","font":"","focus_outlines":"always","color_mode":"system"},
            "terminal":{"font":"DejaVu Sans Mono","font_size":18,"color_mode":"match","ligatures":false,"webgl":false},
            "remote_sessions":false
        });
        let path = root.path().join("settings.yaml");
        drafts
            .request(
                &mut catalog,
                "a",
                "settings",
                std::slice::from_ref(&settings),
            )
            .unwrap();
        assert_eq!(
            catalog.settings,
            config::merge(&config::default_settings(), &settings)
        );
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(save_settings(&mut catalog, &json!({"terminal":{"font_size":33}})).is_err());
        assert_eq!(read(&path), settings);
        let terminal = json!({"font":"","font_size":20,"ligatures":true,"webgl":true});
        save(
            &drafts,
            &mut catalog,
            "a",
            &a,
            json!({"values":{"port":2222,"remote_sessions":true,"terminal":terminal}}),
        )
        .unwrap();
        save(
            &drafts,
            &mut catalog,
            "b",
            &b,
            json!({"values":{"port":2200}}),
        )
        .unwrap();
        assert_eq!(catalog, load(&root));
        assert_eq!(catalog.profiles[0]["spec"]["terminal"], terminal);
        assert_eq!(catalog.profiles[1]["spec"]["port"], 2200);
        let patch = json!({"ui":{"color_mode":"light"}});
        save_settings(&mut catalog, &patch).unwrap();
        save(&drafts,&mut catalog,"a",&a,json!({"reset":["remote_sessions","terminal.font","terminal.font_size","terminal.ligatures","terminal.webgl"]})).unwrap();
        assert_eq!(catalog, load(&root));
        assert_eq!(
            catalog.profiles[0]["spec"],
            json!({"host":"first.invalid","port":2222})
        );
        assert_eq!(read(&path), config::merge(&settings, &patch));
        fs::write(&path, "invalid source").unwrap();
        let (mut startup, error) = config::load(root.path(), true).unwrap();
        assert!(error.is_some());
        save_settings(&mut startup, &patch).unwrap();
        assert_eq!(read(&path), patch);
    }

    #[test]
    fn settings_saves_merge_current_explicit_fields_and_preserve_symlinks() {
        let root = fixture(&[("target", "ui: {color_mode: dark} # theme\nfuture: true\n")]);
        let path = root.path().join("settings.yaml");
        symlink("target", &path).unwrap();
        let mut catalog = load(&root);
        fs::write(
            &path,
            "ui: {color_mode: light}\nfuture: true\nterminal: {font_size: 21}\n",
        )
        .unwrap();
        save_settings(&mut catalog, &json!({"terminal":{"ligatures":false}})).unwrap();
        assert!(path.is_symlink());
        assert_eq!(
            config::read(&path).unwrap(),
            "ui:\n  color_mode: light\nterminal:\n  font_size: 21\n  ligatures: false\n"
        );
        assert_eq!(catalog, load(&root));
        let font = "Example Font ".repeat(10);
        save_settings(&mut catalog, &json!({"terminal":{"font":font.trim()}})).unwrap();
        assert!(config::read(&path).unwrap().contains(font.trim()));
    }

    #[test]
    fn learning_a_key_pins_only_the_selected_profile() {
        let source = "# Profile\nhost: example.invalid\n";
        let root = fixture(&[
            ("profiles/first.yaml", source),
            ("profiles/second.yaml", source),
            ("defaults.yaml", "trust: {on_unknown: accept-new}"),
        ]);
        let mut catalog = load(&root);
        let spec = catalog.resolve(Some("first"), &json!({})).unwrap();
        save_host_key(&mut catalog, "first", &spec, KEY).unwrap();
        assert_eq!(catalog, load(&root));
        assert_eq!(
            catalog.resolve(Some("first"), &json!({})).unwrap()["trust"],
            json!({"on_unknown":"accept-new","pinned":[KEY]})
        );
        assert_eq!(
            catalog.resolve(Some("second"), &json!({})).unwrap()["trust"],
            json!({"on_unknown":"accept-new"})
        );
        assert_eq!(config::read(&file(root.path(), "second")).unwrap(), source);
    }

    #[test]
    fn pending_trust_rechecks_destination_policy_and_pins() {
        let host = "host: example.invalid\n";
        let root = fixture(&[("profiles/work.yaml", host)]);
        let path = file(root.path(), "work");
        let mut catalog = load(&root);
        let spec = catalog.resolve(Some("work"), &json!({})).unwrap();
        for text in [
            format!("{host}port: 2222"),
            "host: other.invalid".into(),
            format!("{host}trust: {{on_unknown: reject}}"),
            format!("{host}trust: {{pinned: [\"{KEY}\"]}}"),
        ] {
            fs::write(&path, &text).unwrap();
            assert!(
                save_host_key(&mut catalog, "work", &spec, KEY)
                    .unwrap_err()
                    .to_string()
                    .contains("changed")
            );
            assert_eq!(config::read(&path).unwrap(), text);
        }
        fs::write(&path, host).unwrap();
        let defaults = root.path().join("defaults.yaml");
        fs::write(&defaults, "port: 2222").unwrap();
        assert!(save_host_key(&mut load(&root), "work", &spec, KEY).is_err());
        fs::write(&defaults, "invalid: [").unwrap();
        save_host_key(&mut catalog, "work", &spec, KEY).unwrap();
        assert_eq!(read(&path)["trust"]["pinned"], json!([KEY]));
    }
}
