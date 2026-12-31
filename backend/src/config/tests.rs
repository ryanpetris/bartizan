use super::*;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
use tempfile::{TempDir, tempdir};

fn configuration(files: &[(&str, &str)]) -> TempDir {
    let dir = tempdir().unwrap();
    fs::create_dir(dir.path().join("profiles")).unwrap();
    fs::write(dir.path().join("config.yaml"), "version: 4\n").unwrap();
    for (file, source) in files {
        fs::write(dir.path().join(file), source).unwrap();
    }
    dir
}

#[test]
fn first_launch_creates_a_private_marker_and_preserves_existing_files() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("nested");
    let file = root.join("config.yaml");
    let (catalog, error) = load(&root, true).unwrap();
    assert_eq!(error, None);
    assert!(catalog.profiles.is_empty());
    assert_eq!(catalog.settings, default_settings());
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    assert_eq!(read(&file).unwrap(), "version: 4\n");
    for (path, mode) in [(&root, 0o700), (&file, 0o600)] {
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            mode
        );
    }
    for text in ["invalid input", "version: 4\nunknown: true", "version: 99"] {
        fs::write(&file, text).unwrap();
        assert!(
            load(&root, true)
                .unwrap()
                .1
                .unwrap()
                .contains("unsupported version")
        );
        assert!(load(&root, false).is_err());
        assert!(write(&file, "replacement", true).is_err());
        assert_eq!(read(&file).unwrap(), text);
    }
    assert!(load(&file, true).unwrap().1.is_some());
    assert_eq!(read(&file).unwrap(), "version: 99");
}

#[test]
fn startup_reports_independent_failures_without_values_and_reload_stops_at_the_first() {
    let dir = configuration(&[
        (
            "settings.yaml",
            "ui: {color_mode: dark}\nterminal: {font_size: large}",
        ),
        ("defaults.yaml", "port: 2222"),
        ("profiles/invalid.yaml", "trust: {pinned: [bad]}"),
        ("profiles/broken.yaml", "port: private"),
        ("profiles/kept.yaml", "host: example.invalid\nunknown: true"),
        ("profiles/__proto__.yaml", "host: example.invalid"),
        (
            "profiles/malformed.yaml",
            "auth:\n  password: {literal: \"super-secret\" trailing}\n",
        ),
    ]);
    let (catalog, errors) = load(dir.path(), true).unwrap();
    assert_eq!(catalog.settings, default_settings());
    assert_eq!(
        catalog.profiles,
        [json!({"id":"kept","tags":[],"spec":{"host":"example.invalid"}})]
    );
    assert_eq!(
        catalog.resolve(Some("kept"), &json!({})).unwrap()["port"],
        2222
    );
    let errors = errors.unwrap();
    assert_eq!(errors.lines().count(), 5);
    for reason in [
        "settings.yaml",
        "invalid.yaml",
        "broken.yaml",
        "__proto__.yaml: Invalid profile ID",
        "malformed.yaml:2:",
    ] {
        assert!(errors.contains(reason), "{errors}");
    }
    for secret in ["private", "large", "super-secret"] {
        assert!(!errors.contains(secret));
    }
    assert!(
        load(dir.path(), false)
            .unwrap_err()
            .to_string()
            .contains("settings.yaml")
    );
}

#[test]
fn configuration_and_credentials_require_regular_utf8_files() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("config.yaml");
    let secret = json!({"file":path});
    assert_eq!(
        read_secret(&secret).unwrap_err().to_string(),
        "Credential file could not be read"
    );
    assert!(
        Command::new("mkfifo")
            .arg(&path)
            .status()
            .unwrap()
            .success()
    );
    for file in [dir.path(), path.as_path(), Path::new("/dev/zero")] {
        assert!(read(file).unwrap_err().to_string().contains("regular file"));
        assert!(
            read_secret(&json!({"file":file}))
                .unwrap_err()
                .to_string()
                .contains("regular file")
        );
    }
    fs::remove_file(&path).unwrap();
    fs::write(&path, [0x70, 0xe4, 0x73, 0x73]).unwrap();
    assert!(read_secret(&secret).is_err());
    assert!(
        read(&path)
            .unwrap_err()
            .to_string()
            .contains("not valid UTF-8")
    );
    fs::write(&path, "\u{feff}\u{3bb} secret\r\n").unwrap();
    assert_eq!(
        read_secret(&secret).unwrap().as_deref(),
        Some("\u{feff}\u{3bb} secret")
    );
    assert_eq!(read(&path).unwrap(), "\u{3bb} secret\r\n");
    for source in ["two\nlines", "value\n\n", "value\r", "value\0"] {
        fs::write(&path, source).unwrap();
        assert!(read_secret(&secret).is_err());
    }
}

