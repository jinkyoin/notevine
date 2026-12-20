//! A web picture the user chose, saved as an attachment (FR-ATT-06): a pasted or dropped
//! picture address, a `![](https://…)` in a note, or all of a note's web pictures.
//! Nothing is fetched on its own: only when the user asks.
//!
//! Safety: https only (http only after the user said yes), every hop of a redirect checked
//! again, internet addresses only (never this PC or the local network), a size limit read
//! from the header before the body and kept while reading, a time limit, and the content
//! must really be a picture. SVG is never taken: it is a document that can carry scripts
//! (also under a namespace prefix like `<s:script>`), and checking it safely needs a full
//! XML reading; the link stays as it was.
//! The same picture is not fetched twice: an address saved in this run is reused while its
//! file is there, and a picture already in the attachments folder is used instead of a copy.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::net::{SocketAddr, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::error::{AppError, AppResult};
use crate::web::{image_name, is_public};

/// Largest picture taken (also the clip's limit).
pub const MAX_BYTES: u64 = 20 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(30);

fn refuse(msg: impl Into<String>) -> AppError {
    AppError::System(msg.into())
}

/// Name lookup: `host:port` → addresses.
type Lookup = fn(&str) -> io::Result<Vec<SocketAddr>>;

fn system_lookup(netloc: &str) -> io::Result<Vec<SocketAddr>> {
    Ok(netloc.to_socket_addrs()?.collect())
}

/// Who may be reached, and for how long. `allow_local`, a shorter `total` and another
/// `lookup` exist for tests only (their server is on this PC).
#[derive(Clone, Copy)]
pub struct Policy {
    pub allow_http: bool,
    allow_local: bool,
    /// For the whole fetch: name lookups, every redirect hop and reading the picture.
    total: Duration,
    lookup: Lookup,
}

impl Policy {
    pub fn new(allow_http: bool) -> Self {
        Policy { allow_http, allow_local: false, total: TOTAL_TIMEOUT, lookup: system_lookup }
    }
}

/// A name lookup that gives up at `deadline`. The system lookup can't be stopped, so it
/// runs on a thread of its own; past the deadline its answer is thrown away.
fn lookup_until(lookup: Lookup, netloc: &str, deadline: Instant) -> io::Result<Vec<SocketAddr>> {
    let wait = deadline.checked_duration_since(Instant::now()).unwrap_or_default();
    let (tx, rx) = std::sync::mpsc::channel();
    let name = netloc.to_string();
    std::thread::Builder::new().name("web-image-lookup".into()).spawn(move || {
        let _ = tx.send(lookup(&name));
    })?;
    match rx.recv_timeout(wait) {
        Ok(answer) => answer,
        Err(_) => Err(io::Error::new(io::ErrorKind::TimedOut, "name lookup timed out")),
    }
}

const SVG_REFUSED: &str = "SVG 그림은 안전 문제로 받지 않습니다";
const TOO_SLOW: &str = "그림을 시간 안에 받지 못했습니다";

fn check_scheme(url: &tauri::Url, policy: Policy) -> AppResult<()> {
    match url.scheme() {
        "https" => Ok(()),
        "http" if policy.allow_http => Ok(()),
        "http" => Err(refuse("보안 연결(https)이 아닌 주소라 받지 않았습니다")),
        _ => Err(refuse("http:// 또는 https://로 시작하는 웹 주소만 받을 수 있습니다")),
    }
}

/// Fetches one picture. Returns a file name (after the address, extension by content) and the bytes.
pub fn fetch(url: &str, policy: Policy) -> AppResult<(String, Vec<u8>)> {
    let mut at = tauri::Url::parse(url.trim()).map_err(|_| refuse("웹 주소가 올바르지 않습니다"))?;
    check_scheme(&at, policy)?;
    // One deadline for the whole fetch: ureq starts a new one at every call (redirect hop).
    let deadline = Instant::now() + policy.total;
    let left = || deadline.checked_duration_since(Instant::now()).filter(|d| !d.is_zero());
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(CONNECT_TIMEOUT)
        // Followed here, so each hop gets the scheme check; the resolver checks each address.
        .redirects(0)
        .user_agent(concat!("Notevine/", env!("CARGO_PKG_VERSION")))
        .resolver(move |netloc: &str| {
            let addrs = lookup_until(policy.lookup, netloc, deadline)?;
            if policy.allow_local || (!addrs.is_empty() && addrs.iter().all(|a| is_public(a.ip()))) {
                Ok(addrs)
            } else {
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "not an internet address"))
            }
        })
        .build();
    let mut hops = 0;
    let resp = loop {
        let remaining = left().ok_or_else(|| refuse(TOO_SLOW))?;
        // The request's timeout covers connecting, the answer and reading the body.
        let call = agent.request_url("GET", &at).timeout(remaining).set("Accept", "image/*").call();
        let resp = call.map_err(|e| match e {
            ureq::Error::Status(code, _) => refuse(format!("그림을 받지 못했습니다 (서버 응답 {code})")),
            ureq::Error::Transport(t) if is_refused_address(&t) => refuse("이 PC나 내부망 주소의 그림은 받지 않습니다"),
            ureq::Error::Transport(_) if left().is_none() => refuse(TOO_SLOW),
            ureq::Error::Transport(t) => refuse(format!("그림을 받지 못했습니다: {t}")),
        })?;
        if !(300..400).contains(&resp.status()) {
            break resp;
        }
        hops += 1;
        if hops > MAX_REDIRECTS {
            return Err(refuse("주소가 너무 여러 번 넘겨져 받지 않았습니다"));
        }
        let next = resp.header("location").ok_or_else(|| refuse("그림을 받지 못했습니다 (넘겨줄 주소 없음)"))?;
        at = at.join(next).map_err(|_| refuse("넘겨받은 주소가 올바르지 않습니다"))?;
        check_scheme(&at, policy)?;
    };
    if let Some(len) = resp.header("content-length").and_then(|v| v.trim().parse::<u64>().ok())
        && len > MAX_BYTES
    {
        return Err(refuse(format!("그림이 {}MB가 넘어 받지 않았습니다", MAX_BYTES / 1024 / 1024)));
    }
    let mut bytes = Vec::new();
    resp.into_reader().take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|e| {
        if left().is_none() { refuse(TOO_SLOW) } else { refuse(format!("그림을 받지 못했습니다: {e}")) }
    })?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(refuse(format!("그림이 {}MB가 넘어 받지 않았습니다", MAX_BYTES / 1024 / 1024)));
    }
    let ext = picture_kind(&bytes)?;
    Ok((image_name(&at, ext), bytes))
}

