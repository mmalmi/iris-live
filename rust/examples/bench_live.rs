use iris_live::{
    join_at_time, reserve_webm_duration, valid_hls_playlist, Fmp4HlsIndex, LiveVideoIndex,
};
use std::hint::black_box;
use std::time::Instant;

fn ebml(id: &[u8], payload: &[u8]) -> Vec<u8> {
    let size = payload.len();
    let mut out = Vec::with_capacity(id.len() + 4 + size);
    out.extend_from_slice(id);
    if size < 127 {
        out.push(0x80 | size as u8);
    } else {
        out.push(0x40 | ((size >> 8) as u8));
        out.push((size & 0xff) as u8);
    }
    out.extend_from_slice(payload);
    out
}

fn build_synthetic_webm(clusters: usize, blocks_per_cluster: usize, block_payload: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(clusters * blocks_per_cluster * (block_payload + 16));
    out.extend_from_slice(&ebml(&[0x1a, 0x45, 0xdf, 0xa3], &ebml(&[0x42, 0x82], b"webm")));
    out.extend_from_slice(&[0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    out.extend_from_slice(&ebml(
        &[0x15, 0x49, 0xa9, 0x66],
        &ebml(&[0x2a, 0xd7, 0xb1], &[0x0f, 0x42, 0x40]),
    ));
    let mut entry = Vec::new();
    entry.extend_from_slice(&ebml(&[0xd7], &[1]));
    entry.extend_from_slice(&ebml(&[0x83], &[1]));
    out.extend_from_slice(&ebml(&[0x16, 0x54, 0xae, 0x6b], &ebml(&[0xae], &entry)));

    let mut key_block = vec![0x55u8; 4 + block_payload];
    key_block[0] = 0x81;
    key_block[1] = 0x00;
    key_block[2] = 0x00;
    key_block[3] = 0x80;

    let mut delta_block = vec![0x33u8; 4 + block_payload];
    delta_block[0] = 0x81;
    delta_block[3] = 0x00;

    let key_elem = ebml(&[0xa3], &key_block);
    for c in 0..clusters {
        let ts = (c as u32) * 2000;
        out.extend_from_slice(&[0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
        out.extend_from_slice(&ebml(&[0xe7], &ts.to_be_bytes()));
        out.extend_from_slice(&key_elem);
        for b in 1..blocks_per_cluster {
            let rel = (b as u16) * 33;
            delta_block[1] = (rel >> 8) as u8;
            delta_block[2] = (rel & 0xff) as u8;
            out.extend_from_slice(&ebml(&[0xa3], &delta_block));
        }
    }
    out
}

fn main() {
    let mp4 = include_bytes!("../../test-vectors/live-activity.mp4");
    let webm = build_synthetic_webm(180, 30, 512); // ~6 minutes @ 15fps -> ~3 MiB WebM
    let (webm_reserved, _) = reserve_webm_duration(&webm);

    // 1. fMP4 + HLS streaming indexing (32 KiB chunks)
    let fmp4_iters = 1000;
    let t0 = Instant::now();
    let mut last_playlist = String::new();
    for _ in 0..fmp4_iters {
        let mut idx = LiveVideoIndex::new("video/mp4;codecs=avc1.42E01E,mp4a.40.2", true, 1.0);
        for chunk in mp4.chunks(32 * 1024) {
            idx.observe(black_box(chunk));
        }
        last_playlist = idx.hls().unwrap().playlist(false).unwrap();
        black_box(idx.archive_header());
    }
    let fmp4_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let fmp4_mb = (mp4.len() * fmp4_iters) as f64 / (1024.0 * 1024.0);
    println!(
        "rust_fmp4_hls_index: {:.2} ms for {} iters ({:.1} MiB/s)",
        fmp4_ms,
        fmp4_iters,
        fmp4_mb / (fmp4_ms / 1000.0)
    );

    // 2. WebM streaming indexing (16 KiB chunks, crossing EBML boundaries)
    let webm_iters = 50;
    let t1 = Instant::now();
    let mut sample_dvr = None;
    for _ in 0..webm_iters {
        let mut idx = LiveVideoIndex::new("video/webm;codecs=vp8", false, 6.0);
        for chunk in webm_reserved.chunks(16 * 1024 + 3) {
            idx.observe(black_box(chunk));
        }
        sample_dvr = idx.dvr();
        black_box(idx.join_point());
    }
    let webm_ms = t1.elapsed().as_secs_f64() * 1000.0;
    let webm_mb = (webm_reserved.len() * webm_iters) as f64 / (1024.0 * 1024.0);
    println!(
        "rust_webm_stream_index: {:.2} ms for {} iters ({:.1} MiB/s, {} DVR points)",
        webm_ms,
        webm_iters,
        webm_mb / (webm_ms / 1000.0),
        sample_dvr.as_ref().unwrap().points.len()
    );

    // 3. HLS playlist validation
    let pl_iters = 200_000;
    let t2 = Instant::now();
    let mut valid_count = 0usize;
    for _ in 0..pl_iters {
        if valid_hls_playlist(black_box(&last_playlist)) {
            valid_count += 1;
        }
    }
    let pl_ms = t2.elapsed().as_secs_f64() * 1000.0;
    println!(
        "rust_valid_hls_playlist: {:.2} ms for {} iters ({:.0} ops/s)",
        pl_ms,
        valid_count,
        (pl_iters as f64) / (pl_ms / 1000.0)
    );

    // 4. DVR binary search joinAtTime
    let dvr = sample_dvr.unwrap();
    let seek_iters = 1_000_000;
    let t3 = Instant::now();
    let mut acc = 0u64;
    for i in 0..seek_iters {
        let sec = ((i % 360) as f64) + 0.5;
        acc ^= join_at_time(black_box(&dvr), sec).media_offset;
    }
    let seek_ms = t3.elapsed().as_secs_f64() * 1000.0;
    black_box(acc);
    println!(
        "rust_dvr_join_at_time: {:.2} ms for {} iters ({:.1}M ops/s)",
        seek_ms,
        seek_iters,
        (seek_iters as f64) / (seek_ms * 1000.0)
    );

    // Sanity check standalone Fmp4HlsIndex
    let mut hls = Fmp4HlsIndex::new(true, 6.0);
    hls.observe(mp4);
    assert!(hls.playlist(false).is_some());
}