#[test]
fn yaml_rejects_duplicate_keys_and_distinguishes_empty_documents_from_null() {
    let path = Path::new("test.yaml");
    for text in ["", "  # example\n\n", "{}"] {
        assert_eq!(parse(path, text).unwrap(), json!({}));
    }
    assert_eq!(parse(path, "null").unwrap(), Value::Null);
    for text in ["port: 22\nport: 2222", "host: a\n---\nhost: b"] {
        assert!(parse(path, text).is_err());
    }
}

#[test]
fn discovery_resolves_local_paths_against_the_config_root_and_leaves_remote_paths_alone() {
    let dir = configuration(&[
        ("defaults.yaml", "auth: {key_files: [key]}"),
        (
            "profiles/001.yaml",
            "auth: {key_files: [keys/../key, '~/key'], agent: socket, password: {file: secret}}\ntabs: {desk: {type: vnc, password: {file: pass}}, files: {type: files, directory: '~/docs'}}",
        ),
        ("profiles/scratch.txt", "["),
        ("profiles/backup.yaml~", "["),
    ]);
    let root = dir.path();
    fs::create_dir(root.join("profiles/nested.yaml")).unwrap();
    fs::write(root.join("profiles/nested.yaml/other.yaml"), "[").unwrap();
    let (catalog, _) = load(root, false).unwrap();
    assert_eq!(
        catalog.defaults["auth"]["key_files"][0],
        json!(root.join("key"))
    );
    assert_eq!(catalog.profiles.len(), 1);
    let p = &catalog.profiles[0];
    assert_eq!(p["id"], "001");
    assert_eq!(
        p["spec"]["auth"],
        json!({
            "key_files":[root.join("key"), dirs::home_dir().unwrap().join("key")],
            "agent":root.join("socket"), "password":{"file":root.join("secret")}
        })
    );
    assert_eq!(
        p["tabs"]["desk"]["password"]["file"],
        json!(root.join("pass"))
    );
    assert_eq!(p["tabs"]["files"]["directory"], "~/docs");
}

#[test]
fn layers_replace_lists_and_reset_to_builtins_without_inheriting_unrelated_fields() {
    let dir = configuration(&[
        (
            "settings.yaml",
            "terminal: {scrollback: 0, color_mode: light, future: true}\nremote_sessions: false\nport: 12",
        ),
        (
            "defaults.yaml",
            "host: ignored.invalid\nname: Ignored\nuser: deploy\nport: 2200\nauth: {method: password, agent: false, password: {literal: private}, key_files: [key]}\ntrust: {on_unknown: ignore}\nssh: {tcp_timeout: 8, compression: true, forward_agent: true}\nterminal: {font_size: 17}\nremote_sessions: true",
        ),
        (
            "profiles/work.yaml",
            "host: example.invalid\nuser: null\nport: null\nauth: {method: null, agent: null, password: null, key_files: []}\ntrust: {on_unknown: null}\nssh: {tcp_timeout: null, compression: null}\nterminal: {scrollback: null, color_mode: dark}\nremote_sessions: null",
        ),
    ]);
    let (catalog, _) = load(dir.path(), false).unwrap();
    let direct = catalog
        .resolve(None, &json!({"host":"example.invalid"}))
        .unwrap();
    assert_eq!(direct["port"], 2200);
    assert!(direct.get("name").is_none());
    assert_eq!(direct["terminal"]["font_size"], 13);
    assert_eq!(direct["terminal"]["scrollback"], 0);
    assert_eq!(direct["remote_sessions"], false);
    assert_eq!(catalog.settings["terminal"]["color_mode"], "light");
    let snapshot = catalog.public(true);
    assert_eq!(snapshot["builtins"], builtins());
    assert_eq!(
        snapshot["defaults"],
        redact(&catalog.settings_for(None, &json!({})))
    );
    assert_eq!(
        snapshot["defaults"]["auth"]["password"],
        json!({"literal":true})
    );
    assert_eq!(
        snapshot["profiles"][0]["spec"].get("port"),
        Some(&Value::Null)
    );
    assert_eq!(
        snapshot["profiles"][0]["endpoint"],
        json!({"user":null, "port":builtins()["port"]})
    );
    assert!(
        catalog
            .resolve(None, &json!({}))
            .unwrap_err()
            .to_string()
            .contains("Host is required")
    );
    assert_eq!(
        catalog.settings_for(Some("missing"), &json!({}))["port"],
        2200
    );
    assert!(catalog.resolve(Some("missing"), &direct).is_err());
    let mut expected = builtins();
    expected["host"] = json!("example.invalid");
    expected["ssh"]["forward_agent"] = json!(true);
    assert_eq!(catalog.resolve(Some("work"), &json!({})).unwrap(), expected);
    assert_eq!(
        catalog
            .resolve(Some("work"), &json!({"ssh":{"forward_agent":null}}))
            .unwrap()["ssh"]["forward_agent"],
        false
    );
    for method in ["agent", "key"] {
        let input = json!({"host":"example.invalid", "auth":{"method":method, "key_files":[]}});
        assert!(catalog.resolve(None, &input).is_err());
    }
}

