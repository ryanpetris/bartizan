use super::{Choice, Destination, Queue, Status, child};
use crate::{
    Core,
    files::{Reader, Writer, destination_stat, list, mkdir, stat},
};
use anyhow::{Context, Result, ensure};
use russh_sftp::client::SftpSession;
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

pub(super) struct CopyJob<'a> {
    core: &'a Core,
    connection: &'a str,
    id: &'a str,
    source: Option<Arc<SftpSession>>,
    destination: Option<Arc<SftpSession>>,
    progress: Instant,
    pub cancel: CancellationToken,
    pub choice: Option<Choice>,
    planned: Option<(Value, bool, Choice)>,
    pub bytes: u64,
    pub committed: u64,
    pub skipped: usize,
}

fn mode(entry: &Value) -> Option<u32> {
    entry["mode"].as_u64().map(|mode| mode as u32 & 0o777)
}

impl<'a> CopyJob<'a> {
    pub fn new(
        core: &'a Core,
        connection: &'a str,
        id: &'a str,
        cancel: CancellationToken,
    ) -> Self {
        Self {
            core,
            connection,
            id,
            cancel,
            source: None,
            destination: None,
            progress: Instant::now(),
            bytes: 0,
            committed: 0,
            skipped: 0,
            choice: None,
            planned: None,
        }
    }

    fn check(&self) -> Result<()> {
        ensure!(!self.cancel.is_cancelled(), "Cancelled");
        Ok(())
    }

    pub async fn prepare(&mut self, to: &str, upload: bool, kind: &str) -> Result<()> {
        let directory = kind == "directory";
        ensure!(
            directory || kind == "file",
            "Cannot transfer {}",
            to.rsplit('/').next().unwrap()
        );
        if upload {
            self.destination = Some(
                self.core
                    .files()
                    .session(self.core, self.connection)
                    .await?,
            );
        }
        let existing = destination_stat(self.destination.as_deref(), to).await?;
        if !existing.is_null() && !(directory && existing["kind"] == "directory") {
            let replace = !directory && existing["kind"] == "file";
            let choice = self.conflict(to, replace).await?;
            self.planned = Some((existing, directory, choice));
        }
        Ok(())
    }

    pub async fn transfer(&mut self, path: &str, to: &str, upload: bool) -> Result<bool> {
        self.check()?;
        if !upload {
            self.source = Some(
                self.core
                    .files()
                    .session(self.core, self.connection)
                    .await?,
            );
        }
        self.copy(path, to).await
    }

    pub async fn publish(&mut self, path: &str, target: Destination) -> Result<()> {
        self.check()?;
        if target.remote {
            self.destination = Some(
                self.core
                    .files()
                    .session(self.core, self.connection)
                    .await?,
            );
        }
        let entry = stat(None, path).await?;
        ensure!(!entry.is_null(), "Source no longer exists");
        ensure!(
            entry["kind"] == "file",
            "Cannot transfer {}",
            entry["name"].as_str().unwrap()
        );
        let existing = stat(self.destination.as_deref(), &target.path).await?;
        ensure!(
            existing.is_null() || (target.replace && existing["kind"] == "file"),
            "Destination already exists"
        );
        self.file(path, &target.path, &entry, &existing).await
    }

    async fn copy(&mut self, path: &str, to: &str) -> Result<bool> {
        let mut stack = vec![(path.to_owned(), to.to_owned())];
        while let Some((from, mut target)) = stack.pop() {
            self.check()?;
            let entry = stat(self.source.as_deref(), &from).await?;
            ensure!(!entry.is_null(), "Source no longer exists");
            let directory = entry["kind"] == "directory";
            ensure!(
                directory || entry["kind"] == "file",
                "Cannot transfer {}",
                entry["name"].as_str().unwrap()
            );
            let mut existing = destination_stat(self.destination.as_deref(), &target).await?;
            if !(existing.is_null() || directory && existing["kind"] == "directory") {
                let replace = !directory && existing["kind"] == "file";
                let decision = if from != path {
                    self.conflict(&target, replace).await?
                } else if let Some((before, was_directory, choice)) = self.planned.take()
                    && before == existing
                    && directory == was_directory
                {
                    choice
                } else {
                    // A new or changed conflict needs fresh consent even after Apply to remaining.
                    let answer = self.ask(&target, replace).await?;
                    if answer == Choice::Replace {
                        self.planned = Some((existing, directory, answer));
                        stack.push((from, target));
                        continue;
                    }
                    // Skip and Keep Both leave a changing destination untouched.
                    existing = destination_stat(self.destination.as_deref(), &target).await?;
                    if existing.is_null() || directory && existing["kind"] == "directory" {
                        stack.push((from, target));
                        continue;
                    }
                    answer
                };
                match decision {
                    Choice::Skip if from == path => return Ok(false),
                    Choice::Skip => {
                        self.skipped += 1;
                        continue;
                    }
                    Choice::Keep => {
                        target = self.unique(&target).await?;
                        existing = Value::Null;
                    }
                    Choice::Replace => {}
                }
            }
            self.check()?;
            if from == path {
                let mut queues = self.core.transfers().queues.lock();
                let queue = queues.get_mut(self.connection).unwrap();
                let item = &mut queue.history[self.id];
                item.entry = entry.clone();
                item.to.clone_from(&target);
                queue.update(self.core, self.connection, self.id);
            }
            if !directory {
                self.file(&from, &target, &entry, &existing).await?;
                continue;
            }
            if existing.is_null() {
                // Owner access keeps interrupted copies retryable.
                let access = 0o700 | (mode(&entry).unwrap_or_default() & 0o077);
                mkdir(self.destination.as_deref(), &target, Some(access)).await?;
            }
            let listing = list(self.source.as_deref(), &from).await?;
            for item in listing["entries"].as_array().unwrap().iter().rev() {
                if item["kind"] != "file" && item["kind"] != "directory" {
                    self.skipped += 1;
                    continue;
                }
                let name = item["name"].as_str().unwrap();
                stack.push((child(&from, name)?, child(&target, name)?));
            }
        }
        Ok(true)
    }

