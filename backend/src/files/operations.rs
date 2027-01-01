use anyhow::{Context, Result, ensure};
use futures::future::join_all;
use russh_sftp::{
    client::{SftpSession, error::Error, fs::File},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use rustix::fs::{CWD, RenameFlags, renameat_with};
use rustix::io::Errno;
use serde_json::{Value, json};
use std::{
    fs::Permissions,
    io,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
    sync::Arc,
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWrite, AsyncWriteExt},
    task::spawn_blocking,
};

pub fn fs_error(error: io::Error, operation: &str, path: impl AsRef<Path>) -> anyhow::Error {
    use io::ErrorKind::*;
    let message = match error.kind() {
        NotFound => "ENOENT: no such file or directory",
        PermissionDenied if error.raw_os_error() == Some(libc::EPERM) => {
            "EPERM: operation not permitted"
        }
        PermissionDenied => "EACCES: permission denied",
        AlreadyExists => "EEXIST: file already exists",
        NotADirectory => "ENOTDIR: not a directory",
        IsADirectory => "EISDIR: illegal operation on a directory",
        DirectoryNotEmpty => "ENOTEMPTY: directory not empty",
        ReadOnlyFilesystem => "EROFS: read-only file system",
        CrossesDevices => "EXDEV: cross-device link not permitted",
        InvalidFilename => "ENAMETOOLONG: name too long",
        StorageFull => "ENOSPC: no space left on device",
        InvalidInput => "EINVAL: invalid argument",
        _ if error.raw_os_error() == Some(libc::ELOOP) => {
            "ELOOP: too many symbolic links encountered"
        }
        _ if error.raw_os_error() == Some(libc::EIO) => "EIO: i/o error",
        _ => &error.to_string(),
    };
    let context = format!("{message}, {operation} '{}'", path.as_ref().display());
    anyhow::Error::new(error).context(context)
}

fn permissions(mode: u32) -> FileAttributes {
    FileAttributes {
        permissions: Some(mode),
        ..FileAttributes::empty()
    }
}

fn entry(name: &str, attrs: FileAttributes) -> Value {
    let kind = if attrs.is_symlink() {
        "link"
    } else if attrs.is_dir() {
        "directory"
    } else if attrs.is_regular() {
        "file"
    } else {
        "other"
    };
    let mut value = json!({
        "name":name, "kind":kind, "size":attrs.size,
        "modified":attrs.mtime.map(|s|u64::from(s)*1000),
        "mode":attrs.permissions.map(|p|p&0o7777), "uid":attrs.uid, "gid":attrs.gid
    });
    value.as_object_mut().unwrap().retain(|_, v| !v.is_null());
    value
}

fn local_stat(path: &Path, identity: bool) -> Result<Value> {
    let info = match std::fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(e) => return Err(fs_error(e, "lstat", path)),
    };
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let mut value = entry(&name, FileAttributes::from(&info));
    if identity {
        value["identity"] = json!([info.dev(), info.ino(), info.ctime(), info.ctime_nsec()]);
    }
    value["modified"] = json!(info.mtime() as f64 * 1000.0 + info.mtime_nsec() as f64 / 1e6);
    if info.is_symlink()
        && let Ok(target) = std::fs::metadata(path)
    {
        if target.is_dir() {
            value["linkTarget"] = json!("directory");
        } else if target.is_file() {
            value["linkTarget"] = json!("file");
        }
    }
    Ok(value)
}

pub async fn stat(session: Option<&SftpSession>, path: &str) -> Result<Value> {
    metadata(session, path, false).await
}

pub async fn destination_stat(session: Option<&SftpSession>, path: &str) -> Result<Value> {
    metadata(session, path, true).await
}

async fn metadata(session: Option<&SftpSession>, path: &str, identity: bool) -> Result<Value> {
    if let Some(session) = session {
        return match session.symlink_metadata(path).await {
            Ok(attrs) => Ok(entry(path.rsplit('/').next().unwrap(), attrs)),
            Err(Error::Status(s)) if s.status_code == StatusCode::NoSuchFile => Ok(Value::Null),
            Err(e) => Err(e.into()),
        };
    }
    let path = path.to_owned();
    spawn_blocking(move || local_stat(Path::new(&path), identity)).await?
}

fn local_list(path: &Path) -> Result<Value> {
    let dir = path
        .canonicalize()
        .map_err(|e| fs_error(e, "realpath", path))?;
    let mut entries = Vec::new();
    for item in std::fs::read_dir(&dir).map_err(|e| fs_error(e, "scandir", &dir))? {
        let entry = local_stat(&item?.path(), false)?;
        if !entry.is_null() {
            entries.push(entry);
        }
    }
    entries.sort_unstable_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(json!({"path":dir,"entries":entries}))
}

