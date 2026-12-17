pub mod activity;
pub mod ebml;
pub mod fmp4_hls;
pub mod gateway;
pub mod snapshot;
pub mod video_index;

pub use activity::{
    build_live_activity_template, extract_live_uuid_from_tree_name, is_live_uuid, live_tree_name,
    normalize_public_relay_hints, LiveActivityEventTemplate, LiveActivityTemplateInput,
    LIVE_ACTIVITY_KIND, LIVE_TREE_PREFIX,
};
pub use ebml::{
    encode_webm_duration_patch, read_ebml_header, reserve_webm_duration, EbmlError, EbmlHeader,
    WebmDurationSlot,
};
pub use fmp4_hls::{ArchiveHeaderPatch, Fmp4HlsIndex};
pub use gateway::{
    can_publish_live_gateway, live_gateway_urls, parse_byte_range_header, resolve_byte_range,
    resolve_live_gateway_origin, valid_hls_playlist, LiveGatewayServer, LiveGatewayUrls,
    LIVE_GATEWAY_RELAYS, LIVE_GATEWAY_STORAGE, LIVE_HLS_AUDIO_BITRATE, LIVE_HLS_OVERLAY_TEXT,
    LIVE_HLS_SEGMENT_SECONDS, LIVE_HLS_TARGET_BITRATE,
};
pub use snapshot::{indexed_mp4, join_at_time, parse_dvr_index, LiveVideoSnapshot};
pub use video_index::{LiveDvrIndex, LiveJoinPoint, LiveVideoIndex};

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    fn to_hex(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(bytes.len() * 2);
        for &b in bytes {
            use std::fmt::Write;
            let _ = write!(s, "{:02x}", b);
        }
        s
    }

    fn from_hex(s: &str) -> Vec<u8> {
        assert_eq!(s.len() % 2, 0);
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct GoldenVectors {
        version: u32,
        webm: WebmVector,
        fmp4: Fmp4Vector,
        gateway: GatewayVector,
        activity: ActivityVector,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WebmVector {
        input_hex: String,
        reserved_hex: String,
        duration_slot: WebmDurationSlot,
        patch_duration_ms: f64,
        patch_hex: String,
        dvr: LiveDvrIndex,
        join_point: Option<LiveJoinPoint>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SeekCheck {
        sec: f64,
        join: LiveJoinPoint,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fmp4Vector {
        fixture_size: usize,
        live_playlist_1s: String,
        archive_playlist_1s: String,
        archive_playlist_6s: String,
        archive_header_offset: u64,
        archive_header_hex: String,
        dvr: LiveDvrIndex,
        join_point: Option<LiveJoinPoint>,
        seeks: Vec<SeekCheck>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ByteRangeParsed {
        start: Option<u64>,
        end: Option<u64>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ByteRangeCase {
        header: String,
        size: u64,
        parsed: Option<ByteRangeParsed>,
        resolved: Option<(u64, u64)>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct GatewayVector {
        pubkey: String,
        id: String,
        video_urls: LiveGatewayUrls,
        games_urls: LiveGatewayUrls,
        valid_playlists: Vec<String>,
        invalid_playlists: Vec<String>,
        byte_ranges: Vec<ByteRangeCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ActivityCase {
        name: String,
        input: LiveActivityTemplateInput,
        expected: LiveActivityEventTemplate,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ActivityVector {
        relay_hints_input: Vec<String>,
        relay_hints_expected: Vec<String>,
        cases: Vec<ActivityCase>,
    }

    #[test]
    fn golden_vectors_match_bit_for_bit() {
        let v: GoldenVectors =
            serde_json::from_str(include_str!("../../test-vectors/vectors.json")).unwrap();
        assert_eq!(v.version, 1);

        // WebM duration reservation, patch, DVR, join point
        let input = from_hex(&v.webm.input_hex);
        let (reserved, slot) = reserve_webm_duration(&input);
        assert_eq!(to_hex(&reserved), v.webm.reserved_hex);
        let slot = slot.expect("slot");
        assert_eq!(slot, v.webm.duration_slot);
        let patch = encode_webm_duration_patch(&slot, v.webm.patch_duration_ms);
        assert_eq!(to_hex(&patch), v.webm.patch_hex);

        let mut webm_idx = LiveVideoIndex::new("video/webm;codecs=vp8", false, 6.0);
        for chunk in reserved.chunks(5) {
            webm_idx.observe(chunk);
        }
        assert_eq!(webm_idx.dvr().unwrap(), v.webm.dvr);
        assert_eq!(webm_idx.join_point(), v.webm.join_point);

        // fMP4 HLS playlists, archive header, DVR, seeks
        let mp4 = include_bytes!("../../test-vectors/live-activity.mp4");
        assert_eq!(mp4.len(), v.fmp4.fixture_size);
        let mut mp4_1s = LiveVideoIndex::new("video/mp4;codecs=avc1.42E01E,mp4a.40.2", true, 1.0);
        for chunk in mp4.chunks(7) {
            mp4_1s.observe(chunk);
        }
        assert_eq!(mp4_1s.hls().unwrap().playlist(true).unwrap(), v.fmp4.live_playlist_1s);
        assert_eq!(mp4_1s.hls().unwrap().playlist(false).unwrap(), v.fmp4.archive_playlist_1s);
        let arch = mp4_1s.archive_header().unwrap();
        assert_eq!(arch.offset, v.fmp4.archive_header_offset);
        assert_eq!(to_hex(&arch.bytes), v.fmp4.archive_header_hex);
        let dvr = mp4_1s.dvr().unwrap();
        assert_eq!(dvr, v.fmp4.dvr);
        assert_eq!(mp4_1s.join_point(), v.fmp4.join_point);
        for sc in &v.fmp4.seeks {
            assert_eq!(join_at_time(&dvr, sc.sec), sc.join, "seek at {}s", sc.sec);
        }

        let mut mp4_6s = Fmp4HlsIndex::new(true, 6.0);
        mp4_6s.observe(mp4);
        assert_eq!(mp4_6s.playlist(false).unwrap(), v.fmp4.archive_playlist_6s);

        // Gateway URLs, playlists, byte ranges
        assert_eq!(
            live_gateway_urls("https://video.iris.to/", &v.gateway.pubkey, &v.gateway.id),
            v.gateway.video_urls
        );
        assert_eq!(
            live_gateway_urls("https://games.iris.to", &v.gateway.pubkey, &v.gateway.id),
            v.gateway.games_urls
        );
        for p in &v.gateway.valid_playlists {
            assert!(valid_hls_playlist(p), "expected valid playlist");
        }
        for p in &v.gateway.invalid_playlists {
            assert!(!valid_hls_playlist(p), "expected invalid playlist: {:?}", p);
        }
        for br in &v.gateway.byte_ranges {
            let expected_parsed = br.parsed.as_ref().map(|p| (p.start, p.end));
            assert_eq!(
                parse_byte_range_header(&br.header),
                expected_parsed,
                "parse {}",
                br.header
            );
            assert_eq!(
                resolve_byte_range(Some(&br.header), br.size),
                br.resolved,
                "resolve {}",
                br.header
            );
        }

        // Activity & relay hints
        let refs: Vec<&str> = v.activity.relay_hints_input.iter().map(String::as_str).collect();
        assert_eq!(normalize_public_relay_hints(&refs, 3), v.activity.relay_hints_expected);
        for c in &v.activity.cases {
            assert_eq!(build_live_activity_template(&c.input), c.expected, "case {}", c.name);
        }
    }

    #[test]
    fn edge_cases_and_invariants() {
        // Malformed / truncated EBML
        assert_eq!(read_ebml_header(&[], 0), Ok(None));
        assert!(read_ebml_header(&[0x00, 0x01], 0).is_err());

        // Disabling playlist collection (or using WebM) yields no HLS playlist index
        let mp4 = include_bytes!("../../test-vectors/live-activity.mp4");
        let mut no_hls_mp4 = LiveVideoIndex::new("video/mp4;codecs=avc1.42E01E,opus", false, 1.0);
        no_hls_mp4.observe(mp4);
        assert!(no_hls_mp4.hls().is_none());
        assert!(no_hls_mp4.dvr().is_some());
        let webm_only = LiveVideoIndex::new("video/webm;codecs=vp8", true, 6.0);
        assert!(webm_only.hls().is_none());

        // UUID & tree name round-trip
        let id = "6dfa2dee-1c45-44bc-9ae0-e4017c328cdf";
        assert!(is_live_uuid(id));
        assert!(!is_live_uuid("not-a-uuid"));
        assert_eq!(extract_live_uuid_from_tree_name(&live_tree_name(id)), Some(id));
        assert_eq!(extract_live_uuid_from_tree_name("videos/other"), None);

        // DVR validation & binary-search seek (up to 256 points)
        let mut dvr_points = Vec::new();
        for i in 0..256u64 {
            dvr_points.push([i * 1000, 1000 + i * 500]);
        }
        let dvr = LiveDvrIndex {
            init_bytes: 1000,
            edge_ms: 256_000,
            points: dvr_points,
        };
        let j = join_at_time(&dvr, 150.5);
        assert_eq!(j.media_offset, 1000 + 150 * 500);
        let dvr_val = serde_json::to_value(&dvr).unwrap();
        assert_eq!(parse_dvr_index(&dvr_val, 500_000), Some(dvr.clone()));
        assert_eq!(parse_dvr_index(&serde_json::json!({}), 500_000), None);

        // Snapshot parsing
        let snap = LiveVideoSnapshot {
            id: id.into(),
            activity: None,
            mime_type: "video/mp4;codecs=avc1.42E01E,mp4a.40.2".into(),
            live: true,
            size: 500_000,
            join: Some(LiveJoinPoint { init_bytes: 1000, media_offset: 9206 }),
            dvr: Some(dvr),
            duration: None,
            checkpoint_at: None,
            started_at: None,
            bitrate: None,
            variant: None,
        };
        assert!(snap.live);
        assert!(indexed_mp4(&snap));

        // Gateway eligibility & origin resolution
        let valid_servers = [LiveGatewayServer { url: "https://upload.iris.to/".into(), write: true }];
        assert!(!can_publish_live_gateway(&["wss://other.relay/"], &valid_servers));
        assert!(!can_publish_live_gateway(&["wss://temp.iris.to/"], &[LiveGatewayServer { url: "https://upload.iris.to/".into(), write: false }]));
        assert!(can_publish_live_gateway(&["wss://temp.iris.to"], &valid_servers));
        assert_eq!(
            resolve_live_gateway_origin(&["wss://temp.iris.to/"], &valid_servers, "https://games.iris.to/"),
            Some("https://games.iris.to".to_string())
        );
        assert_eq!(
            resolve_live_gateway_origin(&["wss://other.relay/"], &valid_servers, "https://games.iris.to/"),
            None
        );
    }
}
