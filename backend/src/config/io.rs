use crate::files::fs_error;
use anyhow::{Result, anyhow, ensure};
use serde_json::{Value, json};
use std::fs::{self, Permissions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use tempfile::NamedTempFile;

pub fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(fs_error(e, "lstat", path)),
    }
}

fn metadata(path: &Path) -> Result<fs::Metadata> {
    let metadata = fs::metadata(path).map_err(|e| fs_error(e, "stat", path))?;
    ensure!(
        metadata.is_file(),
        "{}: Configuration must be a regular file",
        path.display()
    );
    Ok(metadata)
}

pub fn read(path: &Path) -> Result<String> {
    metadata(path)?;
    let bytes = fs::read(path).map_err(|e| fs_error(e, "open", path))?;
    let mut text = String::from_utf8(bytes)
        .map_err(|_| anyhow!("{}: Configuration is not valid UTF-8", path.display()))?;
    if text.starts_with('\u{feff}') {
        text.remove(0);
    }
    Ok(text)
}

pub fn parse(path: &Path, text: &str) -> Result<Value> {
    // Parser errors can include lines containing private keys or passwords.
    let yaml: serde_yaml_ng::Value = serde_yaml_ng::from_str(text).map_err(|error| {
        let location = error
            .location()
            .map(|pos| format!(":{}:{}", pos.line(), pos.column()))
            .unwrap_or_default();
        anyhow!("{}{location}: Invalid YAML", path.display())
    })?;
    if yaml.is_null()
        && text.lines().all(|line| {
            let line = line.trim_start();
            line.is_empty() || line.starts_with('#')
        })
    {
        return Ok(json!({}));
    }
    serde_json::to_value(yaml).map_err(|_| anyhow!("{}: Invalid YAML", path.display()))
}

pub fn stringify(value: &Value) -> Result<String> {
    Ok(serde_yaml_ng::to_string(value)?)
}

pub fn writable(path: &Path) -> Result<()> {
    rustix::fs::access(path, rustix::fs::Access::WRITE_OK)
        .map_err(|e| fs_error(e.into(), "access", path))?;
    Ok(())
}

pub fn write(path: &Path, text: &str, new: bool) -> Result<()> {
    let mut temporary =
        NamedTempFile::new_in(path.parent().unwrap()).map_err(|e| fs_error(e, "open", path))?;
    temporary
        .write_all(text.as_bytes())
        .map_err(|e| fs_error(e, "write", path))?;
    if new {
        temporary
            .persist_noclobber(path)
            .map_err(|e| fs_error(e.error, "open", path))?;
    } else {
        let mode = metadata(path)?.permissions().mode() & 0o777;
        writable(path)?;
        temporary
            .as_file()
            .set_permissions(Permissions::from_mode(mode))
            .map_err(|e| fs_error(e, "chmod", path))?;
        temporary
            .persist(path)
            .map_err(|e| fs_error(e.error, "rename", path))?;
    }
    Ok(())
}

pub fn read_secret(secret: &Value) -> Result<Option<String>> {
    if secret.is_null() || secret == "prompt" {
        return Ok(None);
    }
    if let Some(literal) = secret["literal"].as_str() {
        return Ok(Some(literal.to_owned()));
    }
    let unreadable = || anyhow!("Credential file could not be read");
    let path = secret["file"].as_str().ok_or_else(unreadable)?;
    ensure!(
        fs::metadata(path).map_err(|_| unreadable())?.is_file(),
        "Credential source must be a regular file"
    );
    let bytes = fs::read(path).map_err(|_| unreadable())?;
    let mut text =
        String::from_utf8(bytes).map_err(|_| anyhow!("Configured credential could not be read"))?;
    if text.ends_with('\n') {
        text.pop();
        if text.ends_with('\r') {
            text.pop();
        }
    }
    ensure!(
        !text.contains(['\0', '\r', '\n']),
        "Configured credential could not be read"
    );
    Ok(Some(text))
}
