use crate::gateway::live_gateway_urls;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const LIVE_ACTIVITY_KIND: u16 = 30311;
pub const LIVE_TREE_PREFIX: &str = "videos/live-";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveActivityEventTemplate {
    pub kind: u16,
    pub created_at: u64,
    pub content: String,
    pub tags: Vec<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityTemplateInput {
    pub id: String,
    pub pubkey: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub watch_url: String,
    pub started_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<u64>,
    pub created_at_sec: u64,
    #[serde(default)]
    pub relay_hints: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_recording: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default)]
    pub hashtags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    #[serde(default)]
    pub extra_tags: Vec<Vec<String>>,
}

pub fn is_live_uuid(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, &c)| matches!(i, 8 | 13 | 18 | 23) || c.is_ascii_hexdigit())
}

pub fn live_tree_name(id: &str) -> String {
    format!("{}{}", LIVE_TREE_PREFIX, id)
}

pub fn extract_live_uuid_from_tree_name(tree_name: &str) -> Option<&str> {
    let id = tree_name.strip_prefix(LIVE_TREE_PREFIX)?;
    if is_live_uuid(id) {
        Some(id)
    } else {
        None
    }
}

fn is_local_or_private_host(host_raw: &str) -> bool {
    let host = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host.ends_with(".localhost") || host == "::1" {
        return true;
    }
    if host.starts_with("127.") || host.starts_with("10.") || host.starts_with("192.168.") {
        return true;
    }
    if let Some(rest) = host.strip_prefix("172.") {
        if let Some(octet_str) = rest.split('.').next() {
            if let Ok(octet) = octet_str.parse::<u8>() {
                if (16..=31).contains(&octet) {
                    return true;
                }
            }
        }
    }
    false
}

/// Normalize public `wss://` relay hints matching WHATWG `new URL(raw).href`
/// (rejecting credentials, fragments, non-wss schemes, and loopback/private hosts).
pub fn normalize_public_relay_hints(relays: &[&str], limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for &raw in relays {
        let trimmed = raw.trim();
        let Some(rest) = trimmed
            .strip_prefix("wss://")
            .or_else(|| trimmed.strip_prefix("WSS://"))
        else {
            continue;
        };
        if rest.contains('#') || rest.contains(' ') {
            continue;
        }
        let (authority, path_and_query) = match rest.find(|c| c == '/' || c == '?') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        if authority.is_empty() || authority.contains('@') {
            continue;
        }
        let (host, port_opt) = if authority.starts_with('[') {
            let Some(end_bracket) = authority.find(']') else {
                continue;
            };
            let h = &authority[..=end_bracket];
            let rem = &authority[end_bracket + 1..];
            if rem.is_empty() {
                (h, None)
            } else if let Some(p) = rem.strip_prefix(':') {
                (h, Some(p))
            } else {
                continue;
            }
        } else if let Some((h, p)) = authority.split_once(':') {
            (h, Some(p))
        } else {
            (authority, None)
        };
        if is_local_or_private_host(host) {
            continue;
        }
        let port_str = match port_opt {
            None => "",
            Some(p) => {
                let Ok(n) = p.parse::<u16>() else { continue };
                if n == 443 {
                    ""
                } else {
                    p
                }
            }
        };
        let lower_host = host.to_ascii_lowercase();
        let mut normalized = String::with_capacity(6 + lower_host.len() + path_and_query.len() + 8);
        normalized.push_str("wss://");
        normalized.push_str(&lower_host);
        if !port_str.is_empty() {
            normalized.push(':');
            normalized.push_str(port_str);
        }
        if path_and_query.is_empty() {
            normalized.push('/');
        } else if path_and_query.starts_with('?') {
            normalized.push('/');
            normalized.push_str(path_and_query);
        } else {
            normalized.push_str(path_and_query);
        }
        if seen.insert(normalized.clone()) {
            out.push(normalized);
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

pub fn build_live_activity_template(input: &LiveActivityTemplateInput) -> LiveActivityEventTemplate {
    let ended = input.ended_at_ms.is_some();
    let mut tags: Vec<Vec<String>> = vec![
        vec!["d".into(), input.id.clone()],
        vec!["title".into(), input.title.clone()],
        vec!["p".into(), input.pubkey.clone(), "".into(), "Host".into()],
        vec!["starts".into(), (input.started_at_ms / 1000).to_string()],
        vec!["status".into(), if ended { "ended" } else { "live" }.into()],
        vec!["r".into(), input.watch_url.clone()],
    ];
    if let Some(summary) = &input.summary {
        tags.push(vec!["summary".into(), summary.clone()]);
    }
    if let Some(image) = &input.image {
        if !image.is_empty() {
            tags.push(vec!["image".into(), image.clone()]);
        }
    }
    if !input.relay_hints.is_empty() {
        let mut rtag = Vec::with_capacity(1 + input.relay_hints.len());
        rtag.push("relays".into());
        rtag.extend(input.relay_hints.iter().cloned());
        tags.push(rtag);
    }
    if let Some(ended_at) = input.ended_at_ms {
        tags.push(vec!["ends".into(), (ended_at / 1000).to_string()]);
    }
    if let Some(origin) = &input.gateway_origin {
        if !origin.is_empty() {
            let urls = live_gateway_urls(origin, &input.pubkey, &input.id);
            if !ended {
                tags.push(vec!["streaming".into(), urls.streaming]);
            } else if input.include_recording != Some(false) {
                tags.push(vec!["recording".into(), urls.recording]);
            }
        }
    }
    for t in &input.hashtags {
        if !t.is_empty() {
            tags.push(vec!["t".into(), t.clone()]);
        }
    }
    for extra in &input.extra_tags {
        if !extra.is_empty() {
            tags.push(extra.clone());
        }
    }
    if let Some(client) = &input.client {
        if !client.is_empty() {
            tags.push(vec!["client".into(), client.clone()]);
        }
    }
    LiveActivityEventTemplate {
        kind: LIVE_ACTIVITY_KIND,
        created_at: input.created_at_sec,
        content: String::new(),
        tags,
    }
}
