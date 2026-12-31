use crate::Connection;
use anyhow::Result;
use fast_socks5::{
    ReplyError, Socks5Command, server::Socks5ServerProtocol, util::target_addr::TargetAddr,
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::watch,
};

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

// Chromium keeps a fixed proxy address for the lifetime of each browser partition.
pub struct Proxy {
    pub port: u16,
    route: watch::Sender<Option<Connection>>,
}

impl Proxy {
    pub async fn bind() -> Result<Self> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let (route, mut changes) = watch::channel::<Option<Connection>>(None);
        tokio::spawn(async move {
            let mut sockets = tokio::task::JoinSet::new();
            let mut accepting = true;
            loop {
                tokio::select! {
                    biased;
                    change = changes.changed() => {
                        if change.is_err() { break; }
                        sockets.abort_all();
                        accepting = true;
                    }
                    Some(_) = sockets.join_next() => {}
                    result = listener.accept(), if accepting => {
                        let Ok((socket, _)) = result else {
                            let ssh = changes.borrow().clone();
                            if let Some(ssh) = ssh {
                                let _ = ssh.disconnect(russh::Disconnect::ByApplication, "", "").await;
                            }
                            // Keep the port reserved until the next route or removal.
                            accepting = false;
                            continue;
                        };
                        if let Some(ssh) = changes.borrow().clone() {
                            sockets.spawn(proxy(ssh, socket));
                        }
                    }
                }
            }
        });
        Ok(Self { port, route })
    }

    pub fn route(&self, ssh: Option<Connection>) {
        self.route.send_replace(ssh);
    }
}
