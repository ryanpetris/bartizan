use super::{CopyJob, Queue, Status, Transfer};
use crate::{Core, now};
use serde::Deserialize;
use serde_json::json;
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NewDownload {
    workspace_id: String,
    tab_id: Option<String>,
    source: String,
    name: String,
    total: Option<u64>,
    pub(super) staged: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Report {
    bytes: u64,
    total: Option<u64>,
    state: State,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Progressing,
    Completed(String),
    Cancelled,
    Interrupted,
}

#[derive(Deserialize)]
pub(super) struct Destination {
    pub remote: bool,
    pub path: String,
    pub replace: bool,
}

#[derive(Default)]
pub(super) struct Download {
    staged: Option<String>,
    replace: bool,
    pub cancel: CancellationToken,
    pub done: CancellationToken,
}

impl Queue {
    pub(super) fn start_download(
        &mut self,
        core: &Core,
        connection: &str,
        id: &str,
        new: NewDownload,
    ) -> CancellationToken {
        let download = Download {
            staged: new.staged,
            ..Download::default()
        };
        let done = download.done.clone();
        let entry = super::Entry {
            name: new.name,
            kind: "file".into(),
            size: new.total,
        };
        self.history.insert(
            id.into(),
            Transfer {
                id: id.into(),
                workspace_id: Some(new.workspace_id),
                tab_id: new.tab_id,
                path: new.source,
                entry: json!(entry),
                status: Status::Choosing,
                started: now(),
                download: Some(download),
                ..Transfer::default()
            },
        );
        self.update(core, connection, id);
        done
    }

    pub(super) fn report(&mut self, core: &Core, connection: &str, id: &str, report: Report) {
        let Some(item) = self.history.get_mut(id) else {
            return;
        };
        let Some(download) = &mut item.download else {
            return;
        };
        if matches!(report.state, State::Progressing) && item.entry["size"].as_u64() == report.total
        {
            self.progress(core, connection, id, report.bytes);
            return;
        }
        item.bytes = report.bytes;
        if let Some(size) = report.total {
            item.entry["size"] = json!(size);
        }
        match report.state {
            State::Progressing => {}
            State::Cancelled => item.finish(Status::Cancelled),
            State::Interrupted => item.finish(Status::Failed),
            State::Completed(path) => {
                download.staged = Some(path);
                if item.status == Status::Downloading {
                    self.publish(core, connection, id);
                }
            }
        }
        self.update(core, connection, id);
    }

    pub(super) fn save(&mut self, core: &Core, connection: &str, id: &str, target: Destination) {
        let Some(item) = self.history.get_mut(id) else {
            return;
        };
        if item.status != Status::Choosing {
            return;
        }
        item.started = now();
        item.upload = target.remote;
        item.entry["name"] = json!(target.path.rsplit('/').next().unwrap());
        item.to = target.path;
        item.status = Status::Downloading;
        let download = item.download.as_mut().unwrap();
        download.replace = target.replace;
        if download.staged.is_some() {
            self.publish(core, connection, id);
        }
        self.update(core, connection, id);
    }

    // Chromium can finish before the user chooses a destination.
    fn publish(&mut self, core: &Core, connection: &str, id: &str) {
        let item = &mut self.history[id];
        item.status = if item.upload {
            Status::Uploading
        } else {
            Status::Saving
        };
        item.started = now();
        if item.bytes > 0 {
            item.entry["size"] = json!(item.bytes);
        }
        item.bytes = 0;
        let download = item.download.as_mut().unwrap();
        let path = download.staged.take().unwrap();
        let cancel = download.cancel.clone();
        let target = Destination {
            remote: item.upload,
            path: item.to.clone(),
            replace: download.replace,
        };
        let (core, connection, id) = (core.clone(), connection.to_owned(), id.to_owned());
        tokio::spawn(async move {
            let mut job = CopyJob::new(&core, &connection, &id, cancel);
            let result = job.publish(&path, target).await;
            let mut queues = core.transfers().queues.lock();
            let queue = queues.get_mut(&connection).unwrap();
            job.finish(queue, result.map(|_| true));
        });
    }
}
