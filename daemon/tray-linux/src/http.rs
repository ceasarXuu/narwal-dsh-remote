use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;

const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoopbackEndpoint {
    pub host: String,
    pub host_header: String,
    pub port: u16,
    pub base_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status_code: u16,
    pub body: Vec<u8>,
}

/// Parses and validates that `raw` is a plain `http://` URL pointing strictly to loopback.
pub fn parse_loopback_url(raw: &str) -> Result<LoopbackEndpoint, String> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| "ipc-url-must-be-http".to_string())?;

    // Reject query/fragment in base IPC URL.
    let rest = rest.split('#').next().unwrap_or(rest);
    let rest = rest.split('?').next().unwrap_or(rest);

    let (authority, path_part) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };

    if authority.is_empty() || authority.contains('@') {
        return Err("invalid-ipc-authority".to_string());
    }

    let (host, port_str) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let close = after_bracket
            .find(']')
            .ok_or_else(|| "invalid-ipv6-host".to_string())?;
        let ipv6 = &after_bracket[..close];
        let tail = &after_bracket[close + 1..];
        let port = tail
            .strip_prefix(':')
            .ok_or_else(|| "missing-ipc-port".to_string())?;
        (ipv6, port)
    } else {
        let (h, p) = authority
            .rsplit_once(':')
            .ok_or_else(|| "missing-ipc-port".to_string())?;
        (h, p)
    };

    let host_lower = host.to_ascii_lowercase();
    let is_loopback = if host_lower == "localhost" {
        true
    } else if let Ok(ip) = host.parse::<IpAddr>() {
        match ip {
            IpAddr::V4(v4) => v4 == Ipv4Addr::LOCALHOST,
            IpAddr::V6(v6) => v6 == Ipv6Addr::LOCALHOST,
        }
    } else {
        false
    };

    if !is_loopback {
        return Err("ipc-url-must-be-loopback".to_string());
    }

    let port: u16 = port_str
        .parse()
        .ok()
        .filter(|p| *p > 0)
        .ok_or_else(|| "invalid-ipc-port".to_string())?;

    let host_header = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };

    let base_path = path_part.trim_end_matches('/').to_string();
    Ok(LoopbackEndpoint {
        host: host.to_string(),
        host_header,
        port,
        base_path,
    })
}

pub fn percent_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(hex_upper(byte >> 4));
            out.push(hex_upper(byte & 0x0f));
        }
    }
    out
}

fn hex_upper(n: u8) -> char {
    match n {
        0..=9 => (b'0' + n) as char,
        10..=15 => (b'A' + (n - 10)) as char,
        _ => '0',
    }
}

fn resolve_loopback_addr(endpoint: &LoopbackEndpoint) -> Result<SocketAddr, String> {
    if let Ok(ip) = endpoint.host.parse::<IpAddr>() {
        return Ok(SocketAddr::new(ip, endpoint.port));
    }
    let addrs = (endpoint.host.as_str(), endpoint.port)
        .to_socket_addrs()
        .map_err(|e| format!("resolve-failed: {e}"))?;
    for addr in addrs {
        if addr.ip().is_loopback() {
            return Ok(addr);
        }
    }
    Err("resolved-non-loopback".to_string())
}

pub fn http_get(
    endpoint: &LoopbackEndpoint,
    path_and_query: &str,
    token: &str,
    accept_language: &str,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let full_path = format!("{}{}", endpoint.base_path, path_and_query);
    let request = format!(
        "GET {full_path} HTTP/1.1\r\n\
         Host: {host}\r\n\
         Authorization: Bearer {token}\r\n\
         Accept-Language: {lang}\r\n\
         Connection: close\r\n\r\n",
        host = endpoint.host_header,
        token = sanitize_header_value(token),
        lang = sanitize_header_value(accept_language),
    );
    send_request(endpoint, request.as_bytes(), timeout)
}

pub fn http_post_json(
    endpoint: &LoopbackEndpoint,
    path: &str,
    token: &str,
    body: &[u8],
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let full_path = format!("{}{}", endpoint.base_path, path);
    let header = format!(
        "POST {full_path} HTTP/1.1\r\n\
         Host: {host}\r\n\
         Authorization: Bearer {token}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {len}\r\n\
         Connection: close\r\n\r\n",
        host = endpoint.host_header,
        token = sanitize_header_value(token),
        len = body.len(),
    );
    let mut payload = Vec::with_capacity(header.len() + body.len());
    payload.extend_from_slice(header.as_bytes());
    payload.extend_from_slice(body);
    send_request(endpoint, &payload, timeout)
}

fn sanitize_header_value(value: &str) -> String {
    value
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
        .collect()
}

fn send_request(
    endpoint: &LoopbackEndpoint,
    bytes: &[u8],
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let addr = resolve_loopback_addr(endpoint)?;
    let mut stream =
        TcpStream::connect_timeout(&addr, timeout).map_err(|e| format!("connect-failed: {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    stream
        .write_all(bytes)
        .map_err(|e| format!("write-failed: {e}"))?;
    stream.flush().map_err(|e| format!("flush-failed: {e}"))?;

    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if raw.len().saturating_add(n) > MAX_RESPONSE_BYTES {
                    return Err("response-too-large".to_string());
                }
                raw.extend_from_slice(&buf[..n]);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("read-failed: {e}")),
        }
    }

    parse_http_response(&raw)
}