fn is_refused_address(t: &ureq::Transport) -> bool {
    let mut src: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(t);
    while let Some(e) = src {
        if e.downcast_ref::<io::Error>().is_some_and(|io| io.kind() == io::ErrorKind::PermissionDenied) {
            return true;
        }
        src = e.source();
    }
    t.to_string().contains("not an internet address")
}

/// The extension for the content: PNG, JPEG, GIF, WebP or AVIF, each with its basic
/// structure checked, not only its first bytes. A text document (SVG, XML, HTML, or a
/// picture signature followed by text) is judged first and refused; SVG with its own reason.
pub fn picture_kind(bytes: &[u8]) -> AppResult<&'static str> {
    if looks_like_svg(bytes) {
        return Err(refuse(SVG_REFUSED));
    }
    if is_text(bytes) {
        // A markup page (HTML, XML) is "not a picture" even with an SVG inside; text after a
        // picture signature that holds an SVG is called what it is.
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_lowercase();
        let page = head.trim_start_matches('\u{feff}').trim_start().starts_with('<');
        let svg = !page && (head.contains("<svg") || head.contains(":svg"));
        return Err(refuse(if svg { SVG_REFUSED } else { NOT_PICTURE }));
    }
    picture_ext(bytes).ok_or_else(|| refuse(NOT_PICTURE))
}

const NOT_PICTURE: &str = "그림 파일이 아닙니다";

/// Text, not a picture: the start is valid UTF-8 with no control characters but line
/// breaks and tabs, or a markup document. Real pictures have binary bytes early on
/// (PNG's `\x1a`, JPEG's `\xff`, sizes with zero bytes).
fn is_text(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(512)];
    if head.is_empty() {
        return true;
    }
    // Cut at a character boundary: a multi-byte character may straddle the 512th byte.
    let text = match std::str::from_utf8(head) {
        Ok(t) => t,
        Err(e) if e.error_len().is_none() => std::str::from_utf8(&head[..e.valid_up_to()]).unwrap_or(""),
        Err(_) => return false,
    };
    let starts_markup = text.trim_start_matches('\u{feff}').trim_start().starts_with('<');
    starts_markup || text.chars().all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t' | '\x0c'))
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn le32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn le16(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?))
}

/// CRC-32 (ISO-HDLC, as PNG uses) with a table built once: every PNG chunk is checked.
fn crc32(data: &[u8]) -> u32 {
    static TABLE: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
    let table = TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for (n, slot) in t.iter_mut().enumerate() {
            let mut c = n as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { (c >> 1) ^ 0xedb8_8320 } else { c >> 1 };
            }
            *slot = c;
        }
        t
    });
    !data.iter().fold(!0u32, |crc, &b| table[((crc ^ u32::from(b)) & 0xff) as usize] ^ (crc >> 8))
}

/// The extension when the bytes are a whole picture of a known kind: its structure is
/// followed from the header to the end, and it must hold picture data. Else None.
pub fn picture_ext(b: &[u8]) -> Option<&'static str> {
    if is_png(b) {
        Some("png")
    } else if is_jpeg(b) {
        Some("jpg")
    } else if is_gif(b) {
        Some("gif")
    } else if is_webp(b) {
        Some("webp")
    } else if is_avif(b) {
        Some("avif")
    } else {
        None
    }
}

/// Signature, IHDR first (length 13, sane values), then every chunk with a length that
/// fits and a matching CRC, at least one IDAT with data, and IEND last.
fn is_png(b: &[u8]) -> bool {
    if !b.starts_with(b"\x89PNG\r\n\x1a\n") || be32(b, 8) != Some(13) || b.get(12..16) != Some(b"IHDR") {
        return false;
    }
    let (Some(w), Some(h), Some(f)) = (be32(b, 16), be32(b, 20), b.get(24..29)) else { return false };
    let [depth, color, compression, filter, interlace] = [f[0], f[1], f[2], f[3], f[4]];
    let depth_ok = match color {
        0 => matches!(depth, 1 | 2 | 4 | 8 | 16),
        3 => matches!(depth, 1 | 2 | 4 | 8),
        2 | 4 | 6 => matches!(depth, 8 | 16),
        _ => false,
    };
    if !(w > 0 && h > 0 && depth_ok && compression == 0 && filter == 0 && interlace <= 1) {
        return false;
    }
    let mut at = 8;
    let mut data = false;
    loop {
        let Some(len) = be32(b, at).map(|n| n as usize) else { return false };
        let Some(kind) = b.get(at + 4..at + 8) else { return false };
        let end = at + 12 + len;
        if len > 0x7fff_ffff || end > b.len() || !kind.iter().all(u8::is_ascii_alphabetic) {
            return false;
        }
        if be32(b, end - 4) != Some(crc32(&b[at + 4..end - 4])) {
            return false;
        }
        match kind {
            b"IHDR" if at != 8 => return false,
            b"IDAT" => data |= len > 0,
            // Anything after IEND is not part of the picture and is ignored by decoders.
            b"IEND" => return data && len == 0,
            _ => {}
        }
        at = end;
    }
}

