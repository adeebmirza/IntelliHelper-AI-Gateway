//! Blocking HTTP/1.1 over a plain socket.
//!
//! Only the usage task uses this: object upload and span export are off the
//! request path, so nothing here may run on a request task.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub enum HttpError {
    Url,
    Scheme,
    Io,
    Status(u16),
}

pub struct Target {
    pub host: String,
    pub port: u16,
    pub path: String,
}

pub fn parse(url: &str) -> Result<Target, HttpError> {
    let rest = url.strip_prefix("http://").ok_or(HttpError::Scheme)?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err(HttpError::Url);
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, port.parse::<u16>().map_err(|_| HttpError::Url)?),
        None => (authority, 80),
    };
    if host.is_empty() {
        return Err(HttpError::Url);
    }
    Ok(Target {
        host: host.to_string(),
        port,
        path: path.to_string(),
    })
}

/// Send one request and return the status code. The body is not read into a
/// value; the server closes the connection because of `connection: close`.
pub fn send(
    url: &str,
    method: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> Result<u16, HttpError> {
    let target = parse(url)?;
    let mut stream =
        TcpStream::connect((target.host.as_str(), target.port)).map_err(|_| HttpError::Io)?;
    stream
        .set_read_timeout(Some(TIMEOUT))
        .map_err(|_| HttpError::Io)?;
    stream
        .set_write_timeout(Some(TIMEOUT))
        .map_err(|_| HttpError::Io)?;
    let host = if target.port == 80 {
        target.host.clone()
    } else {
        format!("{}:{}", target.host, target.port)
    };
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\ncontent-length: {len}\r\n",
        path = target.path,
        len = body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .map_err(|_| HttpError::Io)?;
    stream.write_all(body).map_err(|_| HttpError::Io)?;
    stream.flush().map_err(|_| HttpError::Io)?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|_| HttpError::Io)?;
    let text = String::from_utf8_lossy(&raw);
    text.split_whitespace()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .ok_or(HttpError::Io)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_http_is_accepted() {
        assert!(matches!(
            parse("https://example.com/x"),
            Err(HttpError::Scheme)
        ));
        assert!(matches!(parse("ftp://example.com"), Err(HttpError::Scheme)));
        let target = parse("http://minio:9000/ih-bodies/a/b.bin").unwrap();
        assert_eq!(target.host, "minio");
        assert_eq!(target.port, 9000);
        assert_eq!(target.path, "/ih-bodies/a/b.bin");
        let bare = parse("http://minio").unwrap();
        assert_eq!(bare.port, 80);
        assert_eq!(bare.path, "/");
    }
}
