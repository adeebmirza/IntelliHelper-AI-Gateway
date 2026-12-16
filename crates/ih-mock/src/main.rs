use ih_mock::{serve, Mock, Script};
use std::sync::Arc;
use tokio::net::TcpListener;

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let mut bind = "127.0.0.1:19090".to_string();
    let mut body_file = String::new();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--bind" => bind = args.next().unwrap_or(bind),
            "--body-file" => body_file = args.next().unwrap_or_default(),
            "--help" => {
                eprintln!("ih-mock --bind 127.0.0.1:19090 --body-file response.json");
                return;
            }
            _ => {}
        }
    }
    let body = if body_file.is_empty() {
        bytes::Bytes::from_static(b"{\"id\":\"chatcmpl-fixture\"}")
    } else {
        bytes::Bytes::from(std::fs::read(&body_file).unwrap_or_else(|err| {
            eprintln!("ih-mock: {err}");
            std::process::exit(1);
        }))
    };
    let listener = TcpListener::bind(&bind).await.unwrap_or_else(|err| {
        eprintln!("ih-mock: {err}");
        std::process::exit(1);
    });
    eprintln!("ih-mock listening on {}", listener.local_addr().unwrap());
    serve(
        listener,
        Script::Bytes { status: 200, body },
        Arc::new(Mock::new()),
    )
    .await;
}
