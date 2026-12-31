mod copy;

use crate::{Core, id, now};
use anyhow::{Context, Result, bail, ensure};
use copy::CopyJob;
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
    publications: HashMap<String, Publication>,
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

#[derive(Default, Clone)]
struct Publication {
    cancel: CancellationToken,
    done: CancellationToken,
}

#[derive(Serialize, PartialEq, Eq, Clone, Copy)]
enum Status {
    Queued,
    Transferring,
    Completed,
    Skipped,
    Cancelled,
    Failed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Transfer {
    id: String,
    upload: bool,
    via_link: bool,
    path: String,
    to: String,
    entry: Value,
    status: Status,
    bytes: u64,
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

#[derive(Deserialize)]
struct Destination {
    remote: bool,
    path: String,
    #[serde(default)]
    replace: bool,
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

fn child(directory: &str, name: &str) -> Result<String> {
    ensure!(
        !matches!(name, "" | "." | "..") && !name.contains(['/', '\0']),
        "Invalid file name"
    );
    Ok(format!("{}/{name}", directory.trim_end_matches('/')))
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
                    upload: self.upload,
                    via_link: self.via_link,
                    path: child(&self.source, &entry.name)?,
                    to: child(&self.target, &entry.name)?,
                    entry: json!(entry),
                    status: Status::Queued,
                    bytes: 0,
                    started: 0,
                    finished: None,
                    error: None,
                    conflict: None,
                    expired: false,
                })
            })
            .collect()
    }
}

impl Queue {
    fn event<'a>(&self, connection: &str, items: impl Iterator<Item = &'a Transfer>) -> Value {
        json!({"type":"transfer-update","connectionId":connection,"completedBytes":self.completed_bytes,
               "items":items.collect::<Vec<_>>()})
    }

    fn update(&self, core: &Core, connection: &str, id: &str) {
        core.emit(self.event(connection, std::iter::once(&self.history[id])));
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
        if let Some(browser) = self.publications.get(id) {
            browser.cancel.cancel();
        } else if let Some(active) = &self.active
            && active.id == id
        {
            active.cancel.cancel();
        } else if let Some(item) = self.history.get_mut(id)
            && item.status == Status::Queued
        {
            for batch in &mut self.pending {
                batch.ids.retain(|queued| queued != id);
            }
            item.status = Status::Cancelled;
            item.finished = Some(now());
            self.update(core, connection, id);
        }
    }

    fn stop(&mut self) -> Vec<CancellationToken> {
        self.pending.clear();
        for item in self.history.values_mut() {
            item.expired = true;
            if item.status == Status::Queued {
                item.status = Status::Cancelled;
                item.finished = Some(now());
            }
        }
        if let Some(active) = &self.active {
            active.cancel.cancel();
        }
        let mut draining = Vec::from_iter(self.worker_done.clone());
        for publication in self.publications.values() {
            publication.cancel.cancel();
            draining.push(publication.done.clone());
        }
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

    pub async fn disconnect(&self, connection: &str) {
        let draining = self
            .queues
            .lock()
            .get_mut(connection)
            .map(Queue::stop)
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
            "transfer-publish" => {
                let download = key()?;
                let path = args
                    .get(2)
                    .and_then(Value::as_str)
                    .context("Missing path")?;
                let destination =
                    Destination::deserialize(args.get(3).context("Missing destination")?)?;
                let publication = Publication::default();
                self.queues
                    .lock()
                    .entry(connection.to_owned())
                    .or_default()
                    .publications
                    .insert(download.to_owned(), publication.clone());
                // A dropped desktop request must still finish or discard its staged writer.
                let core = core.clone();
                let (connection, download, path) =
                    (connection.to_owned(), download.to_owned(), path.to_owned());
                tokio::spawn(async move {
                    let _done = publication.done.drop_guard();
                    let mut job = CopyJob::new(&core, &connection, &download, publication.cancel);
                    let result = job.publish(&path, destination).await;
                    if let Some(queue) = core.transfers().queues.lock().get_mut(&connection) {
                        queue.publications.remove(&download);
                    }
                    if result.is_err() && job.cancel.is_cancelled() {
                        bail!("Cancelled");
                    }
                    result
                })
                .await??;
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
                        ensure!(
                            !item.expired
                                && matches!(item.status, Status::Cancelled | Status::Failed),
                            "Cannot retry transfer"
                        );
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
            item.status = Status::Transferring;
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
        let item = &mut queue.history[&id];
        item.conflict = None;
        item.bytes = job.bytes;
        item.finished = Some(now());
        item.status = match result {
            Ok(true) => {
                if job.skipped > 0 {
                    item.error = Some(format!("{} skipped", job.skipped));
                }
                Status::Completed
            }
            Ok(false) => Status::Skipped,
            Err(_) if job.cancel.is_cancelled() => Status::Cancelled,
            Err(error) => {
                item.error = Some(error.to_string());
                Status::Failed
            }
        };
        queue.completed_bytes += job.committed;
        queue.update(&core, &connection, &id);
    }
}
