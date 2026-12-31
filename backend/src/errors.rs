use crate::{Core, now};
use anyhow::{Context, Result, bail, ensure};
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::VecDeque, sync::Arc};

const MESSAGE_LIMIT: usize = 16384;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Report<'a> {
    source: &'a str,
    message: &'a str,
    #[serde(default)]
    connection_id: &'a str,
    #[serde(default)]
    label: &'a str,
}

fn client_report(input: &Value) -> Result<Value> {
    ensure!(input.is_object(), "Invalid error report");
    let report = Report::deserialize(input)?;
    ensure!(
        (1..=64).contains(&report.source.encode_utf16().count())
            && (1..=MESSAGE_LIMIT).contains(&report.message.encode_utf16().count())
            && report.connection_id.encode_utf16().count() <= 256
            && report.label.encode_utf16().count() <= 4096,
        "Invalid error report"
    );
    let mut entry = input.clone();
    if report.connection_id.is_empty() {
        entry["label"] = json!("App");
    }
    Ok(entry)
}

fn prepare(mut entry: Value) -> Value {
    if let Value::String(message) = &mut entry["message"]
        && message.len() > MESSAGE_LIMIT
    {
        let mut units = 0;
        for (end, ch) in message.char_indices() {
            units += ch.len_utf16();
            if units > MESSAGE_LIMIT {
                message.truncate(end);
                break;
            }
        }
    }
    entry.as_object_mut().unwrap().retain(|_, v| !v.is_null());
    if entry["label"].is_null() {
        entry["label"] = match entry["connectionId"].as_str() {
            None | Some("") => json!("App"),
            _ => json!("Connection"),
        };
    }
    entry
}

#[derive(Default)]
struct Log {
    next_id: u64,
    current: IndexMap<String, Value>,
    history: VecDeque<Value>,
    pending: bool,
}

impl Log {
    fn snapshot(&self) -> Value {
        json!({"current": self.current.values().collect::<Vec<_>>(), "history": self.history})
    }

    fn add(&mut self, mut entry: Value, kind: &str, time: u64) {
        self.next_id += 1;
        entry["id"] = self.next_id.into();
        entry["kind"] = kind.into();
        entry["time"] = time.into();
        entry["lastTime"] = time.into();
        entry["count"] = 1.into();
        self.history.push_back(entry);
        if self.history.len() > 200 {
            self.history.pop_front();
        }
    }

    fn report(&mut self, entry: Value, time: u64) {
        let entry = prepare(entry);
        if let Some(last) = self.history.back_mut()
            && last["kind"] == "event"
            && last["source"] == entry["source"]
            && last["connectionId"] == entry["connectionId"]
            && last["message"] == entry["message"]
        {
            last["count"] = (last["count"].as_u64().unwrap() + 1).into();
            last["lastTime"] = time.into();
        } else {
            self.add(entry, "event", time);
        }
    }

    fn set_current(&mut self, key: &str, entry: Option<Value>) -> bool {
        let entry = entry.map(prepare);
        match (self.current.get(key), &entry) {
            (None, None) => return false,
            (Some(old), Some(new))
                if ["message", "connectionId", "terminalId", "label"]
                    .iter()
                    .all(|&field| old[field] == new[field]) =>
            {
                return false;
            }
            _ => {}
        }
        if let Some(old) = self.current.shift_remove(key)
            && let Some(record) = self.history.iter_mut().rev().find(|e| e["id"] == old["id"])
        {
            record["resolvedAt"] = now().into();
        }
        if let Some(entry) = entry {
            self.add(entry, "current", now());
            self.current
                .insert(key.into(), self.history.back().unwrap().clone());
        }
        true
    }
}

#[derive(Default)]
pub struct Errors(Arc<Mutex<Log>>);

impl Errors {
    pub fn snapshot(&self) -> Value {
        self.0.lock().snapshot()
    }

    pub fn replay(&self, core: &Core) {
        let log = self.0.lock();
        core.emit(json!({"type":"errors","log":log.snapshot(),"initial":true}));
    }

