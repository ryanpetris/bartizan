use super::{
    State,
    messages::{Message, Phase, Reason, Transfer, valid_launch},
};
use anyhow::{Result, bail, ensure};
use serde::Serialize;

pub(super) const HELPER_NAME: &str = "Bartizan Helper";

#[derive(Serialize)]
pub(super) struct Process {
    pub id: String,
    name: &'static str,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip)]
    consent: Option<String>,
    #[serde(skip)]
    declined: bool,
}

impl Process {
    pub fn new(id: &str, name: &'static str) -> Self {
        Self {
            id: id.to_owned(),
            name,
            status: "starting",
            pid: None,
            message: None,
            consent: None,
            declined: false,
        }
    }

    fn active(&self) -> bool {
        self.name != HELPER_NAME && self.status != "failed"
    }

    fn fail(&mut self, message: &str) {
        self.status = "failed";
        self.pid = None;
        self.message = Some(message.to_owned());
        self.consent = None;
    }
}

impl State {
    pub(super) fn needed(&self) -> bool {
        self.sessions.is_some() || self.processes.values().any(Process::active)
    }

    pub(super) fn start_application(&mut self, launch: &str, application: &str) -> Result<()> {
        ensure!(
            valid_launch(launch) && !self.processes.contains_key(launch),
            "Invalid application launch"
        );
        let name = match application {
            "vscode" => "Visual Studio Code Server",
            "t3" => "T3 Code Launcher",
            _ => bail!("Unknown application"),
        };
        self.processes
            .insert(launch.to_owned(), Process::new(launch, name));
        Ok(())
    }

    pub(super) fn stop_application(&mut self, launch: &str, navigation_failed: bool) -> bool {
        let Some(process) = self.processes.get_mut(launch) else {
            return false;
        };
        if process.name == HELPER_NAME || process.status == "stopping" {
            return false;
        }
        if process.status == "failed" {
            self.processes.shift_remove(launch);
            return false;
        }
        if navigation_failed {
            process.fail("Could not open application");
        } else {
            process.status = "stopping";
            process.message = None;
        }
        true
    }

    pub(super) fn respond(&mut self, launch: &str, consent: &str, accepted: bool) -> Result<()> {
        let Some(process) = self
            .processes
            .get_mut(launch)
            .filter(|p| p.consent.as_deref() == Some(consent))
        else {
            bail!("Consent request expired")
        };
        process.declined = !accepted;
        process.consent = None;
        if accepted {
            process.message = None
        }
        Ok(())
    }

    pub(super) fn fail_applications(&mut self, message: &str) {
        self.processes.retain(|_, process| {
            if !process.active() {
                return true;
            }
            if process.status == "stopping" || process.declined {
                return false;
            }
            process.fail(message);
            true
        });
    }

    pub(super) fn application_event(&mut self, message: &Message) {
        let Some(id) = message.launch_id() else {
            return;
        };
        let Some(process) = self.processes.get_mut(id).filter(|p| p.active()) else {
            return;
        };
        let closing = process.status == "stopping";
        match message {
            Message::Spawned { pid, .. } => {
                process.pid = Some(*pid);
                if !closing {
                    process.status = "running"
                }
            }
            Message::Ended {
                reason,
                error,
                exit_code,
                ..
            } => {
                if !closing && matches!(reason, Reason::Failed) {
                    let text = match (error, exit_code) {
                        (Some(error), _) => error.message.clone(),
                        (None, Some(code)) => format!("Exit code {code}"),
                        (None, None) => "Exit code unknown".to_owned(),
                    };
                    process.fail(&text);
                } else {
                    self.processes.shift_remove(id);
                }
            }
            Message::Progress {
                phase,
                component,
                transfer,
                ..
            } if !closing => {
                process.consent = None;
                process.message = Some(progress(phase, component.as_deref(), transfer.as_ref()));
            }
            Message::Consent { consent_id, .. } if !closing => {
                process.consent = Some(consent_id.clone());
                process.message = Some("Awaiting Approval".into());
            }
            Message::Browser { .. } if !closing => {
                process.consent = None;
                process.status = "running";
                process.message = None;
            }
            _ => {}
        }
    }
}

fn progress(phase: &Phase, component: Option<&str>, transfer: Option<&Transfer>) -> String {
    let mut text = match phase {
        Phase::Checking => "Checking for updates",
        Phase::Downloading => "Downloading",
        Phase::Extracting => "Unpacking",
        Phase::Starting => "Starting",
        Phase::Loading => "Loading",
    }
    .to_owned();
    if let Some(component) = component.filter(|_| !matches!(phase, Phase::Checking)) {
        text.push(' ');
        text.push_str(component);
    }
    if let Some(transfer) = transfer {
        text.push_str(" \u{b7} ");
        text.push_str(&format_bytes(transfer.received_bytes));
        if let Some(total) = transfer.total_bytes.filter(|n| *n != 0) {
            text.push_str(" of ");
            text.push_str(&format_bytes(total));
        }
    }
    text
}

fn format_bytes(bytes: u64) -> String {
    let mut value = bytes as f64;
    let mut unit = "B";
    for label in ["KB", "MB", "GB", "TB"] {
        if value < 1000.0 {
            break;
        }
        value /= 1000.0;
        unit = label;
    }
    if unit != "B" && value < 10.0 {
        // The renderer rounds an exact half-tenth up. Rust rounds to even.
        if value.fract() == 0.25 {
            value = value.next_up();
        }
        format!("{value:.1} {unit}")
    } else {
        format!("{} {unit}", value.round())
    }
}