pub fn parse_http_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let header_end = find_subslice(raw, b"\r\n\r\n")
        .ok_or_else(|| "missing-header-terminator".to_string())?;
    let header_bytes = &raw[..header_end];
    let body_bytes = &raw[header_end + 4..];

    let header_text =
        std::str::from_utf8(header_bytes).map_err(|_| "invalid-header-utf8".to_string())?;
    let mut lines = header_text.split("\r\n");
    let status_line = lines.next().ok_or_else(|| "missing-status-line".to_string())?;
    let mut status_parts = status_line.split_whitespace();
    let version = status_parts.next().unwrap_or("");
    if !version.starts_with("HTTP/1.") {
        return Err("unsupported-http-version".to_string());
    }
    let status_code: u16 = status_parts
        .next()
        .ok_or_else(|| "missing-status-code".to_string())?
        .parse()
        .map_err(|_| "invalid-status-code".to_string())?;

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let name_lower = name.trim().to_ascii_lowercase();
            let value_trimmed = value.trim();
            if name_lower == "transfer-encoding"
                && value_trimmed
                    .to_ascii_lowercase()
                    .split(',')
                    .any(|part| part.trim() == "chunked")
            {
                is_chunked = true;
            } else if name_lower == "content-length" {
                content_length = value_trimmed.parse::<usize>().ok();
            }
        }
    }

    let body = if is_chunked {
        decode_chunked_body(body_bytes)?
    } else if let Some(len) = content_length {
        if body_bytes.len() < len {
            return Err("truncated-body".to_string());
        }
        body_bytes[..len].to_vec()
    } else {
        body_bytes.to_vec()
    };

    Ok(HttpResponse { status_code, body })
}

pub fn decode_chunked_body(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < data.len() {
        let rel_end = find_subslice(&data[pos..], b"\r\n")
            .ok_or_else(|| "invalid-chunk-size-line".to_string())?;
        let line = std::str::from_utf8(&data[pos..pos + rel_end])
            .map_err(|_| "invalid-chunk-size-utf8".to_string())?;
        let size_hex = line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| "invalid-chunk-length".to_string())?;
        pos += rel_end + 2;

        if chunk_len == 0 {
            return Ok(out);
        }
        if out.len().saturating_add(chunk_len) > MAX_RESPONSE_BYTES {
            return Err("chunked-response-too-large".to_string());
        }
        if pos + chunk_len + 2 > data.len() {
            return Err("truncated-chunk-data".to_string());
        }
        out.extend_from_slice(&data[pos..pos + chunk_len]);
        pos += chunk_len;
        if &data[pos..pos + 2] != b"\r\n" {
            return Err("missing-chunk-crlf".to_string());
        }
        pos += 2;
    }
    Err("missing-final-chunk".to_string())
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_loopback_url_accepts_valid_loopback_hosts() {
        assert_eq!(
            parse_loopback_url("http://127.0.0.1:41234/").unwrap(),
            LoopbackEndpoint {
                host: "127.0.0.1".to_string(),
                host_header: "127.0.0.1:41234".to_string(),
                port: 41234,
                base_path: "".to_string(),
            }
        );
        assert_eq!(
            parse_loopback_url("http://localhost:8080/ipc").unwrap(),
            LoopbackEndpoint {
                host: "localhost".to_string(),
                host_header: "localhost:8080".to_string(),
                port: 8080,
                base_path: "/ipc".to_string(),
            }
        );
        assert_eq!(
            parse_loopback_url("http://[::1]:9000").unwrap(),
            LoopbackEndpoint {
                host: "::1".to_string(),
                host_header: "[::1]:9000".to_string(),
                port: 9000,
                base_path: "".to_string(),
            }
        );
    }

    #[test]
    fn parse_loopback_url_rejects_non_loopback_and_invalid_urls() {
        assert!(parse_loopback_url("https://127.0.0.1:41234").is_err());
        assert!(parse_loopback_url("http://192.168.1.10:41234").is_err());
        assert!(parse_loopback_url("http://0.0.0.0:41234").is_err());
        assert!(parse_loopback_url("http://example.com:41234").is_err());
        assert!(parse_loopback_url("http://127.0.0.1").is_err());
        assert!(parse_loopback_url("http://127.0.0.1:0").is_err());
        assert!(parse_loopback_url("http://user:pass@127.0.0.1:41234").is_err());
        assert!(parse_loopback_url("http://127.0.0.2:41234").is_err());
    }

    #[test]
    fn parse_http_response_content_length() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}extra";
        let resp = parse_http_response(raw).unwrap();
        assert_eq!(resp.status_code, 200);
        assert_eq!(resp.body, b"{\"ok\":true}");
    }

    #[test]
    fn parse_http_response_chunked() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n{\"ok\":\r\n5;ext=1\r\ntrue}\r\n0\r\n\r\n";
        let resp = parse_http_response(raw).unwrap();
        assert_eq!(resp.status_code, 200);
        assert_eq!(resp.body, b"{\"ok\":true}");
    }

    #[test]
    fn parse_http_response_truncated_errors() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nshort";
        assert!(parse_http_response(raw).is_err());

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nabc";
        assert!(parse_http_response(chunked).is_err());
    }

    #[test]
    fn percent_encode_query_encodes_reserved_chars() {
        assert_eq!(percent_encode_query("zh-Hant"), "zh-Hant");
        assert_eq!(percent_encode_query("zh_CN.UTF-8"), "zh_CN.UTF-8");
        assert_eq!(percent_encode_query("en us&x=1"), "en%20us%26x%3D1");
    }
}
