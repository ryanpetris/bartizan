mod copy;
mod download;

use crate::{Core, files::child, id, now};
use anyhow::{Context, Result, bail, ensure};
use copy::CopyJob;
use download::{Destination, Download, NewDownload, Report};
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub struct Transfers {
    queues: Mutex<HashMap<String, Queue>>,
}

#[derive(Default)]
struct Queue {
    history: IndexMap<String, Transfer>,
    pending: VecDeque<Batch>,
    worker_done: Option<CancellationToken>,
    active: Option<Active>,
    completed_bytes: u64,
}

struct Batch {
    ids: VecDeque<String>,
    choice: Option<Choice>,
}

struct Active {
    id: String,
    cancel: CancellationToken,
    answer: Option<oneshot::Sender<Answer>>,
}

#[derive(Default, Serialize, PartialEq, Eq, Clone, Copy)]
enum Status {
    #[default]
    Queued,
    Choosing,
    Downloading,
    Uploading,
    Saving,
    Completed,
    Skipped,
    Cancelled,
    Failed,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Transfer {
    #[serde(skip)]
    download: Option<Download>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tab_id: Option<String>,
    id: String,
    upload: bool,
    #[serde(skip)]
    via_link: bool,
    path: String,
    to: String,
    entry: Value,
    status: Status,
    bytes: u64,
    #[serde(skip)]
    started: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    finished: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    conflict: Option<Value>,
    expired: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    tab_id: String,
    session: String,
    upload: bool,
    source: String,
    target: String,
    #[serde(default)]
    via_link: bool,
    entries: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    name: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Choice {
    Replace,
    Skip,
    Keep,
}

#[derive(Deserialize)]
struct Answer {
    choice: Choice,
    apply: bool,
}

impl Transfer {
    fn can_retry(&self) -> bool {
        !self.expired
            && self.workspace_id.is_none()
            && matches!(self.status, Status::Cancelled | Status::Failed)
    }

    fn rate(&self, at: u64) -> f64 {
        if self.finished.is_some() || at <= self.started {
            return 0.0;
        }
        self.bytes as f64 * 1000.0 / (at - self.started) as f64
    }

    fn snapshot(&self, at: u64) -> Value {
        let mut item = json!(self);
        item["canRetry"] = json!(self.can_retry());
        item["rate"] = json!(self.rate(at));
        item
    }

    fn finish(&mut self, status: Status) {
        self.status = status;
        self.finished = Some(now());
        if let Some(download) = self.download.take() {
            download.done.cancel();
        }
    }

    fn cancel(&mut self) -> Option<CancellationToken> {
        if let Some(download) = &self.download
            && matches!(self.status, Status::Uploading | Status::Saving)
        {
            download.cancel.cancel();
            return Some(download.done.clone());
        }
        if self.status == Status::Queued || self.download.is_some() {
            self.finish(Status::Cancelled);
        }
        None
    }
}

impl Selection {
    fn items(self) -> Result<Vec<Transfer>> {
        ensure!(
            self.source.starts_with('/')
                && self.target.starts_with('/')
                && !self.source.contains('\0')
                && !self.target.contains('\0'),
            "Invalid path"
        );
        self.entries
            .into_iter()
            .map(|entry| {
                Ok(Transfer {
                    id: id(),
                    tab_id: Some(self.tab_id.clone()),
                    upload: self.upload,
                    via_link: self.via_link,
                    path: child(&self.source, &entry.name)?,
                    to: child(&self.target, &entry.name)?,
                    entry: json!(entry),
                    ..Transfer::default()
                })
            })
            .collect()
    }
}

impl Queue {
    fn summary(&self, at: u64) -> Value {
        let mut bytes = 0;
        let mut total = Some(0);
        let mut up = 0.0;
        let mut down = 0.0;
        let mut files = false;
        for item in self.history.values().filter(|item| item.finished.is_none()) {
            let browser = item.workspace_id.is_some();
            files |= !browser;
            bytes += item.bytes;
            let size = item.entry["size"]
                .as_u64()
                .filter(|_| item.entry["kind"] == "file");
            // A remote browser save downloads to staging before uploading the same bytes.
            let remote_save = browser && item.upload;
            if remote_save && item.status == Status::Uploading {
                bytes += size.unwrap_or_default();
            }
            total = total
                .zip(size)
                .map(|(sum, size)| sum + if remote_save { 2 * size } else { size });
            match item.status {
                Status::Downloading => down += item.rate(at),
                Status::Uploading => up += item.rate(at),
                _ => {}
            }
        }
        if files {
            bytes += self.completed_bytes;
            total = total.map(|sum| sum + self.completed_bytes);
        }
        json!({"bytes":bytes,"total":total,"up":up,"down":down})
    }

    fn event<'a>(&self, connection: &str, items: impl Iterator<Item = &'a Transfer>) -> Value {
        let at = now();
        let items = items.map(|item| item.snapshot(at)).collect::<Vec<_>>();
        json!({"type":"transfer-update","connectionId":connection,"summary":self.summary(at),"items":items})
    }

    fn update(&self, core: &Core, connection: &str, id: &str) {
        core.emit(self.event(connection, std::iter::once(&self.history[id])));
    }

    fn progress(&mut self, core: &Core, connection: &str, id: &str, bytes: u64) {
        let at = now();
        let item = &mut self.history[id];
        item.bytes = bytes;
        let rate = item.rate(at);
        core.emit(
            json!({"type":"transfer-progress","connectionId":connection,"id":id,
                         "bytes":bytes,"rate":rate,"summary":self.summary(at)}),
        );
    }

    fn enqueue(&mut self, core: &Core, connection: &str, ids: VecDeque<String>) {
        if ids.is_empty() {
            return;
        }
        if self.worker_done.is_none() {
            self.completed_bytes = 0;
            self.worker_done = Some(CancellationToken::new());
            tokio::spawn(worker(core.clone(), connection.to_owned()));
        }
        core.emit(self.event(connection, ids.iter().map(|id| &self.history[id])));
        self.pending.push_back(Batch { ids, choice: None });
    }

    fn cancel(&mut self, core: &Core, connection: &str, id: &str) {
        if let Some(active) = &self.active
            && active.id == id
        {
            active.cancel.cancel();
            return;
        }
        let Some(item) = self.history.get_mut(id) else {
            return;
        };
        if item.status == Status::Queued {
            for batch in &mut self.pending {
                batch.ids.retain(|queued| queued != id);
            }
        }
        if item.finished.is_none() && item.cancel().is_none() {
            self.update(core, connection, id);
        }
    }

    fn stop(&mut self, core: &Core, connection: &str) -> Vec<CancellationToken> {
        self.pending.clear();
        let mut draining = Vec::from_iter(self.worker_done.clone());
        for item in self.history.values_mut() {
            item.expired = true;
            if let Some(done) = item.cancel() {
                draining.push(done);
            }
        }
        if let Some(active) = &self.active {
            active.cancel.cancel();
        }
        core.emit(self.event(connection, self.history.values()));
        draining
    }
}

impl Transfers {
    pub fn replay(&self, core: &Core) {
        // Publish while holding the same lock as live progress and completion events.
        for (connection, queue) in self.queues.lock().iter() {
            if !queue.history.is_empty() {
                core.emit(queue.event(connection, queue.history.values()));
            }
        }
    }