#[test]
fn tags_keep_the_first_spelling_and_stay_out_of_connection_settings() {
    let dir = configuration(&[
        (
            "profiles/tagged.yaml",
            "host: example.invalid\ntags: [' Backend ', backend, Team Blue, '<b>literal</b>']",
        ),
        ("profiles/plain.yaml", ""),
        ("profiles/empty.yaml", "tags: []"),
    ]);
    let (catalog, _) = load(dir.path(), false).unwrap();
    assert_eq!(catalog.profiles[0]["tags"], json!([]));
    assert_eq!(catalog.profiles[1]["tags"], json!([]));
    assert_eq!(
        catalog.profiles[2]["tags"],
        json!(["Backend", "Team Blue", "<b>literal</b>"])
    );
    assert!(
        catalog
            .resolve(Some("tagged"), &json!({}))
            .unwrap()
            .get("tags")
            .is_none()
    );
    assert_eq!(
        validate_spec(&json!({"tags":["override"]})).unwrap(),
        json!({})
    );
    for tags in [
        json!([""]),
        json!(["  "]),
        json!(["bad\tlabel"]),
        json!(["bad\nlabel"]),
        json!(["bad\u{85}label"]),
        json!(["bad\u{9b}label"]),
        json!([42]),
        json!("backend"),
    ] {
        assert!(validate_profile(&json!({"tags":tags})).is_err());
    }
}

#[test]
fn hosts_and_usernames_share_the_destination_rules() {
    for host in [
        "localhost",
        "dev_box",
        "host.example.",
        "192.0.2.1",
        "::1",
        "2001:db8::1",
        "::ffff:192.0.2.1",
        "fe80::1%eth0",
        "fe80::1%1",
        "b\u{fc}cher.invalid",
    ] {
        let raw = json!({"host":host,"user":"team member@realm"});
        assert_eq!(validate_spec(&raw).unwrap(), raw);
    }
    assert_eq!(normalize_host("[fe80::1%eth0]"), Some("fe80::1%eth0"));
    for host in [
        "",
        " ",
        "@host",
        "-oProxyCommand=bad",
        "a\nb",
        "a b",
        "ssh://host",
        "host/path",
        "host?x",
        "host#x",
        "bad..host",
        "bad.-host",
        "host-.local",
        "[localhost]",
        "[192.0.2.1]",
        "[::1",
        "::1]",
        "[[::1]]",
        "999.1.1.1",
        "127.00.0.1",
        "1.2.3",
        "1:2:3",
        "fe80::1%",
        "fe80::1%bad%scope",
        "fe80::1%bad/scope",
        "localhost\u{85}",
        &"a".repeat(64),
    ] {
        assert!(validate_spec(&json!({"host":host})).is_err(), "{host:?}");
    }
    for user in ["-user", "user\u{85}", "a\nb"] {
        assert!(validate_spec(&json!({"user":user})).is_err());
    }
}

