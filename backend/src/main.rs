mod auth;
mod files;

use anyhow::{Result, bail};
use base64::{Engine, prelude::BASE64_STANDARD as BASE64};
use fast_socks5::{
    ReplyError, Socks5Command, server::Socks5ServerProtocol, util::target_addr::TargetAddr,
};
use russh::{ChannelMsg, client};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::mpsc,
};

type Connection = Arc<client::Handle<auth::Client>>;
fn emit(message: Value) {
    println!("{message}");
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Request {
    Answer {
        value: Option<String>,
    },
    Open {
        id: String,
        command: Option<String>,
        pty: Option<Size>,
        tcp: Option<Destination>,
    },
    Input {
        id: String,
        data: String,
    },
    Resize {
        id: String,
        cols: u32,
        rows: u32,
    },
    Eof {
        id: String,
    },
    Close {
        id: String,
    },
    Ack {
        id: String,
    },
    Proxy,
    File {
        id: String,
        #[serde(flatten)]
        request: files::Request,
    },
}

#[derive(Deserialize)]
struct Size {
    cols: u32,
    rows: u32,
}
#[derive(Deserialize)]
struct Destination {
    host: String,
    port: u32,
}

async fn proxy(ssh: Connection, socket: TcpStream) -> Result<()> {
    let peer = socket.peer_addr()?;
    let local = socket.local_addr()?;
    let (protocol, cmd, target) = Socks5ServerProtocol::accept_no_auth(socket)
        .await?
        .read_command()
        .await?;
    if cmd != Socks5Command::TCPConnect {
        protocol
            .reply_error(&ReplyError::CommandNotSupported)
            .await?;
        return Ok(());
    }
    let (host, port) = match target {
        TargetAddr::Domain(name, port) => (name, port),
        TargetAddr::Ip(addr) => (addr.ip().to_string(), addr.port()),
    };
    match ssh
        .channel_open_direct_tcpip(host, port.into(), peer.ip().to_string(), peer.port().into())
        .await
    {
        Ok(channel) => {
            let mut socket = protocol.reply_success(local).await?;
            tokio::io::copy_bidirectional(&mut socket, &mut channel.into_stream()).await?;
        }
        Err(_) => protocol.reply_error(&ReplyError::ConnectionRefused).await?,
    }
    Ok(())
}

async fn listen(ssh: Connection) -> Result<()> {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
    emit(json!({"event":"proxy","port":listener.local_addr()?.port()}));
    loop {
        let (socket, _) = listener.accept().await?;
        tokio::spawn(proxy(ssh.clone(), socket));
    }
}

struct Stream {
    input: mpsc::UnboundedSender<Request>,
    ack: mpsc::UnboundedSender<()>,
    _cancel: tokio::sync::oneshot::Sender<()>,
}

async fn channel(
    ssh: Connection,
    open: Request,
    forward_agent: bool,
    mut input: mpsc::UnboundedReceiver<Request>,
    mut ack: mpsc::UnboundedReceiver<()>,
    cancelled: tokio::sync::oneshot::Receiver<()>,
) -> Result<u32> {
    let Request::Open {
        id,
        command,
        pty,
        tcp,
    } = open
    else {
        unreachable!()
    };
    let direct = tcp.is_some();
    let channel = if let Some(dest) = tcp {
        ssh.channel_open_direct_tcpip(
            dest.host,
            dest.port,
            std::net::Ipv4Addr::LOCALHOST.to_string(),
            0,
        )
        .await?
    } else {
        let channel = ssh.channel_open_session().await?;
        if let Some(size) = pty {
            channel
                .request_pty(true, "xterm-256color", size.cols, size.rows, 0, 0, &[])
                .await?;
            if forward_agent {
                channel.agent_forward(false).await?;
            }
        }
        match command {
            Some(command) => channel.exec(true, command).await?,
            None => channel.request_shell(true).await?,
        }
        channel
    };
    emit(json!({"event":"open","id":id}));
    let (mut read, write) = channel.split();
    let output = async {
        let mut result = if direct {
            Ok(0)
        } else {
            Err(anyhow::anyhow!("SSH channel closed without exit status"))
        };
        while let Some(msg) = read.wait().await {
            let stderr = matches!(msg, ChannelMsg::ExtendedData { .. });
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    emit(
                        json!({"event":"data","data":BASE64.encode(data),"id":id,"stderr":stderr}),
                    );
                    if ack.recv().await.is_none() {
                        break;
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => result = Ok(exit_status),
                ChannelMsg::Eof if direct => emit(json!({"event":"eof","id":id})),
                ChannelMsg::ExitSignal { signal_name, .. } => {
                    result = Err(anyhow::anyhow!("Remote signal {signal_name:?}"));
                }
                ChannelMsg::Failure => bail!("Remote channel request failed"),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        result
    };
    let send = async {
        while let Some(request) = input.recv().await {
            match request {
                Request::Input { data, .. } => {
                    write.data_bytes(BASE64.decode(data)?).await?;
                    emit(json!({"event":"written","id":id}));
                }
                Request::Resize { cols, rows, .. } => write.window_change(cols, rows, 0, 0).await?,
                Request::Eof { .. } => write.eof().await?,
                _ => break,
            }
        }
        Ok(0)
    };
    let result = tokio::select! { r=output=>r,r=send=>r,_=cancelled=>Ok(0) };
    let _ = write.close().await;
    result
}

async fn run() -> Result<()> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let Some(line) = lines.next_line().await? else {
        return Ok(());
    };
    let options: auth::Options = serde_json::from_str(&line)?;
    let forward_agent = options.forward_agent == Some(true);
    let (answers, rx) = mpsc::unbounded_channel();
    let client = auth::Client::new(options, rx);
    let connect = client.connect();
    tokio::pin!(connect);
    let ssh = loop {
        tokio::select! {
            result=&mut connect=>break result?,
            line=lines.next_line()=>{
                let Some(line)=line? else {return Ok(())};
                if let Request::Answer{value}=serde_json::from_str(&line)? {answers.send(value)?;}
            }
        }
    };
    emit(json!({"event":"ready"}));
    let files = Arc::new(files::Files::default());
    let mut streams = HashMap::<String, Stream>::new();
    let (ended, mut exits) = mpsc::unbounded_channel::<(String, Result<u32>)>();
    loop {
        let line = tokio::select! {
            _=client.closed.notified()=>bail!("SSH connection closed"),
            Some((id,result))=exits.recv()=>{
                if ssh.is_closed() {bail!("SSH connection closed");}
                if streams.remove(&id).is_some(){
                    emit(json!({"event":"exit","id":id,"code":result.as_ref().ok(),"error":result.err().map(|e|e.to_string())}));
                }
                continue;
            }
            line=lines.next_line()=>match line? {Some(line)=>line,None=>return Ok(())}
        };
        let request: Request = serde_json::from_str(&line)?;
        match &request {
            Request::Open { id, .. } => {
                let (input, rx) = mpsc::unbounded_channel();
                let (ack, acks) = mpsc::unbounded_channel();
                let id = id.clone();
                let key = id.clone();
                let ssh = ssh.clone();
                let ended = ended.clone();
                let (_cancel, cancelled) = tokio::sync::oneshot::channel();
                tokio::spawn(async move {
                    let result = channel(ssh, request, forward_agent, rx, acks, cancelled).await;
                    let _ = ended.send((id, result));
                });
                streams.insert(
                    key,
                    Stream {
                        input,
                        ack,
                        _cancel,
                    },
                );
            }
            Request::Close { id } => {
                streams.remove(id);
            }
            Request::Ack { id } => {
                if let Some(stream) = streams.get(id) {
                    let _ = stream.ack.send(());
                }
            }
            Request::Input { id, .. } | Request::Eof { id } | Request::Resize { id, .. } => {
                if let Some(stream) = streams.get(id) {
                    let _ = stream.input.send(request);
                }
            }
            Request::Proxy => {
                let ssh = ssh.clone();
                tokio::spawn(async move {
                    if let Err(e) = listen(ssh).await {
                        emit(json!({"event":"proxy","error":e.to_string()}));
                    }
                });
            }
            Request::File { .. } => {
                let Request::File { id, request } = request else {
                    unreachable!()
                };
                let files = files.clone();
                let ssh = ssh.clone();
                tokio::spawn(async move {
                    let result = files.execute(ssh, request).await;
                    emit(
                        json!({"event":"file","id":id,"value":result.as_ref().ok(),"error":result.err().map(|e|e.to_string())}),
                    );
                });
            }
            Request::Answer { .. } => {}
        }
    }
}

#[tokio::main]
async fn main() {
    if std::env::args().nth(1).as_deref() == Some("check-key") {
        let mut line = String::new();
        let valid = std::io::stdin().read_line(&mut line).is_ok()
            && russh::keys::PublicKey::from_openssh(line.trim()).is_ok();
        std::process::exit(if valid { 0 } else { 1 });
    }
    if let Err(e) = run().await {
        emit(json!({"event":"error","error":e.to_string()}));
        std::process::exit(1);
    }
    std::process::exit(0);
}
