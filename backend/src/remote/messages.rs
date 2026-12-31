use std::collections::HashSet;

use anyhow::{Result, anyhow, ensure};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use url::Url;

// Optional fields may be absent, but the helper never sends null.
fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Commands {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub resume: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub takeover: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub stop: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Session {
    pub source: String,
    pub key: String,
    label: String,
    group: String,
    detail: String,
    pub attached: bool,
    pub(super) commands: Commands,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Session {
    pub fn identity(&self) -> Value {
        json!({"key":self.key, "label":self.label, "group":self.group})
    }

    pub(super) fn info(&self, terminal: Option<&str>) -> Value {
        let mut info = self.identity();
        info["source"] = self.source.clone().into();
        info["detail"] = self.detail.clone().into();
        info["canResume"] = (terminal.is_none() && self.command(false).is_some()).into();
        info["canTakeOver"] = (terminal.is_none() && self.commands.takeover.is_some()).into();
        info["canStop"] = self.commands.stop.is_some().into();
        info["action"] = if let Some(id) = terminal {
            info["terminalId"] = id.into();
            "goTo"
        } else if self.attached {
            "takeOver"
        } else if self.error.is_some() {
            "retry"
        } else {
            "resume"
        }
        .into();
        if let Some(error) = &self.error {
            info["error"] = error.clone().into();
        }
        info
    }

    pub(super) fn command(&self, takeover: bool) -> Option<&str> {
        if takeover {
            self.commands
                .takeover
                .as_deref()
                .or(self.commands.resume.as_deref())
        } else if self.attached {
            None
        } else {
            self.commands.resume.as_deref()
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Failure {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub source: Option<String>,
    pub message: String,
}

#[derive(Default, Debug, Deserialize, Serialize)]
pub(super) struct Snapshot {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    more: Option<bool>,
    pub sources: Vec<String>,
    pub sessions: Vec<Session>,
    pub errors: Vec<Failure>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Transfer {
    pub received_bytes: u64,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub total_bytes: Option<u64>,
}

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct Content {
    text: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    prompt: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct View {
    kind: String,
    pub(super) url: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct ApplicationError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub(super) enum Message {
    #[serde(rename = "helper.ready")]
    Ready { pid: u32 },
    #[serde(rename = "monitor.sample")]
    Monitor { sample: Box<super::monitor::Sample> },
    #[serde(rename = "sessions.snapshot")]
    Snapshot(Snapshot),
    #[serde(rename = "applications.spawned")]
    Spawned { launch_id: String, pid: u32 },
    #[serde(rename = "applications.progress")]
    Progress {
        launch_id: String,
        phase: Phase,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        component: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        release: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        using_cached_release: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        transfer: Option<Transfer>,
    },
    #[serde(rename = "applications.consent")]
    Consent {
        launch_id: String,
        consent_id: String,
        content: Content,
    },
    #[serde(rename = "applications.ready")]
    Browser {
        launch_id: String,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        release: Option<String>,
        view: View,
    },
    #[serde(rename = "applications.ended")]
    Ended {
        launch_id: String,
        reason: Reason,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        exit_code: Option<i64>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        error: Option<ApplicationError>,
    },
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Phase {
    Checking,
    Downloading,
    Extracting,
    Starting,
    Loading,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Reason {
    Cancelled,
    Stopped,
    Exited,
    Failed,
}

fn valid_launch(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

const INVALID: &str = "Invalid helper message";

fn key(value: &str) -> bool {
    (1..=4096).contains(&value.encode_utf16().count())
}

fn printable(text: &mut String, max: usize) -> Result<()> {
    ensure!(text.encode_utf16().count() <= max, INVALID);
    *text = text.replace(
        |c: char| c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'),
        " ",
    );
    Ok(())
}

impl Message {
    pub fn launch_id(&self) -> Option<&str> {
        match self {
            Self::Spawned { launch_id, .. }
            | Self::Progress { launch_id, .. }
            | Self::Consent { launch_id, .. }
            | Self::Browser { launch_id, .. }
            | Self::Ended { launch_id, .. } => Some(launch_id),
            _ => None,
        }
    }

    fn validate(&mut self) -> Result<()> {
        ensure!(self.launch_id().is_none_or(valid_launch), INVALID);
        match self {
            Self::Ready { pid } | Self::Spawned { pid, .. } => {
                ensure!((1..=i32::MAX as u32).contains(pid), INVALID)
            }
            Self::Progress {
                component, release, ..
            } => {
                ensure!(release.as_deref().is_none_or(key), INVALID);
                if let Some(component) = component {
                    ensure!(!component.is_empty(), INVALID);
                    printable(component, 128)?;
                }
            }
            Self::Consent {
                consent_id,
                content,
                ..
            } => {
                ensure!(key(consent_id) && !content.text.is_empty(), INVALID);
                ensure!(
                    content
                        .prompt
                        .as_ref()
                        .is_none_or(|p| p.encode_utf16().count() <= 4096),
                    INVALID
                );
            }
            Self::Browser { view, release, .. } => {
                ensure!(
                    view.kind == "browser" && release.as_deref().is_none_or(key),
                    INVALID
                );
                let url = Url::parse(&view.url).map_err(|_| anyhow!(INVALID))?;
                ensure!(
                    matches!(url.scheme(), "http" | "https")
                        && matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
                        && url.username().is_empty()
                        && url.password().is_none(),
                    INVALID
                );
            }
            Self::Ended { error, .. } => {
                if let Some(error) = error {
                    ensure!(key(&error.code), INVALID);
                    printable(&mut error.message, 2048)?;
                }
            }
            Self::Monitor { .. } => {}
            Self::Snapshot(snapshot) => {
                ensure!(
                    snapshot.more != Some(false) && snapshot.sources.iter().all(|s| key(s)),
                    INVALID
                );
                for record in &mut snapshot.sessions {
                    ensure!(key(&record.source) && key(&record.key), INVALID);
                    printable(&mut record.label, 4096)?;
                    printable(&mut record.group, 128)?;
                    printable(&mut record.detail, 4096)?;
                    let c = &record.commands;
                    for command in [&c.resume, &c.takeover, &c.stop].into_iter().flatten() {
                        ensure!(
                            (1..=32768).contains(&command.encode_utf16().count())
                                && !command.contains('\0'),
                            INVALID
                        );
                    }
                }
                for error in &mut snapshot.errors {
                    ensure!(error.source.as_deref().is_none_or(key), INVALID);
                    printable(&mut error.message, 1024)?;
                }
            }
        }
        Ok(())
    }
}

// A channel owns its unfinished snapshot. Application events may arrive between parts.
#[derive(Default)]
pub(super) struct Reader {
    pending: Snapshot,
    keys: HashSet<String>,
}

impl Reader {
    pub fn read(&mut self, line: &[u8]) -> Result<Option<Message>> {
        let mut message: Message = serde_json::from_slice(line).map_err(|_| anyhow!(INVALID))?;
        message.validate()?;
        let Message::Snapshot(part) = message else {
            return Ok(Some(message));
        };
        for session in &part.sessions {
            ensure!(
                self.keys.insert(session.key.clone()),
                "Invalid session snapshot"
            );
        }
        self.pending.sources.extend(part.sources);
        self.pending.sessions.extend(part.sessions);
        self.pending.errors.extend(part.errors);
        if part.more.is_some() {
            return Ok(None);
        }
        let snapshot = std::mem::take(&mut self.pending);
        self.keys.clear();
        let sources: HashSet<_> = snapshot.sources.iter().collect();
        ensure!(
            snapshot
                .sessions
                .iter()
                .all(|s| sources.contains(&s.source)),
            "Invalid session snapshot"
        );
        Ok(Some(Message::Snapshot(snapshot)))
    }
}
