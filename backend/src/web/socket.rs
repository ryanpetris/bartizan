use super::Server;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures::{FutureExt, SinkExt, StreamExt, future::BoxFuture, stream::FuturesUnordered};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::mpsc::UnboundedReceiver,
    time::{self, Instant},
};
use tokio_util::sync::CancellationToken;

const BACKLOG: usize = 8 * 1024 * 1024;
const HEARTBEAT: Duration = Duration::from_secs(30);
const DRAFT_LIFETIME: Duration = Duration::from_secs(10 * 60);

pub(super) type Pages = Mutex<HashMap<String, Page>>;

#[derive(Default)]
pub(super) struct Page {
    sockets: usize,
    release: Option<CancellationToken>,
}

pub(super) async fn connect(server: Arc<Server>, owner: String, socket: WebSocket) {
    // Attaching a page can resume a paused terminal.
    let events = server.core.subscribe_as(&owner);
    {
        let mut pages = server.pages.lock();
        let page = pages.entry(owner.clone()).or_default();
        if let Some(release) = page.release.take() {
            release.cancel();
        }
        page.sockets += 1;
        server.core.attach(&owner);
    }

    let mut pending = FuturesUnordered::new();
    tokio::select! {
        _ = server.stop.cancelled() => {},
        _ = exchange(&server, &owner, socket, events, &mut pending) => {}
    }
    // Finish operations already started, including commits of uploaded files.
    tokio::join!(detach(&server, &owner), async {
        while pending.next().await.is_some() {}
    });
}

async fn detach(server: &Server, owner: &str) {
    let release = {
        let mut pages = server.pages.lock();
        let page = pages.get_mut(owner).unwrap();
        page.sockets -= 1;
        if page.sockets > 0 {
            return;
        }
        server.core.detach(owner);
        if server.stop.is_cancelled() {
            return;
        }
        page.release.insert(CancellationToken::new()).clone()
    };
    // Reopening the page cancels draft expiry, even if the timer has just fired.
    if time::timeout(DRAFT_LIFETIME, release.cancelled())
        .await
        .is_err()
    {
        let mut pages = server.pages.lock();
        if !release.is_cancelled() {
            pages.remove(owner);
            server.core.release(owner);
        }
    }
}

fn close(code: u16, reason: &'static str) -> CloseFrame {
    CloseFrame {
        code,
        reason: reason.into(),
    }
}

type Frame = (Value, Option<Vec<u8>>);

fn request(upload: &mut Option<Value>, frame: Message) -> Result<Option<Frame>, CloseFrame> {
    let invalid = || close(1008, "Invalid request");
    let text = match (upload.take(), frame) {
        (Some(request), Message::Binary(bytes)) => return Ok(Some((request, Some(bytes.into())))),
        (None, Message::Text(text)) => text,
        _ => return Err(close(1003, "Unexpected frame")),
    };
    let request: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    if request["id"]
        .as_i64()
        .is_none_or(|id| id.unsigned_abs() >= 1 << 53)
        || !request["method"].is_string()
        || !request["args"].is_array()
    {
        return Err(invalid());
    }
    if request["method"] == "file" && request["args"][1]["action"] == "write" {
        *upload = Some(request);
        return Ok(None);
    }
    Ok(Some((request, None)))
}

#[derive(Default)]
struct Output {
    frames: VecDeque<Message>,
    bytes: usize,
}

impl Output {
    fn text(&mut self, value: Value) {
        let text = value.to_string();
        self.bytes += text.len();
        self.frames.push_back(Message::text(text));
    }

    fn event(&mut self, server: &Server, owner: &str, event: Value) -> Result<(), CloseFrame> {
        if self.bytes > BACKLOG
            || (event["type"] == "data"
                && event["id"]
                    .as_str()
                    .is_some_and(|id| server.core.behind(owner, id, BACKLOG)))
        {
            return Err(close(1013, "Client is too slow"));
        }
        self.text(json!({"event": event}));
        Ok(())
    }

    fn response(&mut self, response: Value, binary: Option<Vec<u8>>) {
        if let Some(bytes) = binary {
            self.text(json!({"id": response["id"], "binary": true}));
            self.bytes += bytes.len();
            self.frames.push_back(Message::binary(bytes));
        } else {
            self.text(response);
        }
    }
}

