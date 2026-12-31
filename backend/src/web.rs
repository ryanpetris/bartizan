mod socket;

use crate::Core;
use anyhow::{Context, Result, ensure};
use axum::{
    Router,
    body::Bytes,
    extract::{FromRequestParts, Path, Request, State, WebSocketUpgrade, rejection::PathRejection},
    http::{HeaderMap, Method, StatusCode, Uri, header, uri::Authority},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use clap::Parser;
use serde_json::json;
use std::{
    io::{self, IsTerminal, Write},
    net::IpAddr,
    path::{Component, PathBuf},
    sync::Arc,
};
use tokio::{
    net::{TcpListener, lookup_host},
    signal,
};
use tokio_util::sync::CancellationToken;
use tower_http::services::ServeDir;
use url::{Host, Position, Url};

#[derive(Parser)]
#[command(
    no_binary_name = true,
    disable_help_flag = true,
    args_override_self = true
)]
struct Options {
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    #[arg(long, default_value = "3000")]
    port: String,
    #[arg(long)]
    config: Vec<String>,
    #[arg(long)]
    allow_remote: bool,
    #[arg(long, short)]
    help: bool,
}

impl Options {
    fn parse_args(args: Vec<String>) -> Result<(Self, u16)> {
        let options = Self::try_parse_from(args)?;
        let invalid = "Expected --host ADDRESS and --port 0–65535";
        ensure!(
            !options.host.is_empty() && options.port.bytes().all(|b| b.is_ascii_digit()),
            invalid
        );
        let port = options.port.parse().context(invalid)?;
        ensure!(
            options.config.len() <= 1,
            "--config may only be specified once"
        );
        if let Some(path) = options.config.first() {
            ensure!(
                !path.is_empty() && !path.starts_with("--"),
                "--config requires a directory path"
            );
        }
        Ok((options, port))
    }

    fn directory(&self, default: PathBuf) -> Result<PathBuf> {
        match self.config.first() {
            Some(path) if path == "~" || path.starts_with("~/") => Ok(dirs::home_dir()
                .context("Cannot find home directory")?
                .join(path[1..].trim_start_matches('/'))),
            Some(path) => Ok(path.into()),
            None => Ok(default),
        }
    }
}

fn confirm_remote(options: &Options, address: IpAddr) -> Result<()> {
    if address.is_loopback() {
        return Ok(());
    }
    eprintln!(
        "\n!!! WARNING: BARTIZAN HAS NO AUTHENTICATION !!!\nListening on {} ({address}) allows anyone who can reach this server to operate its SSH connections and terminals, and access its configuration and credentials.\nSecure access with an authenticated reverse proxy, VPN, or equivalent protection.\n",
        options.host
    );
    if options.allow_remote {
        return Ok(());
    }
    ensure!(
        io::stdin().is_terminal(),
        "Remote listening requires confirmation. Use --allow-remote to accept this risk noninteractively."
    );
    eprint!("Type yes to allow remote access: ");
    io::stderr().flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    ensure!(
        answer.trim().eq_ignore_ascii_case("yes"),
        "Remote listening cancelled"
    );
    Ok(())
}

fn loopback_host(headers: &HeaderMap) -> bool {
    let Some(host) = headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.parse::<Authority>().ok())
    else {
        return false;
    };
    match Host::parse(host.host()) {
        Ok(Host::Domain(name)) => name == "localhost",
        Ok(Host::Ipv4(ip)) => ip.is_loopback(),
        Ok(Host::Ipv6(ip)) => ip.is_loopback(),
        Err(_) => false,
    }
}

fn socket_owner<'a>(uri: &'a Uri, headers: &HeaderMap) -> Option<&'a str> {
    let origin = Url::parse(headers.get(header::ORIGIN)?.to_str().ok()?).ok()?;
    if !matches!(origin.scheme(), "http" | "https")
        || &origin[Position::BeforeHost..Position::AfterPort]
            != headers.get(header::HOST)?.to_str().ok()?
    {
        return None;
    }
    let owner = uri
        .path_and_query()?
        .as_str()
        .strip_prefix("/socket?client=")?;
    (owner.len() == 32
        && owner
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    .then_some(owner)
}

