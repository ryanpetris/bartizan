use crate::Core;
use anyhow::Result;
use futures::{
    FutureExt, StreamExt, TryStreamExt,
    stream::{self, FuturesUnordered},
};
use serde_json::{Value, json};
use tokio::io::{
    self, AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
    BufWriter,
};

type Frame = (Value, Option<Vec<u8>>);

// Each message has a big-endian JSON byte count, JSON, and an optional binary body.
async fn read(input: &mut (impl AsyncBufRead + Unpin)) -> Result<Option<Frame>> {
    if input.fill_buf().await?.is_empty() {
        return Ok(None);
    }
    let mut header = vec![0; input.read_u32().await? as usize];
    input.read_exact(&mut header).await?;
    let mut message: Value = serde_json::from_slice(&header)?;
    let mut binary = None;
    if let Some(size) = message["binary"].as_u64() {
        let mut bytes = vec![0; size as usize];
        input.read_exact(&mut bytes).await?;
        if message["method"] == "input" {
            message["args"][1] = Value::String(String::from_utf8(bytes)?);
        } else {
            binary = Some(bytes);
        }
    }
    Ok(Some((message, binary)))
}

async fn write(
    output: &mut (impl AsyncWrite + Unpin),
    mut message: Value,
    binary: Option<Vec<u8>>,
) -> Result<()> {
    if let Some(bytes) = &binary {
        message["binary"] = json!(bytes.len());
    }
    let header = serde_json::to_vec(&message)?;
    output.write_u32(header.len().try_into()?).await?;
    output.write_all(&header).await?;
    if let Some(bytes) = binary {
        output.write_all(&bytes).await?;
    }
    output.flush().await?;
    Ok(())
}

async fn event(output: &mut (impl AsyncWrite + Unpin), mut event: Value) -> Result<()> {
    let data = if event["type"] == "data"
        && let Value::String(text) = event["data"].take()
    {
        Some(text.into_bytes())
    } else {
        None
    };
    write(output, json!({"event": event}), data).await
}

async fn exchange(
    core: &Core,
    input: BufReader<io::Stdin>,
    mut output: BufWriter<io::Stdout>,
    id: &Value,
) -> Result<()> {
    let mut events = core.subscribe();
    write(&mut output, json!({"id":id}), None).await?;
    let frames = stream::try_unfold(input, |mut input| async move {
        Ok::<_, anyhow::Error>(read(&mut input).await?.map(|frame| (frame, input)))
    });
    tokio::pin!(frames);
    let mut pending = FuturesUnordered::new();
    loop {
        let (response, binary) = tokio::select! {
            Some(next) = events.recv() => {
                event(&mut output, next).await?;
                continue;
            }
            Some(reply) = pending.next() => reply,
            frame = frames.try_next() => {
                let Some((request, binary)) = frame? else { return Ok(()) };
                if request["method"] == "snapshot" {
                    (json!({"id":request["id"],"result":core.snapshot()}), None)
                } else {
                    // Start requests in wire order. A pending read must leave other channels free.
                    let mut work = Box::pin(core.dispatch("desktop", request, binary));
                    let Some(reply) = work.as_mut().now_or_never() else {
                        pending.push(work);
                        continue;
                    };
                    reply
                }
            }
        };
        // Deliver the state changes made by a request before resolving it in Electron.
        for _ in 0..events.len() {
            if let Ok(next) = events.try_recv() {
                event(&mut output, next).await?;
            }
        }
        write(&mut output, response, binary).await?;
    }
}

pub async fn run() -> Result<()> {
    let mut input = BufReader::new(io::stdin());
    let mut output = BufWriter::new(io::stdout());
    let Some((start, _)) = read(&mut input).await? else {
        return Ok(());
    };
    let id = &start["id"];
    let (root, capabilities) = serde_json::from_value(start["args"].clone())?;
    let core = match Core::new(root, capabilities) {
        Ok(core) => core,
        Err(error) => {
            return write(
                &mut output,
                json!({"id":id,"error":error.to_string()}),
                None,
            )
            .await;
        }
    };
    let result = exchange(&core, input, output, id).await;
    core.close().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn terminal_text_travels_outside_json() -> Result<()> {
        let text = "a\0\n\u{6c34}";
        let mut wire = Vec::new();
        event(&mut wire, json!({"type":"data","id":"tab","data":text})).await?;
        write(
            &mut wire,
            json!({"method":"input","args":["tab", null, "attempt"]}),
            Some(text.as_bytes().to_vec()),
        )
        .await?;
        let mut input = wire.as_slice();
        let (message, binary) = read(&mut input).await?.unwrap();
        assert!(message["event"]["data"].is_null());
        assert_eq!(binary.unwrap(), text.as_bytes());
        let (message, binary) = read(&mut input).await?.unwrap();
        assert_eq!(message["args"], json!(["tab", text, "attempt"]));
        assert!(binary.is_none());
        assert!(read(&mut input).await?.is_none());
        Ok(())
    }
}
