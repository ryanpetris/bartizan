use super::{
    Remote, State,
    channel::{DISCONNECTED, Receipt},
    messages::{ApplicationError, Message, Phase, Reason},
};
use crate::{Connection, Core, id};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

pub(super) const NAVIGATION_FAILED: &str = "Could not open application";

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Builtin {
    Vscode,
    T3,
}

pub(super) struct Application {
    kind: Builtin,
    launch: String,
    event: Message,
    page: Option<&'static str>,
    arrived: bool,
    signed_in: bool,
    relaunching: bool,
    restarts: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
enum Navigation {
    Failed,
    Page {
        loading: bool,
        loaded: bool,
        committed: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Navigate,
    Reload,
}

fn progress(launch: &str, phase: Phase) -> Message {
    Message::Progress {
        launch_id: launch.to_owned(),
        phase,
        component: None,
        release: None,
        using_cached_release: None,
        transfer: None,
    }
}

impl Application {
    fn publish(&self, core: &Core, connection: &str, workspace: &str, action: Option<Action>) {
        let mut state = json!({"application":self.kind,"event":self.event});
        if let Some(page) = self.page {
            state["page"] = json!(page);
        }
        core.emit(
            json!({"type":"application","connectionId":connection,"workspaceId":workspace,
            "state":state,"action":action}),
        );
    }

    fn fail(&mut self, message: &str, declined: bool) {
        self.event = Message::Ended {
            launch_id: self.launch.clone(),
            reason: if declined {
                Reason::Cancelled
            } else {
                Reason::Failed
            },
            exit_code: None,
            error: (!declined).then(|| ApplicationError {
                code: "connection_failed".into(),
                message: message.to_owned(),
            }),
        };
    }

    fn ended(&self) -> bool {
        matches!(self.event, Message::Ended { .. })
    }

    fn observe(&mut self, loading: bool, loaded: bool, launch: Url, committed: &str) -> bool {
        let page = Url::parse(committed)
            .ok()
            .filter(|page| page.origin() == launch.origin());
        self.arrived |= page
            .as_ref()
            .is_some_and(|page| page.path() == launch.path());
        self.signed_in = self.arrived && page.is_some_and(|page| page.path() != launch.path());
        if self.signed_in {
            self.restarts = 0;
        }
        let previous = self.page;
        if previous != Some("open") {
            if loading {
                self.page = Some("loading");
            } else if previous == Some("loading") && loaded {
                self.page = Some("open");
            }
        }
        self.page != previous
    }
}

impl State {
    fn launch(
        &mut self,
        core: &Core,
        connection: &str,
        ssh: Connection,
        workspace: &str,
        kind: Builtin,
        restarts: u8,
    ) {
        let launch = id();
        let phase = self.start_application(&launch, kind);
        self.ensure_helper(core, connection, ssh);
        let app = Application {
            kind,
            launch: launch.clone(),
            event: progress(&launch, phase),
            page: None,
            arrived: false,
            signed_in: false,
            relaunching: false,
            restarts,
        };
        app.publish(core, connection, workspace, None);
        self.applications.insert(workspace.to_owned(), app);
        let _ = self.application_command(
            core,
            connection,
            json!({"type":"applications.launch","launchId":launch,"application":kind}),
        );
    }

    fn application_command(
        &mut self,
        core: &Core,
        connection: &str,
        message: Value,
    ) -> Result<Receipt> {
        let sent = self.send(message);
        if sent.is_err() {
            self.fail_applications(core, connection, DISCONNECTED);
        }
        sent
    }

    pub(super) fn fail_applications(&mut self, core: &Core, connection: &str, message: &str) {
        for (workspace, app) in &mut self.applications {
            if !app.ended() {
                let declined = self.processes.get(&app.launch).is_some_and(|p| p.declined);
                app.fail(message, declined);
                app.publish(core, connection, workspace, None);
            }
        }
        self.fail_processes(message);
    }

    pub(super) fn update_application(
        &mut self,
        core: &Core,
        connection: &str,
        ssh: Connection,
        message: Message,
    ) {
        let Some(launch) = message.launch_id() else {
            return;
        };
        let Some((workspace, app)) = self
            .applications
            .iter_mut()
            .find(|(_, app)| app.launch == launch)
        else {
            return;
        };
        if app.ended() || matches!(message, Message::Spawned { .. }) {
            return;
        }
        if let Message::Ended { reason, .. } = &message {
            if app.kind == Builtin::T3 && matches!(reason, Reason::Exited) && app.restarts < 3 {
                app.restarts += 1;
                app.relaunching = true;
            }
            if app.relaunching {
                let (workspace, kind, restarts) = (workspace.clone(), app.kind, app.restarts);
                self.launch(core, connection, ssh, &workspace, kind, restarts);
                return;
            }
        } else if app.relaunching {
            return;
        }
        let action = matches!(message, Message::Browser { .. }).then_some(Action::Navigate);
        app.event = message;
        app.publish(core, connection, workspace, action);
    }