/// SOI; segments with lengths that fit (fill bytes 0xFF before a marker are allowed);
/// a frame header (SOF) before the first scan; each scan (SOS) with a sound header and
/// data; and EOI at the end of the scans.
fn is_jpeg(b: &[u8]) -> bool {
    if !b.starts_with(b"\xff\xd8") {
        return false;
    }
    let mut at = 2;
    let mut frame = false;
    let mut scans = 0;
    loop {
        // A marker: 0xFF, any number of fill 0xFF, then the marker byte.
        if b.get(at) != Some(&0xff) {
            return false;
        }
        while b.get(at + 1) == Some(&0xff) {
            at += 1;
        }
        let Some(&marker) = b.get(at + 1) else { return false };
        at += 2;
        match marker {
            0xd9 => return frame && scans > 0, // EOI
            0x01 | 0xd0..=0xd7 => continue,    // no length
            0x00 | 0xd8 => return false,
            _ => {}
        }
        let Some(len) = b.get(at..at + 2).map(|l| usize::from(u16::from_be_bytes([l[0], l[1]]))) else {
            return false;
        };
        if len < 2 || at + len > b.len() {
            return false;
        }
        let seg = &b[at + 2..at + len];
        // SOF0..SOF15 except DHT (c4), JPG (c8) and DAC (cc): precision, height, width (never 0), components.
        if matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            let n = seg.get(5).map_or(0, |&n| usize::from(n));
            if seg.len() < 6 || u16::from_be_bytes([seg[3], seg[4]]) == 0 || n == 0 || seg.len() != 6 + 3 * n {
                return false;
            }
            frame = true;
        }
        at += len;
        if marker != 0xda {
            continue;
        }
        // SOS: components 1..=4, header length matching, after a frame header.
        let n = seg.first().map_or(0, |&n| usize::from(n));
        if !frame || !(1..=4).contains(&n) || seg.len() != 1 + 2 * n + 3 {
            return false;
        }
        // Entropy-coded data up to the next marker (0xFF 0x00 is a data byte, RSTn sits inside).
        let start = at;
        loop {
            let Some(&byte) = b.get(at) else { return false };
            if byte == 0xff {
                let mut next = at + 1;
                while b.get(next) == Some(&0xff) {
                    next += 1;
                }
                match b.get(next) {
                    None => return false,
                    Some(0x00 | 0xd0..=0xd7) => at = next + 1,
                    Some(_) => {
                        if at == start {
                            return false; // a scan without data
                        }
                        scans += 1;
                        break;
                    }
                }
            } else {
                at += 1;
            }
        }
    }
}

/// Signature, logical screen descriptor with a size, the global colour table, then
/// blocks to the trailer: extensions with their sub-blocks, and at least one image
/// descriptor followed by LZW data.
fn is_gif(b: &[u8]) -> bool {
    if !(b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")) {
        return false;
    }
    let (Some(w), Some(h), Some(&flags)) = (le16(b, 6), le16(b, 8), b.get(10)) else { return false };
    if w == 0 || h == 0 {
        return false;
    }
    let table = |flags: u8| if flags & 0x80 != 0 { 3usize << ((flags & 7) + 1) } else { 0 };
    // Sub-blocks: a size byte, that many bytes, until a size of 0. Returns (end, data bytes).
    let sub_blocks = |mut at: usize| -> Option<(usize, usize)> {
        let mut total = 0;
        loop {
            let n = usize::from(*b.get(at)?);
            at += 1;
            if n == 0 {
                return Some((at, total));
            }
            at += n;
            total += n;
            if at > b.len() {
                return None;
            }
        }
    };
    let mut at = 13 + table(flags);
    let mut images = 0;
    loop {
        match b.get(at) {
            Some(0x3b) => return images > 0,
            Some(0x21) => match b.get(at + 1).and_then(|_| sub_blocks(at + 2)) {
                Some((end, _)) => at = end,
                None => return false,
            },
            Some(0x2c) => {
                let (Some(iw), Some(ih), Some(&f)) = (le16(b, at + 5), le16(b, at + 7), b.get(at + 9)) else {
                    return false;
                };
                at += 10 + table(f);
                let Some(&lzw) = b.get(at) else { return false };
                match sub_blocks(at + 1) {
                    Some((end, data)) if iw > 0 && ih > 0 && (2..=12).contains(&lzw) && data > 0 => {
                        at = end;
                        images += 1;
                    }
                    _ => return false,
                }
            }
            _ => return false,
        }
    }
}

/// A VP8 key frame (frame tag, start code, size, first partition inside the chunk) or a
/// VP8L bitstream (signature) of `data`.
fn webp_frame(kind: &[u8], data: &[u8]) -> bool {
    match kind {
        b"VP8 " => {
            let Some(tag) = data.get(..3).map(|t| u32::from(t[0]) | u32::from(t[1]) << 8 | u32::from(t[2]) << 16)
            else {
                return false;
            };
            let first_partition = (tag >> 5) as usize;
            tag & 1 == 0
                && data.get(3..6) == Some(b"\x9d\x01\x2a")
                && le16(data, 6).is_some_and(|w| w & 0x3fff > 0)
                && le16(data, 8).is_some_and(|h| h & 0x3fff > 0)
                && first_partition > 0
                && 10 + first_partition <= data.len()
        }
        b"VP8L" => data.len() > 5 && data[0] == 0x2f,
        _ => false,
    }
}

/// RIFF chunks of `b[from..to]`: (fourcc, data). None when a chunk runs past the end.
fn riff_chunks(b: &[u8], from: usize, to: usize) -> Option<Vec<(&[u8], &[u8])>> {
    let mut out = Vec::new();
    let mut at = from;
    while at < to {
        let kind = b.get(at..at + 4)?;
        let len = le32(b, at + 4)? as usize;
        let end = at + 8 + len;
        if end > to {
            return None;
        }
        out.push((kind, &b[at + 8..end]));
        at = end + len % 2;
    }
    Some(out)
}

