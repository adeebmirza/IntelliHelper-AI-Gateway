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
    decode_response(&raw)
        .map(|(status, _)| status)
        .ok_or(HttpError::Io)
}

/// Status plus body. Duplicate `Content-Length` values are rejected. A chunked
/// body is decoded, and one chunk cannot allocate more than 8 MiB.
pub fn decode_response(raw: &[u8]) -> Option<(u16, Vec<u8>)> {
    let header_end = raw.windows(4).position(|window| window == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..header_end]).ok()?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next()?;
    let status = status_line.split_whitespace().nth(1)?.parse().ok()?;
    let mut length = None;
    let mut chunked = false;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (name, value) = line.split_once(':')?;
        match name.trim().to_ascii_lowercase().as_str() {
            "content-length" => {
                let parsed = value.trim().parse::<u64>().ok()?;
                if let Some(existing) = length {
                    if existing != parsed {
                        return None;
                    }
                }
                length = Some(parsed);
            }
            "transfer-encoding" if value.to_ascii_lowercase().contains("chunked") => {
                chunked = true;
            }
            _ => {}
        }
    }
    if chunked && length.is_some() {
        return None;
    }
    let rest = &raw[header_end + 4..];
    let body = if chunked {
        decode_chunked(rest)?
    } else if let Some(length) = length {
        let length = usize::try_from(length).ok()?;
        if rest.len() < length || length > 32 * 1024 * 1024 {
            return None;
        }
        rest[..length].to_vec()
    } else {
        rest.to_vec()
    };
    Some((status, body))
}

fn decode_chunked(mut rest: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = rest.windows(2).position(|window| window == b"\r\n")?;
        let line = &rest[..line_end];
        rest = &rest[line_end + 2..];
        let token = line.split(|byte| *byte == b';').next().unwrap_or(line);
        let text = std::str::from_utf8(token).ok()?.trim();
        if text.is_empty() || text.len() > 7 {
            return None;
        }
        let size = usize::from_str_radix(text, 16).ok()?;
        if size > 8 * 1024 * 1024 {
            return None;
        }
        if size == 0 {
            return Some(out);
        }
        if rest.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&rest[..size]);
        if &rest[size..size + 2] != b"\r\n" {
            return None;
        }
        rest = &rest[size + 2..];
    }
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

    #[test]
    fn duplicate_lengths_and_chunked_bodies() {
        assert!(decode_response(
            b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nAB"
        )
        .is_none());
        let (status, body) = decode_response(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nblob\r\n0\r\n\r\n",
        )
        .unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, b"blob");
        assert!(decode_response(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nFFFFFFF\r\n"
        )
        .is_none());
    }
}