async fn exchange<'a>(
    server: &'a Server,
    owner: &'a str,
    socket: WebSocket,
    mut events: UnboundedReceiver<Value>,
    pending: &mut FuturesUnordered<BoxFuture<'a, Frame>>,
) {
    let (mut sink, mut incoming) = socket.split();
    let mut output = Output::default();
    let mut upload = None;
    let mut heartbeat = time::interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
    let mut alive = true;
    let mut sending = None;
    let result = async {
        for event in server.core.snapshot() {
            output.event(server, owner, event)?;
        }
        loop {
            let (response, binary) = tokio::select! {
                _ = heartbeat.tick() => {
                    if !alive { return Ok(()); }
                    alive = false;
                    output.frames.push_back(Message::Ping(Default::default()));
                    continue;
                }
                // Flush in the select so a slow socket never holds up pongs or acknowledgements.
                result = sink.flush(), if !output.frames.is_empty() || sending.is_some() => {
                    if result.is_err() { return Ok(()); }
                    output.bytes -= sending.take().unwrap_or(0);
                    if let Some(frame) = output.frames.pop_front() {
                        sending = Some(match &frame {
                            Message::Text(text) => text.len(),
                            Message::Binary(bytes) => bytes.len(),
                            _ => 0,
                        });
                        if sink.feed(frame).await.is_err() { return Ok(()); }
                    }
                    continue;
                }
                Some(event) = events.recv() => {
                    output.event(server, owner, event)?;
                    continue;
                }
                Some(reply) = pending.next() => reply,
                frame = incoming.next() => {
                    let frame = match frame {
                        Some(Ok(Message::Pong(_))) => { alive = true; continue; }
                        Some(Ok(Message::Ping(_))) => continue,
                        Some(Ok(Message::Close(_))) => {
                            let _ = time::timeout(HEARTBEAT, sink.flush()).await;
                            return Ok(());
                        }
                        Some(Err(_)) | None => return Ok(()),
                        Some(Ok(frame)) => frame,
                    };
                    let Some((request, binary)) = request(&mut upload, frame)? else { continue };
                    if request["method"] == "graphics" {
                        (json!({"id":request["id"]}), None)
                    } else {
                        // Start in wire order so consecutive terminal inputs stay ordered.
                        let mut work = Box::pin(server.core.dispatch(owner, request, binary));
                        let Some(reply) = work.as_mut().now_or_never() else {
                            pending.push(work);
                            continue;
                        };
                        reply
                    }
                }
            };
            // State changes published by a request reach the page before its reply.
            for _ in 0..events.len() {
                if let Ok(event) = events.try_recv() {
                    output.event(server, owner, event)?;
                }
            }
            if output.bytes > BACKLOG {
                return Err(close(1013, "Client is too slow"));
            }
            output.response(response, binary);
        }
    }
    .await;
    drop(events);
    if let Err(reason) = result {
        let _ = time::timeout(HEARTBEAT, sink.send(Message::Close(Some(reason)))).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_requires_one_binary_frame_after_its_header() {
        let mut upload = None;
        let header =
            json!({"id":4,"method":"file","args":["session",{"action":"write","handle":"file"}]});
        let text = Message::text(header.to_string());
        let bytes = vec![0, 255, 1];
        let data = Message::binary(bytes.clone());
        assert_eq!(request(&mut upload, data.clone()).unwrap_err().code, 1003);
        assert_eq!(request(&mut upload, text.clone()).unwrap(), None);
        assert_eq!(
            request(&mut upload, data).unwrap(),
            Some((header, Some(bytes)))
        );
        assert!(upload.is_none());
        assert_eq!(request(&mut upload, text.clone()).unwrap(), None);
        assert_eq!(request(&mut upload, text).unwrap_err().code, 1003);
    }

    #[test]
    fn malformed_envelopes_close_the_socket() {
        for text in [
            "{",
            "null",
            r#"{"id":0,"method":"input","args":"bad"}"#,
            r#"{"id":9007199254740992,"method":"input","args":[]}"#,
        ] {
            assert_eq!(
                request(&mut None, Message::text(text)).unwrap_err().code,
                1008
            );
        }
        let valid = json!({"id":0,"method":"input","args":[]});
        assert_eq!(
            request(&mut None, Message::text(valid.to_string())).unwrap(),
            Some((valid, None))
        );
    }

    #[test]
    fn empty_file_read_still_sends_a_binary_frame() {
        let mut output = Output::default();
        output.response(json!({"id":2,"result":null}), Some(vec![]));
        output.response(json!({"id":3}), None);
        assert_eq!(
            output.frames,
            [
                Message::text(json!({"id":2,"binary":true}).to_string()),
                Message::binary(Vec::new()),
                Message::text(json!({"id":3}).to_string()),
            ]
        );
    }
}
