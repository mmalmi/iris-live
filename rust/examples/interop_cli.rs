use iris_live::{
    build_live_activity_template, can_publish_live_gateway, encode_webm_duration_patch,
    join_at_time, live_gateway_urls, normalize_public_relay_hints, parse_byte_range_header,
    reserve_webm_duration, resolve_byte_range, valid_hls_playlist, ArchiveHeaderPatch,
    Fmp4HlsIndex, LiveActivityEventTemplate, LiveActivityTemplateInput, LiveDvrIndex,
    LiveGatewayServer, LiveJoinPoint, LiveVideoIndex, WebmDurationSlot,
};
use serde::{Deserialize, Serialize};
use std::io::{self, Read};

fn to_hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write;
        let _ = write!(s, "{:02x}", b);
    }
    s
}

fn from_hex(s: &str) -> Vec<u8> {
    assert!(s.len() % 2 == 0, "odd hex length");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("valid hex"))
        .collect()
}

fn ebml(id: &[u8], payload: &[u8]) -> Vec<u8> {
    assert!(payload.len() < 127);
    let mut out = Vec::with_capacity(id.len() + 1 + payload.len());
    out.extend_from_slice(id);
    out.push(0x80 | payload.len() as u8);
    out.extend_from_slice(payload);
    out
}