#[test]
fn ssh_options_and_paths_are_strict_and_unknown_fields_are_removed() {
    assert_eq!(
        validate_spec(&json!({"ssh":{"tcp_timeout":"bad-time"}}))
            .unwrap_err()
            .to_string(),
        "ssh.tcp_timeout: Invalid input: expected number, received string"
    );
    let raw =
        json!({"name":"x".repeat(5000), "ssh":{"ProxyCommand":"bad","UserKnownHostsFile":"bad"}});
    assert_eq!(
        validate_spec(&raw).unwrap(),
        json!({"name":"x".repeat(5000),"ssh":{}})
    );
    for raw in [
        json!({"host":null}),
        json!({"auth":null}),
        json!({"ssh":[]}),
        json!({"trust":{"pinned":["bad"]}}),
        json!({"trust":{"on_unknown":{"ignore":null}}}),
        json!({"auth":{"agent":"$SSH_AUTH_SOCK"}}),
        json!({"auth":{"key_files":["${HOME}/key"]}}),
        json!({"port":"22"}),
        json!({"port":65536}),
        json!({"ssh":{"tcp_timeout":0}}),
        json!({"ssh":{"keepalive_interval":0}}),
        json!({"ssh":{"keepalive_max":-1}}),
        json!({"ssh":{"forward_agent":"true"}}),
    ] {
        assert!(validate_spec(&raw).is_err(), "{raw}");
    }
}

#[test]
fn credentials_replace_each_other_and_public_sources_cannot_disclose_literals() {
    let raw = json!({"auth":{"password":{"literal":"pa\tss\x7f"},"passphrase":{"file":"pass","future":true}}});
    let checked = validate_spec(&raw).unwrap();
    let public = redact(&checked);
    assert_eq!(
        public,
        json!({"auth":{"password":{"literal":true},"passphrase":{"file":"pass"}}})
    );
    assert!(validate_spec(&public).is_err());
    assert_eq!(
        read_secret(&checked["auth"]["password"])
            .unwrap()
            .as_deref(),
        Some("pa\tss\x7f")
    );
    assert_eq!(
        merge(&checked, &json!({"auth":{"password":{"file":"pw"}}}))["auth"]["password"],
        json!({"file":"pw"})
    );
    assert_eq!(
        merge(&checked, &json!({"auth":{"password":"prompt"}}))["auth"]["password"],
        "prompt"
    );
    for secret in [
        json!({"literal":"secret","file":"path"}),
        json!({"file":"path","literal":null}),
        json!({"literal":"pa\nss"}),
        json!({"literal":"pa\rss"}),
        json!({}),
        json!("secret"),
    ] {
        assert!(validate_spec(&json!({"auth":{"password":secret}})).is_err());
    }
}

#[test]
fn settings_patches_reject_unknown_fields_and_files_keep_only_supplied_preferences() {
    let patch = json!({
        "ui":{"theme":"console","color_mode":"light","font":"  Inter  ","focus_outlines":"always"},
        "terminal":{"font_size":32,"scrollback":0,"ligatures":false,"webgl":false,"color_mode":"match"},
        "remote_sessions":false
    });
    let settings = validate_settings(&patch).unwrap();
    assert_eq!(settings["ui"]["font"], "Inter");
    assert_eq!(settings["terminal"], patch["terminal"]);
    assert_eq!(
        validate_settings(&default_settings()).unwrap(),
        default_settings()
    );
    assert_eq!(
        settings_file(&json!({"ui":{"color_mode":"dark","unknown":false},"future":true})).unwrap(),
        json!({"ui":{"color_mode":"dark"}})
    );
    for patch in [
        json!({"terminal":{"font_size":0}}),
        json!({"terminal":{"font_size":33}}),
        json!({"terminal":{"font_size":12.5}}),
        json!({"terminal":{"font":"bad\nfont"}}),
        json!({"terminal":{"font":"x".repeat(257)}}),
        json!({"ui":{"color_mode":"automatic"}}),
        json!({"terminal":{"color_mode":"system"}}),
        json!({"ui":{"theme":"unknown"}}),
        json!({"terminal":{"webgl":"false"}}),
        json!({"ui":{"focus_outlines":"true"}}),
        json!({"terminal":{"scrollback":100001}}),
        json!({"terminal":{"ligatures":null}}),
        json!({"ui":null}),
        json!({"remote_sessions":null}),
        json!({"unknown":true}),
        json!({"ui":{"unknown":true}}),
        json!({"terminal":{"unknown":true}}),
    ] {
        assert!(validate_settings(&patch).is_err(), "{patch}");
    }
}