    async fn unique(&self, path: &str) -> Result<String> {
        let split = path
            .rfind('.')
            .filter(|&dot| dot > path.rfind('/').unwrap() + 1)
            .unwrap_or(path.len());
        let (base, extension) = path.split_at(split);
        let mut index = 2;
        loop {
            self.check()?;
            let candidate = format!("{base} ({index}){extension}");
            if stat(self.destination.as_deref(), &candidate)
                .await?
                .is_null()
            {
                return Ok(candidate);
            }
            index += 1;
        }
    }

    async fn conflict(&mut self, path: &str, replace: bool) -> Result<Choice> {
        if let Some(choice) = self.choice
            && (replace || choice != Choice::Replace)
        {
            return Ok(choice);
        }
        self.ask(path, replace).await
    }

    async fn ask(&mut self, path: &str, replace: bool) -> Result<Choice> {
        let name = path.rsplit('/').next().unwrap();
        let (sender, receiver) = oneshot::channel();
        let started = Instant::now();
        {
            let mut queues = self.core.transfers().queues.lock();
            self.check()?;
            let queue = queues.get_mut(self.connection).unwrap();
            let item = &mut queue.history[self.id];
            item.answer = Some(sender);
            item.bytes = self.bytes;
            item.conflict = Some(json!({"name":name,"replace":replace}));
            queue.update(self.core, self.connection, self.id);
        }
        let answer = tokio::select! {
            _ = self.cancel.cancelled() => anyhow::bail!("Cancelled"),
            answer = receiver => answer.context("Cancelled")?,
        };
        ensure!(
            answer.choice != Choice::Replace || replace,
            "Destination already exists"
        );
        if answer.apply {
            self.choice = Some(answer.choice);
        }
        let mut queues = self.core.transfers().queues.lock();
        let queue = queues.get_mut(self.connection).unwrap();
        self.check()?;
        let item = &mut queue.history[self.id];
        item.started += started.elapsed().as_millis() as u64;
        item.conflict = None;
        queue.update(self.core, self.connection, self.id);
        Ok(answer.choice)
    }

    async fn file(&mut self, path: &str, to: &str, entry: &Value, existing: &Value) -> Result<()> {
        self.check()?;
        let mut reader = Reader::open(self.source.as_deref(), path).await?;
        let writer = Writer::open(self.destination.clone(), to, !existing.is_null()).await;
        let mut writer = match writer {
            Ok(writer) => writer,
            Err(error) => {
                reader.close().await?;
                return Err(error);
            }
        };
        let before = self.bytes;
        let result = self.write(&mut reader, &mut writer).await;
        let closed = reader.close().await;
        let received = self.bytes - before;
        let ready = result.and(closed).and_then(|_| {
            ensure!(
                received >= entry["size"].as_u64().unwrap_or_default(),
                "Source size changed during transfer"
            );
            self.check()
        });
        if let Err(error) = ready {
            writer.finish(false, None).await?;
            return Err(error);
        }
        writer
            .finish(true, mode(existing).or_else(|| mode(entry)))
            .await?;
        self.committed += received;
        Ok(())
    }

    async fn write(&mut self, reader: &mut Reader, writer: &mut Writer) -> Result<()> {
        let mut buffer = vec![0; 64 * 1024];
        loop {
            self.check()?;
            let count = reader.read(&mut buffer).await?;
            if count == 0 {
                return Ok(());
            }
            self.check()?;
            writer.write(&buffer[..count]).await?;
            self.bytes += count as u64;
            if self.progress.elapsed() >= Duration::from_millis(250) {
                self.report();
                self.progress = Instant::now();
            }
        }
    }

    pub fn finish(self, queue: &mut Queue, result: Result<bool>) {
        let item = &mut queue.history[self.id];
        item.bytes = self.bytes;
        let status = match result {
            Ok(true) => {
                if self.skipped > 0 {
                    item.error = Some(format!("{} skipped", self.skipped));
                }
                Status::Completed
            }
            Ok(false) => Status::Skipped,
            Err(_) if self.cancel.is_cancelled() => Status::Cancelled,
            Err(error) => {
                item.error = Some(error.to_string());
                Status::Failed
            }
        };
        if item.download.is_none() {
            queue.completed_bytes += self.committed;
        }
        item.finish(status);
        let item = &queue.history[self.id];
        let mut event = queue.event(self.connection, std::iter::once(item));
        // Interrupted copies can leave published children or remove a visible temporary file.
        if status != Status::Skipped {
            let mut refresh = json!({"connectionId":item.upload.then_some(self.connection)});
            if !item.via_link {
                refresh["directory"] = json!(std::path::Path::new(&item.to).parent());
            }
            if item.entry["kind"] == "directory" {
                refresh["subtree"] = json!(item.to);
            }
            event["refresh"] = refresh;
        }
        self.core.emit(event);
    }

    fn report(&self) {
        let mut queues = self.core.transfers().queues.lock();
        queues.get_mut(self.connection).unwrap().progress(
            self.core,
            self.connection,
            self.id,
            self.bytes,
        );
    }
}

#[cfg(test)]
mod tests;