pub async fn list(session: Option<&SftpSession>, path: &str) -> Result<Value> {
    let Some(session) = session else {
        let dir = if path == "." {
            dirs::home_dir().context("Home directory not found")?
        } else {
            path.into()
        };
        return spawn_blocking(move || local_list(&dir)).await?;
    };
    let dir = session.canonicalize(path).await?;
    let mut entries = Vec::new();
    let mut links = Vec::new();
    for item in session.read_dir(&dir).await? {
        let filename = item.file_name();
        let name = filename.as_str();
        ensure!(
            !name.contains(['/', '\0']) && !name.is_empty(),
            "Invalid remote filename"
        );
        let attrs = item.metadata();
        if attrs.is_symlink() {
            let index = entries.len();
            let path = item.path();
            links.push(async move { (index, session.metadata(path).await) });
        }
        entries.push(entry(name, attrs));
    }
    for (index, result) in join_all(links).await {
        if let Ok(target) = result {
            if target.is_dir() {
                entries[index]["linkTarget"] = json!("directory");
            } else if target.is_regular() {
                entries[index]["linkTarget"] = json!("file");
            }
        }
    }
    Ok(json!({"path":dir,"entries":entries}))
}

pub async fn mkdir(session: Option<&SftpSession>, path: &str, mode: Option<u32>) -> Result<()> {
    if let Some(session) = session {
        session.create_dir(path).await?;
        if let Some(mode) = mode
            && let Err(error) = session.set_metadata(path, permissions(mode)).await
        {
            if matches!(&error,Error::Status(s) if s.status_code==StatusCode::OpUnsupported)
                && session
                    .symlink_metadata(path)
                    .await
                    .ok()
                    .and_then(|attrs| attrs.permissions)
                    .is_some_and(|actual| actual & 0o777 & !mode == 0)
            {
                return Ok(());
            }
            let _ = session.remove_dir(path).await;
            return Err(error.into());
        }
    } else {
        fs::DirBuilder::new()
            .mode(mode.unwrap_or(0o777))
            .create(path)
            .await
            .map_err(|e| fs_error(e, "mkdir", path))?;
        if let Some(mode) = mode {
            chmod(None, path, mode, false).await?;
        }
    }
    Ok(())
}

pub(super) async fn chmod(
    session: Option<&SftpSession>,
    path: &str,
    mode: u32,
    optional: bool,
) -> Result<()> {
    if let Some(session) = session {
        match session.set_metadata(path, permissions(mode)).await {
            Err(Error::Status(s)) if optional && s.status_code == StatusCode::OpUnsupported => {}
            other => other?,
        }
    } else {
        fs::set_permissions(path, Permissions::from_mode(mode))
            .await
            .map_err(|e| fs_error(e, "chmod", path))?;
    }
    Ok(())
}

pub(super) async fn remove(session: Option<&SftpSession>, path: String) -> Result<()> {
    let mut pending = vec![(path, false)];
    while let Some((path, visited)) = pending.pop() {
        if visited {
            delete(session, &path, true).await?;
            continue;
        }
        let entry = stat(session, &path).await?;
        let directory = entry["kind"] == "directory";
        if directory && session.is_some() {
            let listing = list(session, &path).await?;
            pending.push((path.clone(), true));
            for item in listing["entries"].as_array().unwrap().iter().rev() {
                pending.push((super::child(&path, item["name"].as_str().unwrap())?, false));
            }
        } else if !entry.is_null() {
            delete(session, &path, directory).await?;
        }
    }
    Ok(())
}

async fn delete(session: Option<&SftpSession>, path: &str, directory: bool) -> Result<()> {
    match (session, directory) {
        (Some(session), true) => session.remove_dir(path).await?,
        (Some(session), false) => session.remove_file(path).await?,
        // Keep local descendants relative to open directories, even during renames.
        (None, true) => fs::remove_dir_all(path)
            .await
            .map_err(|e| fs_error(e, "rmdir", path))?,
        (None, false) => fs::remove_file(path)
            .await
            .map_err(|e| fs_error(e, "unlink", path))?,
    }
    Ok(())
}