/// RIFF of a length that fits, `WEBP`, chunks that hold together, and picture data: a
/// VP8 or VP8L chunk (after VP8X when extended), or animation frames that hold one.
fn is_webp(b: &[u8]) -> bool {
    if !b.starts_with(b"RIFF") || b.get(8..12) != Some(b"WEBP") {
        return false;
    }
    let Some(riff) = le32(b, 4).map(|n| n as usize) else { return false };
    if riff < 4 + 8 || riff + 8 > b.len() {
        return false;
    }
    let Some(chunks) = riff_chunks(b, 12, 8 + riff) else { return false };
    let Some(&(first, head)) = chunks.first() else { return false };
    match first {
        b"VP8 " | b"VP8L" => webp_frame(first, head),
        b"VP8X" if head.len() == 10 => chunks[1..].iter().any(|&(kind, data)| match kind {
            b"VP8 " | b"VP8L" => webp_frame(kind, data),
            // ANMF: 16 bytes of frame position and timing, then the frame's own chunks.
            b"ANMF" => {
                data.len() > 16
                    && riff_chunks(data, 16, data.len())
                        .is_some_and(|inner| inner.iter().any(|&(k, d)| webp_frame(k, d)))
            }
            _ => false,
        }),
        _ => false,
    }
}

/// Top-level boxes of `b[from..to]`: (type, payload). None when a box doesn't hold together.
fn iso_boxes(b: &[u8], from: usize, to: usize) -> Option<Vec<(&[u8], &[u8])>> {
    let mut out = Vec::new();
    let mut at = from;
    while at < to {
        let size = be32(b, at)? as usize;
        let kind = b.get(at + 4..at + 8)?;
        if !kind.iter().all(|c| c.is_ascii_alphanumeric() || *c == b' ') {
            return None;
        }
        let (head, len) = match size {
            0 => (8, to - at), // to the end
            1 => (16, usize::try_from(u64::from_be_bytes(b.get(at + 8..at + 16)?.try_into().ok()?)).ok()?),
            n => (8, n),
        };
        if len < head || at + len > to {
            return None;
        }
        out.push((kind, &b[at + head..at + len]));
        at += len;
    }
    Some(out)
}

/// An `ftyp` box of a sane size naming AVIF as its major or a compatible brand, top-level
/// boxes that hold together, a `meta` box with the primary item, its info and locations
/// (`pitm`, `iinf`, `iloc`), and picture data: a non-empty `mdat`, or `idat` in `meta`.
fn is_avif(b: &[u8]) -> bool {
    let Some(size) = be32(b, 0).map(|n| n as usize) else { return false };
    if b.get(4..8) != Some(b"ftyp") || size < 16 || size > b.len() || (size - 16) % 4 != 0 || size > 4096 {
        return false;
    }
    let avif = |brand: &[u8]| matches!(brand, b"avif" | b"avis");
    if !(avif(&b[8..12]) || b[16..size].chunks(4).any(avif)) {
        return false;
    }
    let Some(boxes) = iso_boxes(b, size, b.len()) else { return false };
    let Some(&(_, meta)) = boxes.iter().find(|(k, _)| *k == b"meta") else { return false };
    // `meta` is a full box: 4 bytes of version and flags before its children.
    let Some(children) = meta.get(4..).and_then(|m| iso_boxes(m, 0, m.len())) else { return false };
    let has = |name: &[u8]| children.iter().any(|(k, _)| *k == name);
    let in_mdat = boxes.iter().any(|(k, d)| *k == b"mdat" && !d.is_empty());
    let in_idat = children.iter().any(|(k, d)| *k == b"idat" && !d.is_empty());
    has(b"pitm") && has(b"iinf") && has(b"iloc") && (in_mdat || in_idat)
}

/// Whether the start of `bytes` is an SVG document (to say why it was refused). Works on
/// whole characters only: any byte position used comes from an ASCII match.
fn looks_like_svg(bytes: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_lowercase();
    let mut rest = head.trim_start_matches('\u{feff}').trim_start();
    // Skip the XML declaration, comments and a doctype before the root element.
    loop {
        if let Some(r) = rest.strip_prefix("<?") {
            rest = r.split_once("?>").map_or("", |(_, r)| r).trim_start();
        } else if let Some(r) = rest.strip_prefix("<!--") {
            rest = r.split_once("-->").map_or("", |(_, r)| r).trim_start();
        } else if let Some(r) = rest.strip_prefix("<!doctype") {
            // An internal subset `[ … ]` may hold `>` of its own.
            let r = match (r.find('['), r.find('>')) {
                (Some(open), Some(close)) if open < close => r[open..].split_once(']').map_or("", |(_, r)| r),
                _ => r,
            };
            rest = r.split_once('>').map_or("", |(_, r)| r).trim_start();
        } else {
            break;
        }
    }
    // `<svg …>` or a prefixed root like `<x:svg …>`.
    let root: String = rest
        .strip_prefix('<')
        .unwrap_or("")
        .chars()
        .take_while(|c| !c.is_whitespace() && *c != '>' && *c != '/')
        .collect();
    root == "svg" || root.ends_with(":svg")
}

/// An attachment with exactly these bytes already in `dir` (not in subfolders), if any.
pub fn same_file_in(dir: &std::path::Path, bytes: &[u8], ext: &str) -> Option<String> {
    let mut found: Vec<String> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter(|e| e.metadata().is_ok_and(|m| m.len() == bytes.len() as u64))
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let ok = name.rsplit_once('.').is_some_and(|(_, x)| x.eq_ignore_ascii_case(ext))
                && !name.starts_with('.')
                && fs::read(e.path()).is_ok_and(|b| b == bytes);
            ok.then_some(name)
        })
        .collect();
    found.sort();
    found.into_iter().next()
}

/// Addresses saved in this run: (vault root, address) → vault-relative path.
static SAVED: Mutex<Option<HashMap<(PathBuf, String), String>>> = Mutex::new(None);

pub fn remembered(root: &std::path::Path, url: &str) -> Option<String> {
    SAVED.lock().ok()?.as_ref()?.get(&(root.to_path_buf(), url.trim().to_string())).cloned()
}