fn make_streaming_webm(clusters: usize, step_ms: u16) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&ebml(&[0x1a, 0x45, 0xdf, 0xa3], &ebml(&[0x42, 0x82], b"webm")));
    // Segment with unknown size
    out.extend_from_slice(&[0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    out.extend_from_slice(&ebml(
        &[0x15, 0x49, 0xa9, 0x66],
        &ebml(&[0x2a, 0xd7, 0xb1], &[0x0f, 0x42, 0x40]),
    ));
    let mut track_entry = Vec::new();
    track_entry.extend_from_slice(&ebml(&[0xd7], &[1]));
    track_entry.extend_from_slice(&ebml(&[0x83], &[1]));
    out.extend_from_slice(&ebml(&[0x16, 0x54, 0xae, 0x6b], &ebml(&[0xae], &track_entry)));
    for i in 0..clusters {
        let t = (i as u16) * step_ms;
        out.extend_from_slice(&[0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
        let ts_bytes = if t < 256 { vec![t as u8] } else { t.to_be_bytes().to_vec() };
        out.extend_from_slice(&ebml(&[0xe7], &ts_bytes));
        // Keyframe SimpleBlock + 2 delta SimpleBlocks
        out.extend_from_slice(&ebml(&[0xa3], &[0x81, 0x00, 0x00, 0x80, 0xaa, 0xbb, 0xcc]));
        out.extend_from_slice(&ebml(&[0xa3], &[0x81, 0x00, 0x21, 0x00, 0x11, 0x22]));
        out.extend_from_slice(&ebml(&[0xa3], &[0x81, 0x00, 0x42, 0x00, 0x33, 0x44]));
    }
    out
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InteropPayload {
    webm_hex: String,
    webm_reserved_hex: String,
    webm_slot: WebmDurationSlot,
    webm_duration_ms: f64,
    webm_patch_hex: String,
    webm_dvr: LiveDvrIndex,
    webm_join: Option<LiveJoinPoint>,
    fmp4_live_playlist_1s: String,
    fmp4_archive_playlist_1s: String,
    fmp4_archive_playlist_6s: String,
    fmp4_archive_header: ArchiveHeaderPatch,
    fmp4_dvr: LiveDvrIndex,
    fmp4_join: Option<LiveJoinPoint>,
    seek_checks: Vec<(f64, LiveJoinPoint)>,
    activity_input: LiveActivityTemplateInput,
    activity_template: LiveActivityEventTemplate,
    relay_hints_in: Vec<String>,
    relay_hints_out: Vec<String>,
}

fn verify(raw: &str) {
    let p: InteropPayload = serde_json::from_str(raw).expect("parse interop JSON");

    // 1. WebM duration reservation & patch
    let webm = from_hex(&p.webm_hex);
    let (reserved, slot) = reserve_webm_duration(&webm);
    assert_eq!(to_hex(&reserved), p.webm_reserved_hex, "reserved WebM mismatch");
    let slot = slot.expect("expected WebM duration slot");
    assert_eq!(slot, p.webm_slot, "WebM duration slot mismatch");
    let patch = encode_webm_duration_patch(&slot, p.webm_duration_ms);
    assert_eq!(to_hex(&patch), p.webm_patch_hex, "WebM duration patch mismatch");

    // 2. WebM streaming DVR & join point under odd 11-byte chunk splits
    let mut webm_idx = LiveVideoIndex::new("video/webm;codecs=vp8", false, 6.0);
    for chunk in reserved.chunks(11) {
        webm_idx.observe(chunk);
    }
    assert_eq!(webm_idx.dvr().expect("webm dvr"), p.webm_dvr, "WebM DVR mismatch");
    assert_eq!(webm_idx.join_point(), p.webm_join, "WebM join point mismatch");

    // 3. Real fMP4 fixture under odd 13-byte chunk splits (1s and 6s)
    let mp4 = include_bytes!("../../test-vectors/live-activity.mp4");
    let mut mp4_1s = LiveVideoIndex::new("video/mp4;codecs=avc1.42E01E,mp4a.40.2", true, 1.0);
    for chunk in mp4.chunks(13) {
        mp4_1s.observe(chunk);
    }
    assert_eq!(
        mp4_1s.hls().unwrap().playlist(true).expect("live 1s playlist"),
        p.fmp4_live_playlist_1s,
        "fMP4 live 1s playlist mismatch"
    );
    assert_eq!(
        mp4_1s.hls().unwrap().playlist(false).expect("archive 1s playlist"),
        p.fmp4_archive_playlist_1s,
        "fMP4 archive 1s playlist mismatch"
    );
    assert!(valid_hls_playlist(&p.fmp4_live_playlist_1s));
    assert!(valid_hls_playlist(&p.fmp4_archive_playlist_1s));
    assert_eq!(
        mp4_1s.archive_header().expect("archive header"),
        p.fmp4_archive_header,
        "fMP4 archive header mismatch"
    );
    let dvr = mp4_1s.dvr().expect("fmp4 dvr");
    assert_eq!(dvr, p.fmp4_dvr, "fMP4 DVR mismatch");
    assert_eq!(mp4_1s.join_point(), p.fmp4_join, "fMP4 join point mismatch");

    let mut mp4_6s = Fmp4HlsIndex::new(true, 6.0);
    for chunk in mp4.chunks(17) {
        mp4_6s.observe(chunk);
    }
    assert_eq!(mp4_6s.playlist(true), None);
    assert_eq!(
        mp4_6s.playlist(false).expect("archive 6s playlist"),
        p.fmp4_archive_playlist_6s,
        "fMP4 archive 6s playlist mismatch"
    );

    // 4. Seek checks
    for (sec, expected) in &p.seek_checks {
        assert_eq!(join_at_time(&dvr, *sec), *expected, "seek mismatch at {}s", sec);
    }

    // 5. NIP-53 & gateway checks
    let tmpl = build_live_activity_template(&p.activity_input);
    assert_eq!(tmpl, p.activity_template, "NIP-53 template mismatch");
    let refs: Vec<&str> = p.relay_hints_in.iter().map(String::as_str).collect();
    assert_eq!(normalize_public_relay_hints(&refs, 3), p.relay_hints_out);
    assert!(can_publish_live_gateway(
        &["wss://temp.iris.to/"],
        &[LiveGatewayServer { url: "https://upload.iris.to/".into(), write: true }]
    ));
    let urls = live_gateway_urls("https://games.iris.to", &"a".repeat(64), &p.activity_input.id);
    assert!(urls.streaming.ends_with("/index.m3u8"));
    assert_eq!(parse_byte_range_header("bytes=0-127"), Some((Some(0), Some(128))));
    assert_eq!(resolve_byte_range(Some("bytes=100-199"), 1000), Some((100, 200)));

    println!("RUST_VERIFIED_TS_OK");
}

fn generate() {
    let webm = make_streaming_webm(24, 1500);
    let (reserved, slot) = reserve_webm_duration(&webm);
    let slot = slot.expect("slot");
    let duration_ms = 36_420.5;
    let patch = encode_webm_duration_patch(&slot, duration_ms);

    let mut webm_idx = LiveVideoIndex::new("video/webm;codecs=vp8", false, 6.0);
    for chunk in reserved.chunks(19) {
        webm_idx.observe(chunk);
    }

    let mp4 = include_bytes!("../../test-vectors/live-activity.mp4");
    let mut mp4_1s = LiveVideoIndex::new("video/mp4;codecs=avc1.42E01E,mp4a.40.2", true, 1.0);
    for chunk in mp4.chunks(23) {
        mp4_1s.observe(chunk);
    }
    let mut mp4_6s = Fmp4HlsIndex::new(true, 6.0);
    mp4_6s.observe(mp4);

    let dvr = mp4_1s.dvr().expect("mp4 dvr");
    let seek_checks = vec![0.0, 0.5, 1.5, 2.5, 3.5, 99.0]
        .into_iter()
        .map(|s| (s, join_at_time(&dvr, s)))
        .collect();

    let relay_hints_in = vec![
        "ws://127.0.0.1:7777".to_string(),
        "wss://relay.damus.io".to_string(),
        "wss://temp.iris.to/".to_string(),
        "wss://relay.primal.net:443".to_string(),
        "wss://relay.snort.social".to_string(),
    ];
    let refs: Vec<&str> = relay_hints_in.iter().map(String::as_str).collect();
    let relay_hints_out = normalize_public_relay_hints(&refs, 3);

    let id = "ba223454-98cd-4574-87e6-123456789abc".to_string();
    let pubkey = "b".repeat(64);
    let activity_input = LiveActivityTemplateInput {
        id: id.clone(),
        pubkey: pubkey.clone(),
        title: "Rust Interop Stream · Iris Games".into(),
        summary: Some(format!("Watch live: https://games.iris.to/#watch={}.{}", pubkey, id)),
        watch_url: format!("https://games.iris.to/#watch={}.{}", pubkey, id),
        started_at_ms: 1_750_000_000_000,
        ended_at_ms: None,
        created_at_sec: 1_750_000_010,
        relay_hints: relay_hints_out.clone(),
        gateway_origin: Some("https://games.iris.to".into()),
        include_recording: Some(false),
        image: None,
        hashtags: vec!["gaming".into(), "iris-games".into()],
        client: Some("iris-games".into()),
        extra_tags: vec![],
    };
    let activity_template = build_live_activity_template(&activity_input);

    let payload = InteropPayload {
        webm_hex: to_hex(&webm),
        webm_reserved_hex: to_hex(&reserved),
        webm_slot: slot,
        webm_duration_ms: duration_ms,
        webm_patch_hex: to_hex(&patch),
        webm_dvr: webm_idx.dvr().expect("webm dvr"),
        webm_join: webm_idx.join_point(),
        fmp4_live_playlist_1s: mp4_1s.hls().unwrap().playlist(true).expect("live 1s"),
        fmp4_archive_playlist_1s: mp4_1s.hls().unwrap().playlist(false).expect("archive 1s"),
        fmp4_archive_playlist_6s: mp4_6s.playlist(false).expect("archive 6s"),
        fmp4_archive_header: mp4_1s.archive_header().expect("archive header"),
        fmp4_dvr: dvr,
        fmp4_join: mp4_1s.join_point(),
        seek_checks,
        activity_input,
        activity_template,
        relay_hints_in,
        relay_hints_out,
    };
    println!("{}", serde_json::to_string(&payload).expect("serialize"));
}

fn main() {
    let arg = std::env::args().nth(1).unwrap_or_default();
    match arg.as_str() {
        "verify" => {
            let mut buf = String::new();
            io::stdin().read_to_string(&mut buf).expect("read stdin");
            verify(&buf);
        }
        "generate" => generate(),
        _ => {
            eprintln!("Usage: interop_cli <verify|generate>");
            std::process::exit(2);
        }
    }
}