    fn notify(&self, core: &Core, log: &mut Log) {
        if log.pending {
            return;
        }
        log.pending = true;
        let errors = self.0.clone();
        let core = core.clone();
        tokio::spawn(async move {
            let mut log = errors.lock();
            log.pending = false;
            let mut event = json!({"type": "errors"});
            event["log"] = log.snapshot();
            core.emit(event);
        });
    }

    pub fn report(&self, core: &Core, mut entry: Value) {
        if entry["label"].is_null()
            && let Some(id) = entry["connectionId"].as_str()
            && !id.is_empty()
        {
            entry["label"] = json!(core.label(id));
        }
        let mut log = self.0.lock();
        log.report(entry, now());
        self.notify(core, &mut log);
    }

    pub fn set_current(&self, core: &Core, key: &str, entry: Option<Value>) {
        let mut log = self.0.lock();
        if log.set_current(key, entry) {
            self.notify(core, &mut log);
        }
    }

    pub fn request(&self, core: &Core, method: &str, args: &[Value]) -> Result<Value> {
        match method {
            "report-error" => {
                let input = args.first().context("Invalid error report")?;
                self.report(core, client_report(input)?);
            }
            "clear-errors" => {
                let mut log = self.0.lock();
                log.history.clear();
                self.notify(core, &mut log);
            }
            _ => bail!("Unsupported operation: {method}"),
        }
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_problems_resolve_independently_and_keep_each_episode() {
        let mut log = Log::default();
        let config = json!({"source":"config", "message":"bad config"});
        let problem = |id| json!({"source":"webgl", "message":"disabled", "connectionId":"a", "terminalId":id});
        assert!(!log.set_current("config", None));
        assert!(log.set_current("config", Some(config.clone())));
        log.set_current("first", Some(problem("first")));
        log.set_current("second", Some(problem("second")));
        let before = log.snapshot();
        assert!(!log.set_current("config", Some(config.clone())));
        log.set_current("config", None);
        log.set_current("config", Some(config));
        log.set_current(
            "config",
            Some(json!({"source":"config", "message":"different"})),
        );
        assert!(!log.set_current("first", Some(problem("first"))));
        log.set_current("first", None);
        assert_eq!(log.history.len(), 5);
        assert_eq!(log.history[0]["label"], "App");
        assert_eq!(log.history[1]["label"], "Connection");
        for i in [0, 1, 3] {
            assert!(log.history[i]["resolvedAt"].is_number());
        }
        assert!(before["current"][0].get("resolvedAt").is_none());
        assert!(before["history"][0].get("resolvedAt").is_none());
        assert_ne!(log.history[0]["id"], log.history[3]["id"]);
        assert_eq!(
            log.snapshot()["current"],
            json!([log.history[2], log.history[4]])
        );
    }

    #[test]
    fn only_consecutive_events_with_matching_source_connection_and_message_merge() {
        let mut log = Log::default();
        let event = json!({"source":"clipboard", "connectionId":"a", "message":"copy failed", "label":"Alpha"});
        log.report(event.clone(), 1);
        let mut changed = event.clone();
        changed["label"] = json!("New label");
        log.report(changed, 2);
        assert_eq!(
            log.history[0],
            json!({
                "id":1, "kind":"event", "source":"clipboard", "connectionId":"a", "message":"copy failed",
                "label":"Alpha", "time":1, "lastTime":2, "count":2
            })
        );
        for key in ["connectionId", "source", "message"] {
            let mut changed = event.clone();
            changed[key] = json!("b");
            log.report(changed, 3);
            log.report(event.clone(), 4);
        }
        assert_eq!(log.history.len(), 7);
        assert_eq!(log.history[6]["count"], 1);
        assert!(log.current.is_empty());
        log.set_current("clipboard", Some(event.clone()));
        log.report(event, 5);
        assert_eq!(log.history.len(), 9);
    }

    #[test]
    fn truncation_keeps_whole_characters_and_groups_by_displayed_text() {
        let mut log = Log::default();
        let prefix = "x".repeat(MESSAGE_LIMIT - 1);
        for suffix in ["a", "b"] {
            log.report(
                json!({"source":"test", "message":format!("{prefix}\u{10400}{suffix}")}),
                1,
            );
        }
        for suffix in ["a", "b"] {
            log.set_current(
                "config",
                Some(json!({"source":"config", "message":format!("{prefix}\u{10400}{suffix}")})),
            );
        }
        assert_eq!(log.history.len(), 2);
        assert_eq!(log.history[0]["message"], prefix);
        assert_eq!(log.history[0]["count"], 2);
        assert_eq!(log.current["config"]["message"], prefix);
    }

    #[test]
    fn client_reports_accept_only_the_public_fields_and_utf16_lengths() {
        let valid = json!({
            "source":"a".repeat(64), "message":"\u{10400}".repeat(MESSAGE_LIMIT / 2),
            "connectionId":"c".repeat(256), "label":"l".repeat(4096)
        });
        assert_eq!(client_report(&valid).unwrap(), valid);
        for key in ["source", "message", "connectionId", "label"] {
            let mut bad = valid.clone();
            bad[key] = json!(format!("{}x", valid[key].as_str().unwrap()));
            assert!(client_report(&bad).is_err());
            bad[key] = Value::Null;
            assert!(client_report(&bad).is_err());
        }
        for invalid in [
            json!({"source":"", "message":"x"}),
            json!({"source":"test", "message":""}),
            json!({"source":"test", "message":"x", "terminalId":"a"}),
            json!(["test", "x"]),
        ] {
            assert!(client_report(&invalid).is_err());
        }
    }

    #[tokio::test]
    async fn bursts_emit_one_snapshot_and_current_problems_survive_trimming_and_clearing() {
        let root = tempfile::tempdir().unwrap();
        let core = Core::new(root.path().into(), json!({})).unwrap();
        let mut events = core.subscribe();
        let errors = Errors::default();
        let config = json!({"source":"config", "message":"bad config"});
        errors.set_current(&core, "config", Some(config.clone()));
        for i in 1..=1000 {
            errors.report(
                &core,
                json!({"source":"test", "message":format!("failure {i}")}),
            );
        }
        assert!(events.is_empty());
        let event = events.recv().await.unwrap();
        assert_eq!(event["type"], "errors");
        assert_eq!(event["log"], errors.snapshot());
        let history = event["log"]["history"].as_array().unwrap();
        assert_eq!(history.len(), 200);
        assert_eq!(history[0]["id"], 802);
        assert_eq!(history[199]["id"], 1001);
        errors.set_current(&core, "config", Some(config));
        tokio::task::yield_now().await;
        assert!(events.is_empty());
        errors.request(&core, "clear-errors", &[]).unwrap();
        let cleared = events.recv().await.unwrap();
        assert_eq!(cleared["log"]["history"], json!([]));
        assert_eq!(cleared["log"]["current"][0]["id"], 1);
        errors.set_current(&core, "config", None);
        assert_eq!(
            events.recv().await.unwrap()["log"],
            json!({"current":[], "history":[]})
        );
        let report = json!({"source":"test", "message":"failure", "label":"ignored"});
        assert_eq!(
            errors.request(&core, "report-error", &[report]).unwrap(),
            Value::Null
        );
        let latest = events.recv().await.unwrap();
        let entry = &latest["log"]["history"][0];
        assert_eq!(entry["id"], 1002);
        assert_eq!(entry["label"], "App");
        assert!(entry.get("connectionId").is_none());
    }

    #[tokio::test]
    async fn reports_keep_explicit_connection_labels_after_disconnect() {
        let root = tempfile::tempdir().unwrap();
        let core = Core::new(root.path().into(), json!({})).unwrap();
        let errors = Errors::default();
        let mut entry = json!({"source":"link", "connectionId":"closed", "message":"failure"});
        errors
            .request(&core, "report-error", &[entry.clone()])
            .unwrap();
        entry["message"] = json!("other failure");
        entry["label"] = json!("Alpha");
        errors.request(&core, "report-error", &[entry]).unwrap();
        let log = errors.snapshot();
        assert_eq!(log["history"][0]["label"], "Connection");
        assert_eq!(log["history"][1]["label"], "Alpha");
    }
}