pub fn remember(root: &std::path::Path, url: &str, rel: &str) {
    if let Ok(mut m) = SAVED.lock() {
        m.get_or_insert_with(HashMap::new).insert((root.to_path_buf(), url.trim().to_string()), rel.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A real 1x1 PNG (signature, IHDR with its CRC, IDAT, IEND).
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\x0aIDATx\x9cc\0\x01\0\0\x05\0\x01\x0d\x0a\x2d\xb4\0\0\0\0IEND\xae\x42\x60\x82";

    fn local(allow_http: bool) -> Policy {
        Policy { allow_http, allow_local: true, ..Policy::new(allow_http) }
    }

    /// A local web server answering `n` requests with the given responses in turn.
    fn serve(responses: Vec<(String, String, Vec<u8>)>) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for (status, headers, body) in responses {
                let Ok((mut s, _)) = listener.accept() else { return };
                let mut req = [0u8; 2048];
                let _ = std::io::Read::read(&mut s, &mut req);
                let head = format!(
                    "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = std::io::Write::write_all(&mut s, head.as_bytes());
                let _ = std::io::Write::write_all(&mut s, &body);
            }
        });
        addr
    }

    fn ok(body: &[u8]) -> (String, String, Vec<u8>) {
        ("200 OK".into(), String::new(), body.to_vec())
    }

    #[test]
    fn http_only_when_the_user_said_yes() {
        let base = serve(vec![ok(PNG)]);
        let e = fetch(&format!("{base}/a.png"), Policy { allow_http: false, ..local(false) }).unwrap_err();
        assert!(e.to_string().contains("https"), "{e}");
        let (name, bytes) = fetch(&format!("{base}/%EC%82%AC%EC%A7%84.jpg?w=1"), local(true)).unwrap();
        assert_eq!(name, "사진.png", "named after the address, extension by content");
        assert_eq!(bytes, PNG);
        assert!(fetch("file:///C:/a.png", local(true)).is_err());
        assert!(fetch("javascript:alert(1)", local(true)).is_err());
    }

    #[test]
    fn this_pc_and_the_local_network_are_refused() {
        let base = serve(vec![ok(PNG)]);
        let e = fetch(&format!("{base}/a.png"), Policy::new(true)).unwrap_err();
        assert!(e.to_string().contains("내부망"), "{e}");
        let e = fetch("http://localhost:9/a.png", Policy::new(true)).unwrap_err();
        assert!(e.to_string().contains("내부망"), "{e}");
    }

    #[test]
    fn redirects_are_followed_and_checked_hop_by_hop() {
        let inner = serve(vec![ok(PNG)]);
        let outer = serve(vec![("302 Found".into(), format!("Location: {inner}/b.gif\r\n"), Vec::new())]);
        let (name, _) = fetch(&format!("{outer}/a.png"), local(true)).unwrap();
        assert_eq!(name, "b.png", "named after where the picture really is");
        // Each hop's address gets the same scheme check as the first (an https page
        // sending on to plain http is refused unless http was allowed).
        let strict = local(false);
        assert!(check_scheme(&tauri::Url::parse("http://a.com/").unwrap(), strict).is_err());
        assert!(check_scheme(&tauri::Url::parse("https://a.com/").unwrap(), strict).is_ok());
        assert!(check_scheme(&tauri::Url::parse("ftp://a.com/").unwrap(), local(true)).is_err());
        // Endless redirects stop.
        let looping: Vec<_> =
            (0..7).map(|_| ("302 Found".to_string(), "Location: /again\r\n".to_string(), Vec::new())).collect();
        let base = serve(looping);
        let e = fetch(&format!("{base}/a.png"), local(true)).unwrap_err();
        assert!(e.to_string().contains("여러 번"), "{e}");
    }

    #[test]
    fn too_large_is_refused_before_and_while_reading() {
        // Content-Length says too big: refused from the header.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut req = [0u8; 2048];
            let _ = std::io::Read::read(&mut s, &mut req);
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", MAX_BYTES + 1);
            let _ = std::io::Write::write_all(&mut s, head.as_bytes());
            let _ = std::io::Write::write_all(&mut s, PNG);
        });
        let e = fetch(&format!("{base}/big.png"), local(true)).unwrap_err();
        assert!(e.to_string().contains("MB"), "{e}");
        // No length given: counted while reading.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut req = [0u8; 2048];
            let _ = std::io::Read::read(&mut s, &mut req);
            let _ = std::io::Write::write_all(&mut s, b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
            let _ = std::io::Write::write_all(&mut s, PNG);
            let chunk = vec![0u8; 1024 * 1024];
            for _ in 0..21 {
                if std::io::Write::write_all(&mut s, &chunk).is_err() {
                    return;
                }
            }
        });
        let e = fetch(&format!("{base}/big.png"), local(true)).unwrap_err();
        assert!(e.to_string().contains("MB"), "{e}");
    }

    #[test]
    fn server_errors_and_non_pictures_keep_a_reason() {
        let base = serve(vec![("404 Not Found".into(), String::new(), b"nope".to_vec())]);
        let e = fetch(&format!("{base}/a.png"), local(true)).unwrap_err();
        assert!(e.to_string().contains("404"), "{e}");
        let base = serve(vec![("200 OK".into(), "Content-Type: image/png\r\n".into(), b"<html>hi</html>".to_vec())]);
        let e = fetch(&format!("{base}/a.png"), local(true)).unwrap_err();
        assert!(e.to_string().contains("그림 파일이 아닙니다"), "{e}");
    }

    #[test]
    fn a_silent_server_times_out() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (_s, _) = listener.accept().unwrap();
            std::thread::sleep(Duration::from_secs(40));
        });
        let start = std::time::Instant::now();
        assert!(fetch(&format!("{base}/a.png"), local(true)).is_err());
        assert!(start.elapsed() < Duration::from_secs(35));
    }

    #[test]
    fn svg_is_never_taken_and_says_why() {
        let svgs: Vec<String> = [
            r##"<?xml version="1.0"?><!-- drawn --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>"##,
            // A namespace prefix hides the script from a plain text search.
            r#"<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></s:svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/2000/svg"><x:script>alert(1)</x:script></svg>"#,
            r#"<svg xmlns:h="http://www.w3.org/1999/xhtml"><h:foreignObject><h:iframe src="https://a.com"/></h:foreignObject></svg>"#,
            r#"<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///C:/a">]><svg>&x;</svg>"#,
            // Two- and three-byte spaces (NBSP, ideographic space, narrow NBSP) around names.
            "<svg\u{a0}onload=\"alert(1)\"></svg>",
            "\u{feff} <svg\u{3000}viewBox=\"0 0 1 1\">\u{202f}<rect\u{a0}width=\"1\"/>\u{3000}</svg>",
            "<SVG\u{2009}XMLNS=\"http://www.w3.org/2000/svg\"/>",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        for svg in &svgs {
            let e = picture_kind(svg.as_bytes()).unwrap_err();
            assert_eq!(e.to_string(), SVG_REFUSED, "{svg}");
        }
        // Spaces of every width at every place: never a panic, never taken.
        for space in ['\u{a0}', '\u{3000}', '\u{202f}', '\u{2009}', ' '] {
            for at in 0..40 {
                let mut svg = String::from(r#"<svg a="1"><rect b="2"/></svg>"#);
                let at = svg.char_indices().nth(at % svg.chars().count()).map_or(0, |(i, _)| i);
                svg.insert(at, space);
                assert!(picture_kind(svg.as_bytes()).is_err());
            }
        }
        // Cut in the middle of a multi-byte character at the 4096-byte look-ahead.
        let mut long = "<svg>".to_string();
        while long.len() < 4095 {
            long.push('\u{3000}');
        }
        assert!(picture_kind(long.as_bytes()).is_err());
        assert_eq!(picture_kind(b"<html><svg></svg></html>").unwrap_err().to_string(), "그림 파일이 아닙니다");
        assert_eq!(picture_kind(b"<svgfoo/>").unwrap_err().to_string(), "그림 파일이 아닙니다");
        // Through the server too, whatever the address or the type it claims.
        let base = serve(vec![("200 OK".into(), "Content-Type: image/png\r\n".into(), svgs[0].clone().into_bytes())]);
        let e = fetch(&format!("{base}/logo.png"), local(true)).unwrap_err();
        assert_eq!(e.to_string(), SVG_REFUSED);
    }

    /// A server answering every connection after `delay`, with a redirect chain /0 → /1 → … → picture.
    fn slow_chain(hops: usize, delay: Duration) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for n in 0..=hops {
                let Ok((mut s, _)) = listener.accept() else { return };
                let mut req = [0u8; 2048];
                let _ = std::io::Read::read(&mut s, &mut req);
                std::thread::sleep(delay);
                let head = if n < hops {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: /{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        n + 1
                    )
                } else {
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", PNG.len())
                };
                let _ = std::io::Write::write_all(&mut s, head.as_bytes());
                if n == hops {
                    let _ = std::io::Write::write_all(&mut s, PNG);
                }
            }
        });
        addr
    }

    #[test]
    fn one_time_limit_for_all_redirect_hops() {
        // Each hop alone is well within the limit; together they are not.
        let total = Duration::from_millis(1500);
        let policy = Policy { total, ..local(true) };
        let base = slow_chain(3, Duration::from_millis(600));
        let start = Instant::now();
        let e = fetch(&format!("{base}/0"), policy).unwrap_err();
        assert_eq!(e.to_string(), TOO_SLOW);
        assert!(start.elapsed() < total + Duration::from_millis(800), "{:?}", start.elapsed());
        // The same chain fits in a longer limit.
        let base = slow_chain(3, Duration::from_millis(200));
        assert!(fetch(&format!("{base}/0"), policy).is_ok());
    }

    #[test]
    fn a_body_dripping_past_the_limit_is_cut() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut req = [0u8; 2048];
            let _ = std::io::Read::read(&mut s, &mut req);
            let _ = std::io::Write::write_all(
                &mut s,
                b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n",
            );
            let _ = std::io::Write::write_all(&mut s, PNG);
            for _ in 0..30 {
                std::thread::sleep(Duration::from_millis(100));
                if std::io::Write::write_all(&mut s, b"x").is_err() {
                    return;
                }
            }
        });
        let policy = Policy { total: Duration::from_millis(1000), ..local(true) };
        let start = Instant::now();
        assert_eq!(fetch(&format!("{base}/a.png"), policy).unwrap_err().to_string(), TOO_SLOW);
        assert!(start.elapsed() < Duration::from_millis(2500));
    }

    #[test]
    fn finds_the_same_picture_already_saved() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("다른.png"), b"\x89PNG\r\n\x1a\nother pictur").unwrap();
        fs::write(dir.path().join("b.png"), PNG).unwrap();
        fs::write(dir.path().join("a.PNG"), PNG).unwrap();
        fs::write(dir.path().join("a.jpg"), PNG).unwrap();
        assert_eq!(same_file_in(dir.path(), PNG, "png").as_deref(), Some("a.PNG"));
        assert_eq!(same_file_in(dir.path(), b"new", "png"), None);
        assert_eq!(same_file_in(&dir.path().join("없음"), PNG, "png"), None);
    }

    #[test]
    fn remembers_addresses_per_note_folder() {
        let a = PathBuf::from("E:/v1");
        let b = PathBuf::from("E:/v2");
        remember(&a, " https://x.com/a.png ", "첨부/a.png");
        assert_eq!(remembered(&a, "https://x.com/a.png").as_deref(), Some("첨부/a.png"));
        assert_eq!(remembered(&b, "https://x.com/a.png"), None);
    }

    // --- picture formats: structure, not only the first bytes ---

    fn jpeg() -> Vec<u8> {
        let mut j = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00".to_vec();
        j.extend_from_slice(b"\xff\xdb\x00\x43\x00");
        j.extend_from_slice(&[1u8; 64]);
        j.extend_from_slice(b"\xff\xc0\x00\x11\x08\x00\x01\x00\x01\x03\x01\x22\x00\x02\x11\x01\x03\x11\x01");
        j.extend_from_slice(b"\xff\xda\x00\x0c\x03\x01\x00\x02\x11\x03\x11\x00\x3f\x00\x12\x34\xff\xd9");
        j
    }
    const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02\x44\x01\x00\x3b";
    fn webp_lossless() -> Vec<u8> {
        let body = b"\x2f\x00\x00\x00\x00\x88\x88\x08\x08";
        let mut w = b"RIFF".to_vec();
        w.extend_from_slice(&((4 + 8 + body.len() + body.len() % 2) as u32).to_le_bytes());
        w.extend_from_slice(b"WEBPVP8L");
        w.extend_from_slice(&(body.len() as u32).to_le_bytes());
        w.extend_from_slice(body);
        if body.len() % 2 == 1 {
            w.push(0);
        }
        w
    }
    fn iso_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut b = ((8 + payload.len()) as u32).to_be_bytes().to_vec();
        b.extend_from_slice(kind);
        b.extend_from_slice(payload);
        b
    }
    /// ftyp, then meta (version/flags + pitm, iinf, iloc), then mdat with 4 bytes; the
    /// meta box starts at 28 and mdat at the end. `skip` leaves one meta child out.
    fn avif_without(skip: &[u8; 4], mdat: &[u8]) -> Vec<u8> {
        let mut a = b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00avifmif1miaf".to_vec();
        let mut meta = vec![0u8; 4];
        for (kind, payload) in
            [(b"pitm", &[0u8, 0, 0, 0, 0, 1][..]), (b"iinf", &[0u8; 6][..]), (b"iloc", &[0u8; 8][..])]
        {
            if kind != skip {
                meta.extend_from_slice(&iso_box(kind, payload));
            }
        }
        a.extend_from_slice(&iso_box(b"meta", &meta));
        a.extend_from_slice(&iso_box(b"mdat", mdat));
        a
    }
    fn avif() -> Vec<u8> {
        avif_without(b"none", b"\x01\x02\x03\x04")
    }
    const REAL_PNG: &[u8] = include_bytes!("../icons/32x32.png");
    const REAL_JPEG: &[u8] = include_bytes!("../testdata/web_image/windows.jpg");
    const PADDED_JPEG: &[u8] = include_bytes!("../testdata/web_image/windows-padded.jpg");
    const REAL_GIF: &[u8] = include_bytes!("../testdata/web_image/windows.gif");

    #[test]
    fn real_pictures_pass_their_structure_check() {
        assert_eq!(picture_kind(PNG).unwrap(), "png");
        assert_eq!(picture_kind(&jpeg()).unwrap(), "jpg");
        assert_eq!(picture_kind(GIF).unwrap(), "gif");
        assert_eq!(picture_kind(&webp_lossless()).unwrap(), "webp");
        assert_eq!(picture_kind(&avif()).unwrap(), "avif");
        assert_eq!(crc32(b"IEND"), 0xae42_6082);
        // Files written by Windows (System.Drawing) and the app's own icon.
        assert_eq!(picture_kind(REAL_PNG).unwrap(), "png");
        assert_eq!(picture_kind(REAL_JPEG).unwrap(), "jpg");
        assert_eq!(picture_kind(REAL_GIF).unwrap(), "gif");
        // Extra bytes after the end of a picture do not matter to decoders.
        let mut tail = REAL_PNG.to_vec();
        tail.extend_from_slice(b"\0\0");
        assert_eq!(picture_kind(&tail).unwrap(), "png");
    }

    #[test]
    fn a_jpeg_with_fill_bytes_before_its_markers_is_taken() {
        // Windows decodes this the same as windows.jpg: 0xFF x3 before every marker after SOI.
        assert!(PADDED_JPEG.windows(4).any(|w| w == b"\xff\xff\xff\xff"));
        assert_eq!(picture_kind(PADDED_JPEG).unwrap(), "jpg");
        let mut j = jpeg();
        let sos = j.windows(2).position(|w| w == b"\xff\xda").unwrap();
        j.splice(sos..sos, [0xff, 0xff]);
        let eoi = j.len() - 2;
        j.splice(eoi..eoi, [0xff]);
        assert_eq!(picture_kind(&j).unwrap(), "jpg");
    }

    #[test]
    fn a_picture_cut_before_its_data_is_refused() {
        // PNG: signature and IHDR only (33 bytes); no IEND; no IDAT; a chunk CRC broken.
        assert!(picture_kind(&REAL_PNG[..33]).is_err());
        assert!(picture_kind(&REAL_PNG[..REAL_PNG.len() - 12]).is_err());
        let mut no_idat = PNG[..33].to_vec();
        no_idat.extend_from_slice(&PNG[PNG.len() - 12..]);
        assert!(picture_kind(&no_idat).is_err());
        let mut p = REAL_PNG.to_vec();
        p[40] ^= 1;
        assert!(picture_kind(&p).is_err());
        // JPEG: cut right after the SOS marker, inside the scan header, inside the data;
        // no EOI; a scan with no data; a scan before the frame header.
        let sos = REAL_JPEG.windows(2).position(|w| w == b"\xff\xda").unwrap();
        for cut in [sos + 2, sos + 6, REAL_JPEG.len() - 10, REAL_JPEG.len() - 2] {
            assert!(picture_kind(&REAL_JPEG[..cut]).is_err(), "cut at {cut}");
        }
        let j = jpeg();
        let mut empty_scan = j[..j.len() - 4].to_vec();
        empty_scan.extend_from_slice(b"\xff\xd9");
        assert!(picture_kind(&empty_scan).is_err());
        let sof = j.windows(2).position(|w| w == b"\xff\xc0").unwrap();
        let mut no_frame = j[..sof].to_vec();
        no_frame.extend_from_slice(&j[sof + 19..]);
        assert!(picture_kind(&no_frame).is_err());
        // GIF: no trailer; no image (only the header and trailer); image without LZW data.
        assert!(picture_kind(&REAL_GIF[..REAL_GIF.len() - 1]).is_err());
        let mut no_image = GIF[..19].to_vec();
        no_image.push(0x3b);
        assert!(picture_kind(&no_image).is_err());
        let mut no_lzw = GIF[..30].to_vec();
        no_lzw.extend_from_slice(b"\x00\x3b");
        assert!(picture_kind(&no_lzw).is_err());
        // WebP: VP8X with no frame; VP8L with no bitstream; a VP8 key frame whose
        // first partition is longer than the chunk.
        let vp8x = [b"RIFF\x16\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00".as_slice(), &[0u8; 10]].concat();
        assert!(picture_kind(&vp8x).is_err());
        let empty = b"RIFF\x0c\x00\x00\x00WEBPVP8L\x00\x00\x00\x00";
        assert!(picture_kind(empty).is_err());
        let frame = b"\x50\x02\x00\x9d\x01\x2a\x01\x00\x01\x00\x00\x00";
        let mut vp8 = b"RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00".to_vec();
        vp8.extend_from_slice(frame);
        assert!(picture_kind(&vp8).is_err());
        // The same frame with a first partition that fits is taken.
        let mut ok = vp8.clone();
        ok[20..22].copy_from_slice(&[0x20, 0x00]); // first partition of 1 byte
        assert_eq!(picture_kind(&ok).unwrap(), "webp");
        // AVIF: no iloc, no pitm, no iinf; an empty mdat and no idat; no mdat at all.
        for skip in [b"iloc", b"pitm", b"iinf"] {
            assert!(picture_kind(&avif_without(skip, b"\x01")).is_err());
        }
        assert!(picture_kind(&avif_without(b"none", b"")).is_err());
        let a = avif();
        assert!(picture_kind(&a[..a.len() - 12]).is_err());
    }

    #[test]
    fn a_picture_signature_alone_or_followed_by_text_is_refused() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#;
        let starts: [&[u8]; 6] = [
            b"\x89PNG\r\n\x1a\n",
            b"\xff\xd8\xff\xe0",
            b"GIF89a",
            b"RIFF\x40\x00\x00\x00WEBPVP8 ",
            b"\x00\x00\x00\x20ftypavif",
            b"\x00\x00\x00\x14ftypavis\x00\x00\x00\x00avif",
        ];
        for start in starts {
            for tail in [
                svg.as_bytes(),
                b"<html><body>x</body></html>".as_slice(),
                b"rest of the picture".as_slice(),
                b"".as_slice(),
            ] {
                let mut b = start.to_vec();
                b.extend_from_slice(tail);
                assert!(picture_kind(&b).is_err(), "{:?}", String::from_utf8_lossy(&b));
            }
        }
        // All-text after a signature says it is an SVG when it is one.
        let mut gif_svg = b"GIF89a".to_vec();
        gif_svg.extend_from_slice(svg.as_bytes());
        assert_eq!(picture_kind(&gif_svg).unwrap_err().to_string(), SVG_REFUSED);
        // Text documents of every kind are refused before any picture check.
        for doc in ["<?xml version=\"1.0\"?><root/>", "<!DOCTYPE html><html></html>", "just words", "\u{feff}  <svg/>"]
        {
            assert!(picture_kind(doc.as_bytes()).is_err(), "{doc}");
        }
        assert!(picture_kind(b"").is_err());
    }

    #[test]
    fn broken_structures_are_refused() {
        // PNG: wrong header CRC, zero width, impossible depth.
        let mut p = PNG.to_vec();
        p[29] ^= 1;
        assert!(picture_kind(&p).is_err());
        let mut p = PNG.to_vec();
        p[16..20].copy_from_slice(&[0; 4]);
        let crc = crc32(&p[12..29]).to_be_bytes();
        p[29..33].copy_from_slice(&crc);
        assert!(picture_kind(&p).is_err());
        let mut p = PNG.to_vec();
        p[24] = 3;
        let crc = crc32(&p[12..29]).to_be_bytes();
        p[29..33].copy_from_slice(&crc);
        assert!(picture_kind(&p).is_err());
        // JPEG: a segment running past the end; no frame header before the scan.
        let mut j = jpeg();
        j[4..6].copy_from_slice(&[0xff, 0xff]);
        assert!(picture_kind(&j).is_err());
        assert!(picture_kind(b"\xff\xd8\xff\xda\x00\x02\x00\x00").is_err());
        // GIF: zero size; no block after the colour table.
        let mut g = GIF.to_vec();
        g[6] = 0;
        assert!(picture_kind(&g).is_err());
        assert!(picture_kind(&GIF[..13]).is_err());
        // WebP: RIFF length past the end; unknown chunk.
        let mut w = webp_lossless();
        w[4] = 0xff;
        assert!(picture_kind(&w).is_err());
        let mut w = webp_lossless();
        w[12..16].copy_from_slice(b"ABCD");
        assert!(picture_kind(&w).is_err());
        // AVIF: odd ftyp size, no AVIF brand, no meta box, a box running past the end.
        let mut a = avif();
        a[3] = 0x1d;
        assert!(picture_kind(&a).is_err());
        let mut a = avif();
        a[8..12].copy_from_slice(b"heic");
        a[16..20].copy_from_slice(b"heic");
        assert!(picture_kind(&a).is_err());
        let a = avif();
        let mdat = a.len() - 12;
        let mut no_meta = a[..28].to_vec();
        no_meta.extend_from_slice(&a[mdat..]);
        assert!(picture_kind(&no_meta).is_err());
        let mut a = avif();
        a[mdat + 3] = 0x40;
        assert!(picture_kind(&a).is_err());
    }

    // --- the deadline also covers name lookups ---

    fn slow_lookup(netloc: &str) -> io::Result<Vec<SocketAddr>> {
        std::thread::sleep(Duration::from_secs(5));
        system_lookup(netloc)
    }

    #[test]
    fn a_slow_name_lookup_ends_at_the_deadline() {
        let base = serve(vec![ok(PNG)]);
        let policy = Policy { total: Duration::from_millis(800), lookup: slow_lookup, ..local(true) };
        let start = Instant::now();
        let e = fetch(&format!("{base}/a.png"), policy).unwrap_err();
        assert_eq!(e.to_string(), TOO_SLOW);
        assert!(start.elapsed() < Duration::from_millis(2000), "{:?}", start.elapsed());
        // A lookup that answers in time is used as usual.
        let addr = base.trim_start_matches("http://").to_string();
        assert_eq!(lookup_until(system_lookup, &addr, Instant::now() + Duration::from_secs(5)).unwrap().len(), 1);
    }
}
