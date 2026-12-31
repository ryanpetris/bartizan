#[cfg(test)]
mod tests;

use super::{Terminal, error_text, session_error, tail};
use crate::{Connection, Core, remote::Session};
use anyhow::{Context, Result, anyhow, bail};
use futures::FutureExt;
use russh::{Channel, ChannelId, ChannelMsg, ChannelReadHalf, ChannelWriteHalf, client};
use serde_json::Value;
use std::{borrow::Cow, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Size {
    pub cols: u32,
    pub rows: u32,
}

impl Size {
    pub fn parse(args: &[Value]) -> Result<Self> {
        let dimension = |i| {
            args.get(i)
                .and_then(Value::as_u64)
                .filter(|n| (1..=u16::MAX as u64).contains(n))
                .map(|n| n as u32)
                .context("Invalid terminal size")
        };
        Ok(Self {
            cols: dimension(1)?,
            rows: dimension(2)?,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Flow {
    Running,
    Paused,
    Drain,
}

impl Flow {
    pub fn from_paused(paused: bool) -> Self {
        if paused { Self::Paused } else { Self::Running }
    }
}

pub(super) enum Input {
    Text(String),
    Resize(Size, bool),
}

pub(super) struct Process {
    pub channel: Option<ChannelId>,
    pub input: mpsc::UnboundedSender<Input>,
    pub flow: watch::Sender<Flow>,
}

pub(super) struct Pty {
    id: String,
    attempt: String,
    command: Option<String>,
    size: Size,
    input: mpsc::UnboundedReceiver<Input>,
    flow: watch::Receiver<Flow>,
    opened: bool,
    output: Option<String>,
    streams: [Decoder; 2],
}

impl Pty {
    pub fn new(tab: &Terminal) -> (Process, Self) {
        let (input, events) = mpsc::unbounded_channel();
        let (flow, updates) = watch::channel(Flow::from_paused(tab.paused));
        let process = Process {
            channel: None,
            input,
            flow,
        };
        let pty = Self {
            id: tab.id.clone(),
            attempt: tab.attempt.clone().unwrap(),
            command: tab.command.clone(),
            size: tab.size,
            input: events,
            flow: updates,
            opened: false,
            output: tab.remote.as_ref().map(|_| String::new()),
            streams: Default::default(),
        };
        (process, pty)
    }

    pub async fn run(mut self, core: Core, ssh: Connection, forward: bool) {
        let result = match ssh.channel_open_session().await {
            Ok(channel) => self.session(&core, channel, forward).await,
            Err(error) => Err(error.into()),
        };
        self.finish(&core, result, ssh.is_closed());
    }

    fn finish(mut self, core: &Core, result: Result<u32>, interrupted: bool) {
        for stream in &mut self.streams {
            let last = stream.finish();
            if !last.is_empty() {
                publish(core, &self.id, &self.attempt, &last);
            }
        }
        let mut state = core.terminals().0.lock();
        let Some(tab) = state
            .tabs
            .get_mut(&self.id)
            .filter(|t| t.attempt.as_ref() == Some(&self.attempt) && t.process.is_some())
        else {
            return;
        };
        tab.stop();
        let ended = if interrupted {
            None
        } else {
            self.exited(core, tab, result)
        };
        drop(state);
        if let Some((connection, session, error)) = ended {
            core.remote().terminal_ended(&connection, session, error);
        }
        core.changed();
    }

    fn exited(
        &self,
        core: &Core,
        tab: &mut Terminal,
        result: Result<u32>,
    ) -> Option<(String, Session, Option<String>)> {
        let (code, diagnostic) = match result {
            Ok(code) => (code, String::new()),
            Err(error) => (1, error.to_string()),
        };
        tab.reconnect = false;
        tab.exit = Some(code);
        let output = self.output.as_deref().unwrap_or_default();
        if code != 0 {
            if !self.opened || diagnostic == "Remote channel request failed" {
                tab.failure = Some("Could not open terminal".to_owned());
            }
            let detail = session_error(if diagnostic.is_empty() {
                output
            } else {
                &diagnostic
            });
            let mut message = format!("Terminal exited with code {code}");
            if !detail.is_empty() {
                message.push_str(": ");
                message.push_str(&detail);
            }
            tab.output(core, &error_text(&message));
        }
        let session = tab.remote.clone()?;
        let error = (code != 0).then(|| {
            const FAILURE: &str = "Could not attach to session";
            tab.failure = Some(FAILURE.to_owned());
            let detail = session_error(&format!("{output}{diagnostic}"));
            if detail.is_empty() {
                FAILURE.to_owned()
            } else {
                detail
            }
        });
        Some((tab.connection.clone(), session, error))
    }

    async fn session(
        &mut self,
        core: &Core,
        channel: Channel<client::Msg>,
        forward: bool,
    ) -> Result<u32> {
        let channel_id = channel.id();
        let (mut read, write) = channel.split();
        let result = async {
            {
                let mut state = core.terminals().0.lock();
                let process = state
                    .tabs
                    .get_mut(&self.id)
                    .filter(|t| t.attempt.as_ref() == Some(&self.attempt))
                    .and_then(|t| t.process.as_mut())
                    .context(super::CLOSED)?;
                process.channel = Some(channel_id);
            }
            write
                .request_pty(
                    true,
                    "xterm-256color",
                    self.size.cols,
                    self.size.rows,
                    0,
                    0,
                    &[],
                )
                .await?;
            if forward {
                write.agent_forward(false).await?;
            }
            match self.command.take() {
                Some(command) => write.exec(true, command).await?,
                None => write.request_shell(true).await?,
            }
            self.opened = true;
            let receive = receive(&mut read, &mut self.flow, |stream, bytes| {
                let text = self.streams[stream].decode(bytes);
                if stream == 0
                    && let Some(log) = &mut self.output
                {
                    log.push_str(&text);
                    let keep = tail(log, 4096).len();
                    log.drain(..log.len() - keep);
                }
                publish(core, &self.id, &self.attempt, &text);
            });
            tokio::select! {
                result = receive => result,
                result = send(&write, &mut self.input) => result,
            }
        }
        .await;
        let _ = write.close().await;
        result
    }
}

fn publish(core: &Core, id: &str, attempt: &str, text: &str) {
    if let Some(tab) = core.terminals().0.lock().tabs.get_mut(id)
        && tab.attempt.as_deref() == Some(attempt)
    {
        tab.output(core, text);
    }
}

async fn receive(
    read: &mut ChannelReadHalf,
    flow: &mut watch::Receiver<Flow>,
    mut output: impl FnMut(usize, &[u8]),
) -> Result<u32> {
    let mut result = Err(anyhow!("SSH channel closed without exit status"));
    let mut disconnected = false;
    loop {
        let message = if disconnected {
            // Take only data russh has already received when the transport goes away.
            read.wait().now_or_never().flatten()
        } else {
            let paused = *flow.borrow_and_update() == Flow::Paused;
            tokio::select! {
                update = flow.changed() => {
                    disconnected = update.is_err();
                    continue;
                }
                next = read.wait(), if !paused => next,
            }
        };
        match message {
            Some(ChannelMsg::Data { data }) => output(0, &data),
            Some(ChannelMsg::ExtendedData { data, .. }) => output(1, &data),
            Some(ChannelMsg::ExitStatus { exit_status }) => result = Ok(exit_status),
            Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                result = Err(anyhow!("Remote signal {signal_name:?}"));
            }
            Some(ChannelMsg::Failure) => bail!("Remote channel request failed"),
            Some(ChannelMsg::Close) | None => break,
            _ => {}
        }
    }
    result
}

async fn send(
    write: &ChannelWriteHalf<client::Msg>,
    input: &mut mpsc::UnboundedReceiver<Input>,
) -> Result<u32> {
    let mut repaint = None;
    while let Some(event) = next_input(input, &mut repaint).await {
        if input.is_closed() {
            break;
        }
        match event {
            Input::Text(data) => write.data_bytes(data.into_bytes()).await?,
            Input::Resize(size, _) => write.window_change(size.cols, size.rows, 0, 0).await?,
        }
    }
    // The reader drains the channel before closing it.
    std::future::pending().await
}

async fn next_input(
    input: &mut mpsc::UnboundedReceiver<Input>,
    repaint: &mut Option<(Instant, Size)>,
) -> Option<Input> {
    loop {
        let event = if let Some((deadline, size)) = *repaint {
            tokio::select! {
                _ = sleep_until(deadline) => {
                    *repaint = None;
                    return Some(Input::Resize(size, false));
                }
                event = input.recv() => event?,
            }
        } else {
            input.recv().await?
        };
        let Input::Resize(mut size, redraw) = event else {
            return Some(event);
        };
        if let Some((_, latest)) = repaint {
            *latest = size;
            continue;
        }
        if redraw {
            // A temporary row change makes the remote PTY repaint at unchanged geometry.
            *repaint = Some((Instant::now() + Duration::from_millis(100), size));
            size.rows = if size.rows == 1 { 2 } else { size.rows - 1 };
        }
        return Some(Input::Resize(size, false));
    }
}

// SSH packets can split a UTF-8 character. Stdout and stderr have distinct byte streams.
#[derive(Default)]
struct Decoder(Vec<u8>);

impl Decoder {
    fn decode<'a>(&mut self, data: &'a [u8]) -> Cow<'a, str> {
        if self.0.is_empty()
            && let Ok(text) = str::from_utf8(data)
        {
            return Cow::Borrowed(text);
        }
        self.0.extend_from_slice(data);
        let mut decoded = String::new();
        let mut rest = self.0.as_slice();
        for chunk in self.0.utf8_chunks() {
            decoded.push_str(chunk.valid());
            rest = &rest[chunk.valid().len()..];
            let bad = chunk.invalid();
            if !bad.is_empty() {
                if rest.len() == bad.len() && str::from_utf8(bad).unwrap_err().error_len().is_none()
                {
                    break;
                }
                decoded.push(char::REPLACEMENT_CHARACTER);
                rest = &rest[bad.len()..];
            }
        }
        self.0.drain(..self.0.len() - rest.len());
        Cow::Owned(decoded)
    }

    fn finish(&mut self) -> String {
        String::from_utf8_lossy(&std::mem::take(&mut self.0)).into_owned()
    }
}
