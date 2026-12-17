use serde::{Deserialize, Serialize};

pub const LIVE_GATEWAY_RELAYS: [&str; 3] = [
    "wss://relay.damus.io",
    "wss://relay.primal.net",
    "wss://temp.iris.to",
];
pub const LIVE_GATEWAY_STORAGE: [&str; 2] = ["https://cdn.iris.to", "https://upload.iris.to"];

pub const LIVE_HLS_SEGMENT_SECONDS: u32 = 6;
pub const LIVE_HLS_TARGET_BITRATE: u32 = 400_000;
pub const LIVE_HLS_AUDIO_BITRATE: u32 = 48_000;
pub const LIVE_HLS_OVERLAY_TEXT: &str = "HD on video.iris.to";

const MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveGatewayServer {
    pub url: String,
    pub write: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveGatewayUrls {
    pub streaming: String,
    pub recording: String,
    pub media: String,
}

fn trim_trailing_slashes(s: &str) -> &str {
    s.trim_end_matches('/')
}

pub fn can_publish_live_gateway(relays: &[&str], servers: &[LiveGatewayServer]) -> bool {
    let has_relay = relays
        .iter()
        .any(|r| LIVE_GATEWAY_RELAYS.contains(&trim_trailing_slashes(r)));
    if !has_relay {
        return false;
    }
    servers
        .iter()
        .any(|s| s.write && LIVE_GATEWAY_STORAGE.contains(&trim_trailing_slashes(&s.url)))
}

pub fn resolve_live_gateway_origin(
    relays: &[&str],
    servers: &[LiveGatewayServer],
    default_origin: &str,
) -> Option<String> {
    if can_publish_live_gateway(relays, servers) {
        Some(trim_trailing_slashes(default_origin).to_string())
    } else {
        None
    }
}

pub fn live_gateway_urls(gateway_origin: &str, pubkey: &str, id: &str) -> LiveGatewayUrls {
    let base = format!("{}/live/{}/{}", trim_trailing_slashes(gateway_origin), pubkey, id);
    LiveGatewayUrls {
        streaming: format!("{}/index.m3u8", base),
        recording: format!("{}/recording.m3u8", base),
        media: format!("{}/media.mp4", base),
    }
}

#[inline]
fn all_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

#[inline]
fn valid_extinf_number(s: &str) -> bool {
    if let Some((whole, frac)) = s.split_once('.') {
        all_digits(whole) && all_digits(frac)
    } else {
        all_digits(s)
    }
}

/// Fast, zero-regex validator ensuring an HLS playlist only references byte ranges
/// in `media.mp4` from the same signed tree.
pub fn valid_hls_playlist(text: &str) -> bool {
    let trimmed = text.trim_end_matches(|c: char| c.is_whitespace());
    let mut lines = trimmed.split('\n');
    if lines.next() != Some("#EXTM3U") {
        return false;
    }
    let mut has_media = false;
    for line in lines {
        if line == "media.mp4" {
            has_media = true;
            continue;
        }
        if line == "#EXTM3U" || line == "#EXT-X-ENDLIST" {
            continue;
        }
        if let Some(rest) = line
            .strip_prefix("#EXT-X-VERSION:")
            .or_else(|| line.strip_prefix("#EXT-X-TARGETDURATION:"))
            .or_else(|| line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:"))
        {
            if !all_digits(rest) {
                return false;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MAP:URI=\"media.mp4\",BYTERANGE=\"") {
            let Some(digits) = rest.strip_suffix("@0\"") else {
                return false;
            };
            if !all_digits(digits) {
                return false;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let Some(num) = rest.strip_suffix(',') else {
                return false;
            };
            if !valid_extinf_number(num) {
                return false;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            let Some((len, off)) = rest.split_once('@') else {
                return false;
            };
            if !all_digits(len) || !all_digits(off) {
                return false;
            }
            continue;
        }
        return false;
    }
    has_media
}

/// Parse HTTP `Range: bytes=start-end` into `(Option<start>, Option<exclusive_end>)`.
pub fn parse_byte_range_header(value: &str) -> Option<(Option<u64>, Option<u64>)> {
    let rest = value.strip_prefix("bytes=")?;
    let (start_s, end_s) = rest.split_once('-')?;
    if start_s.is_empty() && end_s.is_empty() {
        return None;
    }
    let start = if start_s.is_empty() {
        None
    } else {
        if !all_digits(start_s) {
            return None;
        }
        let v: u64 = start_s.parse().ok()?;
        if v > MAX_SAFE_INTEGER {
            return None;
        }
        Some(v)
    };
    let end = if end_s.is_empty() {
        None
    } else {
        if !all_digits(end_s) {
            return None;
        }
        let v: u64 = end_s.parse().ok()?;
        let excl = v.checked_add(1)?;
        if excl > MAX_SAFE_INTEGER {
            return None;
        }
        Some(excl)
    };
    Some((start, end))
}

/// Resolve an optional HTTP `Range` header against a file `size` into `[start, end)`.
pub fn resolve_byte_range(value: Option<&str>, size: u64) -> Option<(u64, u64)> {
    let Some(header) = value else {
        return Some((0, size));
    };
    let (start_opt, end_opt) = parse_byte_range_header(header)?;
    let start = match start_opt {
        Some(s) => s,
        None => {
            let suffix = end_opt?.checked_sub(1)?;
            size.saturating_sub(suffix)
        }
    };
    let end = match (start_opt, end_opt) {
        (Some(_), Some(e)) => size.min(e),
        _ => size,
    };
    if start < end && end <= MAX_SAFE_INTEGER {
        Some((start, end))
    } else {
        None
    }
}