async fn rename_new(path: &str, to: &str) -> io::Result<bool> {
    let (from, dest) = (path.to_owned(), to.to_owned());
    match spawn_blocking(move || renameat_with(CWD, from, CWD, dest, RenameFlags::NOREPLACE))
        .await?
    {
        Ok(()) => Ok(true),
        Err(Errno::NOSYS | Errno::INVAL | Errno::OPNOTSUPP) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub(super) async fn copy_exclusive(path: &str, to: &str) -> io::Result<()> {
    let mut source = fs::File::open(path).await?;
    let permissions = source.metadata().await?.permissions();
    let mut destination = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(to)
        .await?;
    let result = async {
        tokio::io::copy(&mut source, &mut destination).await?;
        destination.shutdown().await?;
        destination.set_permissions(permissions).await
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_file(to).await;
    }
    result
}

fn destination_error(error: io::Error, operation: &str, path: &str, to: &str) -> anyhow::Error {
    let error = fs_error(error, operation, path);
    let message = format!("{error} -> '{to}'");
    error.context(message)
}

async fn publish_new(path: &str, to: &str) -> Result<()> {
    if rename_new(path, to)
        .await
        .map_err(|e| destination_error(e, "link", path, to))?
    {
        return Ok(());
    }
    match fs::hard_link(path, to).await {
        Ok(()) => {}
        Err(error)
            if matches!(
                error.raw_os_error(),
                Some(libc::ENOTSUP | libc::EPERM | libc::ENOSYS)
            ) =>
        {
            copy_exclusive(path, to)
                .await
                .map_err(|e| destination_error(e, "copyfile", path, to))?;
        }
        Err(error) => return Err(destination_error(error, "link", path, to)),
    }
    delete(None, path, false).await
}

pub(super) async fn rename(
    session: Option<&SftpSession>,
    path: &str,
    to: &str,
    replace: bool,
) -> Result<()> {
    if let Some(session) = session {
        if replace {
            ensure!(
                session.posix_rename(path, to).await?,
                "Server does not support atomic replacement"
            );
        } else {
            session.rename(path, to).await?;
        }
    } else {
        if !replace {
            match rename_new(path, to).await {
                Ok(true) => return Ok(()),
                Ok(false) => ensure!(
                    stat(None, to).await?.is_null(),
                    "Destination already exists"
                ),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    return Err(anyhow::Error::new(e).context("Destination already exists"));
                }
                Err(e) => return Err(destination_error(e, "rename", path, to)),
            }
        }
        fs::rename(path, to)
            .await
            .map_err(|e| destination_error(e, "rename", path, to))?;
    }
    Ok(())
}

pub enum Reader {
    Local(fs::File),
    Remote(Box<File>),
}

impl Reader {
    pub async fn open(session: Option<&SftpSession>, path: &str) -> Result<Self> {
        Ok(match session {
            Some(session) => Self::Remote(Box::new(session.open(path).await?)),
            None => Self::Local(
                fs::File::open(path)
                    .await
                    .map_err(|e| fs_error(e, "open", path))?,
            ),
        })
    }

    pub async fn read(&mut self, buffer: &mut [u8]) -> Result<usize> {
        Ok(match self {
            Self::Remote(file) => file.read(buffer).await?,
            Self::Local(file) => file.read(buffer).await?,
        })
    }

    pub async fn close(self) -> Result<()> {
        if let Self::Remote(file) = self {
            file.close().await?;
        }
        Ok(())
    }
}

pub struct Writer {
    session: Option<Arc<SftpSession>>,
    file: Box<dyn AsyncWrite + Send + Unpin>,
    path: String,
    temporary: String,
    replace: bool,
}

impl Writer {
    pub async fn open(
        session: Option<Arc<SftpSession>>,
        path: &str,
        replace: bool,
    ) -> Result<Self> {
        let parent = path
            .rsplit_once('/')
            .map_or("", |(dir, _)| &path[..=dir.len()]);
        let temporary = format!("{parent}.bartizan-{}", crate::id());
        let file: Box<dyn AsyncWrite + Send + Unpin> = match &session {
            Some(s) => Box::new(
                s.open_with_flags_and_attributes(
                    &temporary,
                    OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                    permissions(0o600),
                )
                .await?,
            ),
            None => Box::new(
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&temporary)
                    .await
                    .map_err(|e| fs_error(e, "open", &temporary))?,
            ),
        };
        Ok(Self {
            session,
            file,
            path: path.to_owned(),
            temporary,
            replace,
        })
    }

    pub async fn write(&mut self, data: &[u8]) -> Result<()> {
        Ok(self.file.write_all(data).await?)
    }

    pub async fn finish(mut self, commit: bool, mode: Option<u32>) -> Result<()> {
        let session = self.session.as_deref();
        // SFTP can report a failed write when it acknowledges the close.
        let closed = self.file.shutdown().await;
        drop(self.file);
        let result = async {
            closed?;
            if commit {
                if let Some(mode) = mode.filter(|mode| *mode != 0o600) {
                    chmod(session, &self.temporary, mode, !self.replace).await?;
                }
                if session.is_none() && !self.replace {
                    publish_new(&self.temporary, &self.path).await?;
                } else {
                    rename(session, &self.temporary, &self.path, self.replace).await?;
                }
            }
            Ok(())
        }
        .await;
        if !commit || result.is_err() {
            let cleanup = delete(session, &self.temporary, false).await;
            result?;
            return cleanup;
        }
        result
    }
}