struct Server {
    core: Core,
    pages: socket::Pages,
    local: bool,
    stop: CancellationToken,
    assets: ServeDir,
    index: Bytes,
}

async fn handle(State(server): State<Arc<Server>>, request: Request, next: Next) -> Response {
    if server.local && !loopback_host(request.headers()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if request.headers().contains_key(header::UPGRADE) {
        let (mut parts, _) = request.into_parts();
        let Some(owner) = socket_owner(&parts.uri, &parts.headers).map(str::to_owned) else {
            return StatusCode::FORBIDDEN.into_response();
        };
        let Ok(upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &()).await else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        const MAX_PAYLOAD: usize = 100 * 1024 * 1024;
        return upgrade
            .max_message_size(MAX_PAYLOAD)
            .max_frame_size(MAX_PAYLOAD)
            .on_upgrade(move |ws| socket::connect(server, owner, ws));
    }
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "GET, HEAD")],
        )
            .into_response();
    }
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::CACHE_CONTROL, "no-cache".parse().unwrap());
    headers.remove(header::LAST_MODIFIED);
    response
}

async fn index(State(server): State<Arc<Server>>) -> Response {
    (
        [(header::CONTENT_TYPE, "text/html; charset=UTF-8")],
        server.index.clone(),
    )
        .into_response()
}

async fn asset(
    state: State<Arc<Server>>,
    path: Result<Path<String>, PathRejection>,
    mut request: Request,
) -> Response {
    let Ok(Path(path)) = path else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // Encoded slashes and dot segments can name the index, which needs the web CSP.
    let mut normalized = PathBuf::new();
    for component in std::path::Path::new(&path).components() {
        match component {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(name) => {
                if name.as_encoded_bytes().starts_with(b".") {
                    return StatusCode::NOT_FOUND.into_response();
                }
                normalized.push(name);
            }
            _ => {}
        }
    }
    if normalized.as_os_str().is_empty()
        || normalized.as_os_str().eq_ignore_ascii_case("index.html")
    {
        return index(state).await;
    }
    request.headers_mut().remove(header::IF_MODIFIED_SINCE);
    let Ok(file) = state.assets.clone().try_call(request).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut response = file.into_response();
    if normalized.starts_with("licenses") {
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            "text/plain; charset=UTF-8".parse().unwrap(),
        );
    }
    response
}

