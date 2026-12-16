use ih_mock::{serve, Mock, Script};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let mut bind = "127.0.0.1:19090".to_string();
    let mut body_file = String::new();
    let mut stats_bind = String::new();
    let mut record = true;
    let mut pace_ms: Option<u64> = None;
    let mut pace_chunks: u32 = 30;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--bind" => bind = args.next().unwrap_or(bind),
            "--body-file" => body_file = args.next().unwrap_or_default(),
            "--stats-bind" => stats_bind = args.next().unwrap_or_default(),
            "--no-record" => record = false,
            "--pace-ms" => {
                pace_ms = args.next().and_then(|value| value.parse().ok());
            }
            "--pace-chunks" => {
                pace_chunks = args
                    .next()
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(30);
            }
            "--help" => {
                eprintln!(
                    "ih-mock --bind 127.0.0.1:19090 --body-file response.json [--no-record] [--stats-bind 127.0.0.1:19091] [--pace-ms 1000 --pace-chunks 30]"
                );
                return;
            }
            _ => {}
        }
    }
    let script = if let Some(ms) = pace_ms {
        Script::Pace {
            interval: Duration::from_millis(ms),
            chunks: pace_chunks,
        }
    } else {
        let body = if body_file.is_empty() {
            bytes::Bytes::from_static(b"{\"id\":\"chatcmpl-fixture\"}")
        } else {
            bytes::Bytes::from(std::fs::read(&body_file).unwrap_or_else(|err| {
                eprintln!("ih-mock: {err}");
                std::process::exit(1);
            }))
        };
        Script::Bytes { status: 200, body }
    };
    let listener = TcpListener::bind(&bind).await.unwrap_or_else(|err| {
        eprintln!("ih-mock: {err}");
        std::process::exit(1);
    });
    eprintln!("ih-mock listening on {}", listener.local_addr().unwrap());
    let mock = Arc::new(Mock::new());
    mock.record.store(record, Ordering::Relaxed);
    if !stats_bind.is_empty() {
        let stats = TcpListener::bind(&stats_bind).await.unwrap_or_else(|err| {
            eprintln!("ih-mock: {err}");
            std::process::exit(1);
        });
        eprintln!("ih-mock stats on {}", stats.local_addr().unwrap());
        let mock = Arc::clone(&mock);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = stats.accept().await else {
                    break;
                };
                let mock = Arc::clone(&mock);
                tokio::spawn(async move {
                    let _ = write_stats(stream, &mock).await;
                });
            }
        });
    }
    serve(listener, script, mock).await;
}

async fn write_stats(mut stream: TcpStream, mock: &Mock) -> std::io::Result<()> {
    let body = format!("active {}\n", mock.active());
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    Ok(())
}