#[test]
fn saved_tabs_check_the_default_destination_and_application_source() {
    for raw in [
        json!({"default_tab":"missing"}),
        json!({"default_tab":"constructor","tabs":{}}),
        json!({"tabs":{"__proto__":{"type":"terminal"}}}),
        json!({"tabs":{"bad.id":{"type":"files"}}}),
    ] {
        assert!(validate_profile(&raw).is_err());
    }
    for tab in [
        json!({"type":"application"}),
        json!({"type":"application","builtin":"t3","url":"https://example.invalid/"}),
        json!({"type":"browser","url":"file:///test"}),
        json!({"type":"application","url":"https://user:password@example.invalid/"}),
        json!({"type":"vnc","port":0}),
        json!({"type":"vnc","password":{"literal":"secret","file":"password"}}),
        json!({"type":"vnc","zoom":9}),
        json!({"type":"vnc","quality":10}),
        json!({"type":"vnc","compression":10}),
        json!({"type":"vnc","host":"-host"}),
        json!({"type":"vnc","view_only":null}),
        json!({"type":"terminal","reconnect":"always"}),
        json!({"type":"terminal","command":"a\0b"}),
        json!({"type":"files","directory":"$HOME"}),
        json!({"type":"files","name":""}),
    ] {
        assert!(
            validate_profile(&json!({"tabs":{"test":tab}})).is_err(),
            "{tab}"
        );
    }
}

#[test]
fn public_tab_summaries_filter_desktop_tabs_and_hide_commands_urls_and_secrets() {
    let raw = json!({
        "host":"[::1]", "auth":{"password":{"literal":"private"}},
        "tabs":{
            "desk":{"type":"vnc","host":"[::1]","password":{"literal":"private"}},
            "ops":{"type":"terminal","name":"Console","command":"private","directory":"~/ops"},
            "docs":{"type":"browser","url":"https://example.invalid/private"},
            "editor":{"type":"application","builtin":"vscode"},
            "files":{"type":"files","directory":"private"}
        },
        "default_tab":"desk"
    });
    let root = tempdir().unwrap();
    let mut catalog = load(root.path(), true).unwrap().0;
    catalog.defaults = json!({"auth":{"passphrase":{"literal":"private"}}});
    catalog
        .profiles
        .push(profile(root.path(), "work", &raw).unwrap());
    assert_eq!(catalog.profiles[0]["tabs"]["desk"]["host"], "::1");
    let desktop = catalog.public(true);
    assert!(!desktop.to_string().contains("private"));
    assert_eq!(desktop["file"], json!(root.path().join("settings.yaml")));
    assert_eq!(desktop["profiles"][0]["default_tab"], "desk");
    assert_eq!(
        desktop["profiles"][0]["tabs"][3],
        json!({"id":"editor","type":"application","name":"editor","builtin":"vscode"})
    );
    let web = catalog.public(false);
    assert!(web["profiles"][0].get("default_tab").is_none());
    assert_eq!(
        web["profiles"][0]["tabs"],
        json!([
            {"id":"ops","name":"Console","type":"terminal"},{"id":"files","name":"files","type":"files"}
        ])
    );
    catalog.profiles[0]["default_tab"] = json!("ops");
    assert_eq!(catalog.public(false)["profiles"][0]["default_tab"], "ops");
}

#[test]
fn pins_accept_plain_openssh_keys_and_ignore_comments() {
    fn generate(dir: &Path, algorithm: &str) -> String {
        assert!(
            Command::new("ssh-keygen")
                .current_dir(dir)
                .args(["-q", "-t", algorithm, "-N", "", "-f", algorithm])
                .status()
                .unwrap()
                .success()
        );
        key_material(&read(&dir.join(format!("{algorithm}.pub"))).unwrap())
    }
    let dir = tempdir().unwrap();
    let valid = |key: &str| validate_spec(&json!({"trust":{"pinned":[key]}})).is_ok();
    for algorithm in ["ed25519", "rsa", "ecdsa"] {
        let key = generate(dir.path(), algorithm);
        let commented = format!("\t{} another comment", key.replace(' ', "\t"));
        assert_eq!(key_material(&commented), key);
        assert!(valid(&commented));
        for malformed in [
            read(&dir.path().join(algorithm)).unwrap(),
            format!("{key}\n"),
            format!("host {key}"),
            key[..key.len() - 4].to_owned(),
            format!("{key}AAAA"),
            format!("{algorithm} bad"),
        ] {
            assert!(!valid(&malformed));
        }
    }
    assert!(
        Command::new("ssh-keygen")
            .current_dir(dir.path())
            .args([
                "-q",
                "-s",
                "ecdsa",
                "-I",
                "test",
                "-h",
                "-n",
                "example.invalid",
                "ed25519.pub"
            ])
            .status()
            .unwrap()
            .success()
    );
    assert!(!valid(
        read(&dir.path().join("ed25519-cert.pub")).unwrap().trim()
    ));
}