    fn retry(
        &mut self,
        core: &Core,
        connection: &str,
        ssh: Connection,
        workspace: &str,
    ) -> Result<()> {
        let app = self
            .applications
            .get_mut(workspace)
            .context("Application is closed")?;
        app.restarts = 0;
        let launch = app.launch.clone();
        match app.event {
            Message::Browser { .. } if app.relaunching => {}
            Message::Browser { .. } if app.kind == Builtin::T3 && !app.signed_in => {
                // The sign-in address is single-use. Wait for cleanup before requesting a fresh one.
                app.relaunching = true;
                if self.stop_application(&launch, false) {
                    self.application_command(
                        core,
                        connection,
                        json!({"type":"applications.stop","launchId":launch}),
                    )?;
                }
            }
            Message::Browser { .. } => {
                app.publish(core, connection, workspace, Some(Action::Reload))
            }
            Message::Ended { .. } => {
                let kind = app.kind;
                self.stop_application(&launch, false);
                self.launch(core, connection, ssh, workspace, kind, 0);
            }
            _ => bail!("Application is not stopped"),
        }
        Ok(())
    }
}

impl Remote {
    pub fn reconnect_applications(&self, core: &Core, connection: &str, ssh: Connection) {
        let mut entries = self.0.lock();
        let Some(state) = entries.get_mut(connection) else {
            return;
        };
        let restart = state
            .applications
            .iter()
            .filter(|(_, app)| {
                matches!(
                    app.event,
                    Message::Ended {
                        reason: Reason::Stopped | Reason::Exited | Reason::Failed,
                        ..
                    }
                )
            })
            .map(|(workspace, app)| {
                (
                    workspace.clone(),
                    app.launch.clone(),
                    app.kind,
                    app.restarts,
                )
            })
            .collect::<Vec<_>>();
        for (workspace, launch, kind, restarts) in restart {
            state.stop_application(&launch, false);
            state.launch(core, connection, ssh.clone(), &workspace, kind, restarts);
        }
    }

    pub fn application_ended(&self, connection: &str, workspace: &str) -> bool {
        self.0
            .lock()
            .get(connection)
            .and_then(|s| s.applications.get(workspace))
            .is_some_and(Application::ended)
    }

    pub fn retry_saved_application(
        &self,
        core: &Core,
        connection: &str,
        workspace: &str,
    ) -> Result<bool> {
        let ssh = core.ssh(connection);
        let mut entries = self.0.lock();
        let Some(state) = entries.get_mut(connection) else {
            return Ok(false);
        };
        let Some(app) = state.applications.get(workspace) else {
            return Ok(false);
        };
        if app.ended() || matches!(app.event, Message::Browser { .. }) {
            state.retry(core, connection, ssh?, workspace)?;
        }
        Ok(true)
    }

    pub(super) fn application(
        &self,
        core: &Core,
        connection: &str,
        ssh: Option<Connection>,
        method: &str,
        args: &[Value],
    ) -> Result<Option<Receipt>> {
        let workspace = args
            .get(1)
            .and_then(Value::as_str)
            .context("Application is closed")?;
        let mut entries = self.0.lock();
        let state = entries.entry(connection.to_owned()).or_default();
        let arg = args.get(2).and_then(Value::as_str);
        match method {
            "application-start" => {
                let kind = serde_json::from_value(args[2].clone())?;
                state.launch(
                    core,
                    connection,
                    ssh.context(DISCONNECTED)?,
                    workspace,
                    kind,
                    0,
                );
            }
            "application-stop" => {
                if let Some(app) = state.applications.shift_remove(workspace)
                    && state.stop_application(&app.launch, false)
                {
                    state.application_command(
                        core,
                        connection,
                        json!({"type":"applications.stop","launchId":app.launch}),
                    )?;
                }
            }
            "application-retry" => {
                state.retry(core, connection, ssh.context(DISCONNECTED)?, workspace)?
            }
            "application-respond" => {
                let consent = arg.context("Consent request expired")?;
                let accepted = args
                    .get(3)
                    .and_then(Value::as_bool)
                    .context("Invalid consent response")?;
                let launch = state
                    .applications
                    .get(workspace)
                    .context("Application is closed")?
                    .launch
                    .clone();
                state.respond(&launch, consent, accepted)?;
                let sent = state.application_command(core, connection, json!({"type":"applications.respond","launchId":launch,"consentId":consent,"accepted":accepted}))?;
                if accepted {
                    let app = &mut state.applications[workspace];
                    app.event = progress(&launch, Phase::Starting);
                    app.publish(core, connection, workspace, None);
                }
                return Ok(Some(sent));
            }
            "application-navigation" => {
                let Some(app) = state
                    .applications
                    .get_mut(workspace)
                    .filter(|app| Some(app.launch.as_str()) == arg && !app.relaunching)
                else {
                    return Ok(None);
                };
                let Message::Browser { view, .. } = &app.event else {
                    return Ok(None);
                };
                match serde_json::from_value(args[3].clone())? {
                    Navigation::Page {
                        loading,
                        loaded,
                        committed,
                    } => {
                        if app.observe(loading, loaded, Url::parse(&view.url)?, &committed) {
                            app.publish(core, connection, workspace, None);
                        }
                    }
                    Navigation::Failed => {
                        app.fail(NAVIGATION_FAILED, false);
                        app.publish(core, connection, workspace, None);
                        let launch = app.launch.clone();
                        if state.stop_application(&launch, true) {
                            let _ = state.application_command(
                                core,
                                connection,
                                json!({"type":"applications.stop","launchId":launch}),
                            );
                        }
                        drop(entries);
                        core.changed();
                    }
                }
            }
            _ => unreachable!(),
        }
        Ok(None)
    }
}
