use crate::Connection;
use anyhow::Result;
use fast_socks5::{
    ReplyError, Socks5Command, server::Socks5ServerProtocol, util::target_addr::TargetAddr,
};
use tokio::net::{TcpListener, TcpStream};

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

pub async fn start(ssh: Connection) -> Result<(u16, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
    let port = listener.local_addr()?.port();
    let task = tokio::spawn(async move {
        let mut sockets = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                result = listener.accept() => {
                    let Ok((socket, _)) = result else {
                        let _ = ssh.disconnect(russh::Disconnect::ByApplication, "", "").await;
                        break;
                    };
                    sockets.spawn(proxy(ssh.clone(), socket));
                }
                Some(_) = sockets.join_next() => {}
            }
        }
    });
    Ok((port, task))
}