    pub async fn disconnect(&self, core: &Core, connection: &str) {
        let draining = self
            .queues
            .lock()
            .get_mut(connection)
            .map(|queue| queue.stop(core, connection))
            .unwrap_or_default();
        for done in draining {
            done.cancelled().await;
        }
    }

    pub fn remove(&self, connection: &str) {
        self.queues.lock().remove(connection);
    }

    pub async fn request(&self, core: &Core, method: &str, args: &[Value]) -> Result<Value> {
        ensure!(
            core.desktop(),
            "Transfers are available only in the desktop app"
        );
        let connection = args
            .first()
            .and_then(Value::as_str)
            .context("Missing connection")?;
        let key = || {
            args.get(1)
                .and_then(Value::as_str)
                .context("Missing transfer")
        };
        match method {
            "transfer-download" => {
                let id = key()?;
                let download = NewDownload::deserialize(&args[2])?;
                let done = {
                    let mut queues = self.queues.lock();
                    if download.staged.is_some() {
                        // A loaded page can still export a screenshot or PDF while offline.
                        core.spec(connection)?;
                    } else {
                        core.file_session(connection)?;
                    }
                    queues
                        .entry(connection.to_owned())
                        .or_default()
                        .start_download(core, connection, id, download)
                };
                // Electron owns the staged file until Core stops reading it.
                done.cancelled().await;
            }
            "transfer-report" | "transfer-save" => {
                let id = key()?;
                let mut queues = self.queues.lock();
                let Some(queue) = queues.get_mut(connection) else {
                    return Ok(Value::Null);
                };
                if method == "transfer-report" {
                    queue.report(core, connection, id, Report::deserialize(&args[2])?);
                } else {
                    queue.save(core, connection, id, Destination::deserialize(&args[2])?);
                }
            }
            "transfer-queue" => {
                let selection = Selection::deserialize(args.get(1).context("Missing selection")?)?;
                let session = selection.session.clone();
                let items = selection.items()?;
                ensure!(
                    core.file_session(connection)? == session,
                    "SSH connection closed"
                );
                let mut queues = self.queues.lock();
                let queue = queues.entry(connection.to_owned()).or_default();
                let ids = items.iter().map(|item| item.id.clone()).collect();
                queue
                    .history
                    .extend(items.into_iter().map(|item| (item.id.clone(), item)));
                queue.enqueue(core, connection, ids);
            }
            "transfer-retry" | "transfer-answer" | "transfer-cancel" | "transfer-clear" => {
                let mut queues = self.queues.lock();
                let Some(queue) = queues.get_mut(connection) else {
                    return Ok(Value::Null);
                };
                match method {
                    "transfer-retry" => {
                        let id = key()?;
                        let item = queue.history.get_mut(id).context("Missing transfer")?;
                        ensure!(item.can_retry(), "Cannot retry transfer");
                        item.tab_id = None;
                        item.status = Status::Queued;
                        item.bytes = 0;
                        item.started = 0;
                        item.finished = None;
                        item.error = None;
                        queue.enqueue(core, connection, VecDeque::from([id.to_owned()]));
                    }
                    "transfer-answer" => {
                        let id = key()?;
                        let answer = Answer::deserialize(args.get(2).context("Missing answer")?)?;
                        if let Some(active) = &mut queue.active
                            && active.id == id
                            && let Some(sender) = active.answer.take()
                        {
                            let _ = sender.send(answer);
                        }
                    }
                    "transfer-cancel" => queue.cancel(core, connection, key()?),
                    _ => {
                        queue.history.retain(|_, item| item.finished.is_none());
                        core.emit(json!({"type":"transfer-clear","connectionId":connection}));
                    }
                }
            }
            _ => bail!("Unknown transfer request"),
        }
        Ok(Value::Null)
    }
}

async fn worker(core: Core, connection: String) {
    loop {
        let (id, path, to, upload, cancel, choice) = {
            let mut queues = core.transfers().queues.lock();
            let queue = queues.get_mut(&connection).unwrap();
            while queue
                .pending
                .front()
                .is_some_and(|batch| batch.ids.is_empty())
            {
                queue.pending.pop_front();
            }
            let Some(batch) = queue.pending.front_mut() else {
                queue.worker_done.take().unwrap().cancel();
                return;
            };
            let id = batch.ids.pop_front().unwrap();
            let cancel = CancellationToken::new();
            queue.active = Some(Active {
                id: id.clone(),
                cancel: cancel.clone(),
                answer: None,
            });
            let item = &mut queue.history[&id];
            item.status = if item.upload {
                Status::Uploading
            } else {
                Status::Downloading
            };
            item.started = now();
            let job = (
                id.clone(),
                item.path.clone(),
                item.to.clone(),
                item.upload,
                cancel,
                batch.choice,
            );
            queue.update(&core, &connection, &id);
            job
        };
        let mut job = CopyJob::new(&core, &connection, &id, cancel);
        job.choice = choice;
        let result = job.transfer(&path, &to, upload).await;
        let mut queues = core.transfers().queues.lock();
        let queue = queues.get_mut(&connection).unwrap();
        queue.active = None;
        if let Some(batch) = queue.pending.front_mut() {
            batch.choice = job.choice;
        }
        job.finish(queue, result);
    }
}