pub async fn serve(args: Vec<String>, renderer: PathBuf, default_config: PathBuf) -> Result<()> {
    let (options, port) = Options::parse_args(args)?;
    if options.help {
        println!(
            "Usage: bartizan serve [--host ADDRESS] [--port PORT] [--config DIR] [--allow-remote]"
        );
        return Ok(());
    }
    let address = lookup_host((options.host.as_str(), port))
        .await?
        .next()
        .context("Host has no addresses")?;
    confirm_remote(&options, address.ip())?;
    let html = tokio::fs::read_to_string(renderer.join("index.html"))
        .await?
        .replacen("connect-src 'none'", "connect-src 'self' ws: wss:", 1);
    let listener = TcpListener::bind(address).await?;
    let server = Arc::new(Server {
        core: Core::new(
            options.directory(default_config)?,
            json!({
                "embeddedBrowser": false, "localFiles": false, "externalBrowser": false, "vnc": false
            }),
        )?,
        pages: socket::Pages::default(),
        local: address.ip().is_loopback(),
        stop: CancellationToken::new(),
        assets: ServeDir::new(renderer).append_index_html_on_directories(false),
        index: html.into(),
    });
    let router = Router::new()
        .route("/", get(index))
        .route("/{*path}", get(asset))
        .layer(middleware::from_fn_with_state(server.clone(), handle))
        .with_state(server.clone());
    let mut term = signal::unix::signal(signal::unix::SignalKind::terminate())?;
    println!("Bartizan listening on http://{}", listener.local_addr()?);
    let result = tokio::select! {
        result = axum::serve(listener, router) => result,
        _ = signal::ctrl_c() => Ok(()),
        _ = term.recv() => Ok(()),
    };
    server.stop.cancel();
    server.core.close().await;
    Ok(result?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(args: &[&str]) -> Result<(Options, u16)> {
        Options::parse_args(args.iter().map(|s| s.to_string()).collect())
    }

    #[test]
    fn serve_options() {
        let (defaults, port) = options(&[]).unwrap();
        assert_eq!(defaults.host, "127.0.0.1");
        assert_eq!(port, 3000);
        assert!(defaults.config.is_empty());
        assert!(!defaults.allow_remote && !defaults.help);
        assert!(options(&["-h"]).unwrap().0.help);
        let (ipv6, port) = options(&["--host", "::1", "--port", "0"]).unwrap();
        assert_eq!(ipv6.host, "::1");
        assert_eq!(port, 0);
        assert!(
            options(&["--host", "0.0.0.0", "--allow-remote"])
                .unwrap()
                .0
                .allow_remote
        );
        for port in ["-1", "+1", "65536", "NaN", "3.5", ""] {
            assert!(options(&["--port", port]).is_err());
        }
        let error = |args: &[&str]| options(args).err().unwrap().to_string();
        assert!(options(&["--unknown"]).is_err());
        assert!(options(&["--config"]).is_err());
        assert!(error(&["--config="]).contains("requires a directory path"));
        assert!(error(&["--config=a", "--config=b"]).contains("only be specified once"));
        let (custom, _) = options(&["--config=~/settings"]).unwrap();
        assert_eq!(
            custom.directory(PathBuf::new()).unwrap(),
            dirs::home_dir().unwrap().join("settings")
        );
    }

    #[test]
    fn local_server_only_accepts_loopback_hosts() {
        let mut headers = HeaderMap::new();
        assert!(!loopback_host(&headers));
        for host in [
            "127.0.0.1",
            "127.22.33.44:80",
            "[::1]:3000",
            "localhost",
            "LOCALHOST:8080",
        ] {
            headers.insert(header::HOST, host.parse().unwrap());
            assert!(loopback_host(&headers), "{host}");
        }
        for host in [
            "0.0.0.0",
            "[::]",
            "127.attacker.test",
            "127.0.0.999",
            "192.0.2.1",
            "localhost.example",
        ] {
            headers.insert(header::HOST, host.parse().unwrap());
            assert!(!loopback_host(&headers), "{host}");
        }
    }

    #[test]
    fn socket_requires_a_matching_http_origin_and_page_id() {
        let owner = "0123456789abcdef0123456789abcdef";
        let uri = format!("/socket?client={owner}").parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "example.test:3000".parse().unwrap());
        assert_eq!(socket_owner(&uri, &headers), None);
        for origin in [
            "https://example.test",
            "http://other.test:3000",
            "ws://example.test:3000",
            "null",
        ] {
            headers.insert(header::ORIGIN, origin.parse().unwrap());
            assert_eq!(socket_owner(&uri, &headers), None);
        }
        for protocol in ["http", "https"] {
            headers.insert(
                header::ORIGIN,
                format!("{protocol}://example.test:3000").parse().unwrap(),
            );
            assert_eq!(socket_owner(&uri, &headers), Some(owner));
        }
        for path in [
            "/socket".to_string(),
            format!("/?client={owner}"),
            format!("{uri}&foo"),
            format!("/socket?client={}", owner.to_uppercase()),
        ] {
            assert_eq!(socket_owner(&path.parse().unwrap(), &headers), None);
        }
    }
}
