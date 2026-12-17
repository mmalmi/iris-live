use crate::ebml::{read_ebml_header, MAX_SAFE_INTEGER};
use crate::fmp4_hls::{ArchiveHeaderPatch, Fmp4HlsIndex};
use serde::{Deserialize, Serialize};

const RECENT_POINTS: usize = 16;
const HISTORY_POINTS: usize = 256 - RECENT_POINTS;
const MAX_WEBM_META_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveJoinPoint {
    pub init_bytes: u64,
    pub media_offset: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDvrIndex {
    pub init_bytes: u64,
    pub edge_ms: u64,
    pub points: Vec<[u64; 2]>,
}

fn ebml_uint(data: &[u8]) -> Result<u64, &'static str> {
    let mut value: u64 = 0;
    for &b in data {
        value = value.checked_mul(256).ok_or("Invalid EBML integer")?
            .checked_add(b as u64)
            .ok_or("Invalid EBML integer")?;
    }
    if value > MAX_SAFE_INTEGER {
        return Err("Invalid EBML integer");
    }
    Ok(value)
}

fn ebml_children<F>(data: &[u8], mut each: F) -> Result<(), &'static str>
where
    F: FnMut(u32, &[u8]) -> Result<(), &'static str>,
{
    let mut at = 0usize;
    while at < data.len() {
        let h = read_ebml_header(data, at)
            .map_err(|_| "Invalid WebM metadata")?
            .ok_or("Invalid WebM metadata")?;
        let sz = usize::try_from(h.size.ok_or("Invalid WebM metadata")?)
            .map_err(|_| "Invalid WebM metadata")?;
        let next = h.payload.checked_add(sz).ok_or("Invalid WebM metadata")?;
        if next > data.len() {
            return Err("Invalid WebM metadata");
        }
        each(h.id, &data[h.payload..next])?;
        at = next;
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct BlockGroupState {
    end: u64,
    referenced: bool,
    time_ms: Option<f64>,
}

/// Zero-copy streaming WebM block header indexer.
/// Uses a 16-byte stack carry buffer across chunk boundaries instead of copying full chunks.
struct WebmIndex {
    offset: u64,
    carry: [u8; 16],
    carry_len: usize,
    left: u64,
    element: u32,
    small: [u8; 11],
    large: Vec<u8>,
    use_large: bool,
    capture_len: usize,
    copied: usize,
    init_bytes: u64,
    scale_ns: u64,
    video_track: u64,
    audio_track: u64,
    cluster_offset: u64,
    cluster_time: Option<u64>,
    indexed_cluster: bool,
    group: Option<BlockGroupState>,
    disabled: bool,
}

impl WebmIndex {
    fn new() -> Self {
        Self {
            offset: 0,
            carry: [0u8; 16],
            carry_len: 0,
            left: 0,
            element: 0,
            small: [0u8; 11],
            large: Vec::new(),
            use_large: false,
            capture_len: 0,
            copied: 0,
            init_bytes: 0,
            scale_ns: 1_000_000,
            video_track: 0,
            audio_track: 0,
            cluster_offset: 0,
            cluster_time: None,
            indexed_cluster: false,
            group: None,
            disabled: false,
        }
    }

    fn observe<F>(&mut self, chunk: &[u8], sample: &mut F)
    where
        F: FnMut(u64, f64, f64, Option<u64>),
    {
        if self.disabled || chunk.is_empty() {
            return;
        }
        let base = self.offset;
        self.offset += chunk.len() as u64;
        let mut at = 0usize;

        if self.observe_inner(chunk, base, &mut at, sample).is_err() {
            self.disabled = true;
            self.carry_len = 0;
            self.large.clear();
        }
    }

    fn observe_inner<F>(
        &mut self,
        chunk: &[u8],
        base: u64,
        at: &mut usize,
        sample: &mut F,
    ) -> Result<(), &'static str>
    where
        F: FnMut(u64, f64, f64, Option<u64>),
    {
        while *at < chunk.len() {
            if self.left > 0 {
                let avail = (chunk.len() - *at) as u64;
                let bytes = self.left.min(avail) as usize;
                let copy = bytes.min(self.capture_len - self.copied);
                if copy > 0 {
                    if self.use_large {
                        self.large[self.copied..self.copied + copy]
                            .copy_from_slice(&chunk[*at..*at + copy]);
                    } else {
                        self.small[self.copied..self.copied + copy]
                            .copy_from_slice(&chunk[*at..*at + copy]);
                    }
                    self.copied += copy;
                }
                self.left -= bytes as u64;
                *at += bytes;
                if self.left == 0 {
                    self.finish_element(sample)?;
                }
            } else if self.carry_len > 0 {
                // Stitch at most 16 bytes for an EBML header straddling a chunk boundary.
                let start = base + (*at as u64) - (self.carry_len as u64);
                let take = (16 - self.carry_len).min(chunk.len() - *at);
                self.carry[self.carry_len..self.carry_len + take]
                    .copy_from_slice(&chunk[*at..*at + take]);
                let total = self.carry_len + take;
                match read_ebml_header(&self.carry[..total], 0).map_err(|_| "Invalid EBML header")? {
                    None => {
                        self.carry_len = total;
                        *at += take;
                        return Ok(());
                    }
                    Some(h) => {
                        let consumed_from_chunk = h.payload - self.carry_len;
                        self.carry_len = 0;
                        *at += consumed_from_chunk;
                        self.enter_element(h.id, h.size, start, base + (*at as u64), sample)?;
                    }
                }
            } else {
                match read_ebml_header(chunk, *at).map_err(|_| "Invalid EBML header")? {
                    None => {
                        let rem = chunk.len() - *at;
                        if rem > self.carry.len() {
                            return Err("Oversized EBML header carry");
                        }
                        self.carry[..rem].copy_from_slice(&chunk[*at..]);
                        self.carry_len = rem;
                        return Ok(());
                    }
                    Some(h) => {
                        let start = base + (*at as u64);
                        *at = h.payload;
                        self.enter_element(h.id, h.size, start, base + (*at as u64), sample)?;
                    }
                }
            }

            if let Some(group) = self.group {
                if base + (*at as u64) >= group.end {
                    if let Some(ms) = group.time_ms {
                        self.emit_block(ms, !group.referenced, sample);
                    }
                    self.group = None;
                }
            }
        }
        Ok(())
    }

    fn enter_element<F>(
        &mut self,
        id: u32,
        size: Option<u64>,
        start: u64,
        payload_abs: u64,
        sample: &mut F,
    ) -> Result<(), &'static str>
    where
        F: FnMut(u64, f64, f64, Option<u64>),
    {
        self.element = id;
        if id == 0x1f43b675 {
            if self.init_bytes == 0 {
                self.init_bytes = start;
            }
            self.cluster_offset = start;
            self.cluster_time = None;
            self.indexed_cluster = false;
        } else if id == 0xa0 {
            if let Some(sz) = size {
                self.group = Some(BlockGroupState {
                    end: payload_abs.saturating_add(sz),
                    referenced: false,
                    time_ms: None,
                });
            }
        } else if id != 0x18538067 {
            let sz = size.ok_or("Unknown EBML leaf size")?;
            self.left = sz;
            let capture = if id == 0x1549a966 || id == 0x1654ae6b {
                if sz > MAX_WEBM_META_BYTES as u64 {
                    return Err("Oversized WebM metadata");
                }
                sz as usize
            } else if id == 0xe7 || id == 0xa3 || id == 0xa1 {
                sz.min(11) as usize
            } else {
                if id == 0xfb {
                    if let Some(g) = &mut self.group {
                        g.referenced = true;
                    }
                }
                0
            };
            self.capture_len = capture;
            self.copied = 0;
            if capture > self.small.len() {
                self.use_large = true;
                self.large.resize(capture, 0);
            } else {
                self.use_large = false;
            }
            if self.left == 0 {
                self.finish_element(sample)?;
            }
        }
        Ok(())
    }

    fn finish_element<F>(&mut self, sample: &mut F) -> Result<(), &'static str>
    where
        F: FnMut(u64, f64, f64, Option<u64>),
    {
        match self.element {
            0x1549a966 => {
                let mut scale = self.scale_ns;
                let data = if self.use_large {
                    &self.large[..self.capture_len]
                } else {
                    &self.small[..self.capture_len]
                };
                ebml_children(data, |id, val| {
                    if id == 0x2ad7b1 {
                        scale = ebml_uint(val)?;
                    }
                    Ok(())
                })?;
                self.scale_ns = scale;
            }
            0x1654ae6b => {
                let mut vtrack = self.video_track;
                let mut atrack = self.audio_track;
                let data = if self.use_large {
                    &self.large[..self.capture_len]
                } else {
                    &self.small[..self.capture_len]
                };
                ebml_children(data, |id, entry| {
                    if id != 0xae {
                        return Ok(());
                    }
                    let mut number = 0u64;
                    let mut ttype = 0u64;
                    ebml_children(entry, |key, val| {
                        if key == 0xd7 {
                            number = ebml_uint(val)?;
                        } else if key == 0x83 {
                            ttype = ebml_uint(val)?;
                        }
                        Ok(())
                    })?;
                    if ttype == 1 && vtrack == 0 {
                        vtrack = number;
                    } else if ttype == 2 && atrack == 0 {
                        atrack = number;
                    }
                    Ok(())
                })?;
                self.video_track = vtrack;
                self.audio_track = atrack;
            }
            0xe7 => {
                let data = &self.small[..self.capture_len];
                self.cluster_time = Some(ebml_uint(data)?);
            }
            0xa1 | 0xa3 => {
                let target_track = if self.video_track != 0 {
                    self.video_track
                } else {
                    self.audio_track
                };
                let data = &self.small[..self.capture_len];
                let Some(cluster_time) = self.cluster_time else {
                    return Ok(());
                };
                if target_track == 0 || data.is_empty() || data[0] == 0 {
                    return Ok(());
                }
                let width = data[0].leading_zeros() as usize + 1;
                if data.len() < width + 3 {
                    return Ok(());
                }
                let mut track = (data[0] & (0xffu8 >> width)) as u64;
                for &b in &data[1..width] {
                    track = (track << 8) | (b as u64);
                }
                if track != target_track {
                    return Ok(());
                }
                let relative = i16::from_be_bytes([data[width], data[width + 1]]) as i64;
                let ms = ((cluster_time as i64 + relative) as f64) * (self.scale_ns as f64)
                    / 1_000_000.0;
                if self.element == 0xa3 {
                    let key = (data[width + 2] & 0x80) != 0;
                    self.emit_block(ms, key, sample);
                } else if let Some(g) = &mut self.group {
                    g.time_ms = Some(ms);
                }
            }
            _ => {}
        }
        Ok(())
    }

    #[inline]
    fn emit_block<F>(&mut self, ms: f64, key: bool, sample: &mut F)
    where
        F: FnMut(u64, f64, f64, Option<u64>),
    {
        let usable = key && !self.indexed_cluster;
        sample(
            self.init_bytes,
            ms,
            ms,
            if usable { Some(self.cluster_offset) } else { None },
        );
        if usable {
            self.indexed_cluster = true;
        }
    }
}

enum Parser {
    Webm(WebmIndex),
    Fmp4(Fmp4HlsIndex),
}

struct IndexState {
    init_bytes: u64,
    edge_ms: u64,
    spacing: u64,
    history: Vec<[u64; 2]>,
    recent: Vec<[u64; 2]>,
}

impl IndexState {
    fn new() -> Self {
        Self {
            init_bytes: 0,
            edge_ms: 0,
            spacing: 2000,
            history: Vec::new(),
            recent: Vec::with_capacity(RECENT_POINTS + 1),
        }
    }

    #[inline]
    fn record(&mut self, init: u64, time: f64, end: f64, sync_offset: Option<u64>) {
        if init == 0 || !time.is_finite() || !end.is_finite() {
            return;
        }
        self.init_bytes = init;
        let end_rounded = js_round(end).max(0.0) as u64;
        if end_rounded > self.edge_ms {
            self.edge_ms = end_rounded;
        }
        let Some(offset) = sync_offset else {
            return;
        };
        let ms = js_round(time).max(0.0) as u64;
        if let Some(&prev) = self.recent.last() {
            if ms <= prev[0] || offset <= prev[1] {
                return;
            }
        }
        self.recent.push([ms, offset]);
        if self.recent.len() <= RECENT_POINTS {
            return;
        }
        let oldest = self.recent.remove(0);
        if let Some(&last_hist) = self.history.last() {
            if oldest[0].saturating_sub(last_hist[0]) < self.spacing {
                return;
            }
        }
        self.history.push(oldest);
        if self.history.len() > HISTORY_POINTS {
            self.spacing *= 2;
            let mut write = 0usize;
            for read in (0..self.history.len()).step_by(2) {
                self.history[write] = self.history[read];
                write += 1;
            }
            self.history.truncate(write);
        }
    }
}

/// Match JavaScript `Math.round(x)` (ties toward +infinity).
#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// Bounded, progressively coarser keyframe history plus latest keyframes for live joins.
pub struct LiveVideoIndex {
    parser: Parser,
    collect_playlist: bool,
    state: IndexState,
}

impl LiveVideoIndex {
    pub fn new(mime_type: &str, collect_playlist: bool, min_segment_seconds: f64) -> Self {
        let parser = if mime_type.starts_with("video/mp4") {
            Parser::Fmp4(Fmp4HlsIndex::new(collect_playlist, min_segment_seconds))
        } else {
            Parser::Webm(WebmIndex::new())
        };
        Self {
            parser,
            collect_playlist,
            state: IndexState::new(),
        }
    }

    pub fn observe(&mut self, chunk: &[u8]) {
        let state = &mut self.state;
        match &mut self.parser {
            Parser::Webm(w) => w.observe(chunk, &mut |init, t, e, off| state.record(init, t, e, off)),
            Parser::Fmp4(m) => {
                m.observe_with_callback(chunk, |init, t, e, off| state.record(init, t, e, off))
            }
        }
    }

    pub fn hls(&self) -> Option<&Fmp4HlsIndex> {
        if !self.collect_playlist {
            return None;
        }
        match &self.parser {
            Parser::Fmp4(m) => Some(m),
            Parser::Webm(_) => None,
        }
    }

    pub fn archive_header(&self) -> Option<ArchiveHeaderPatch> {
        match &self.parser {
            Parser::Fmp4(m) => m.archive_header(),
            Parser::Webm(_) => None,
        }
    }

    pub fn dvr(&self) -> Option<LiveDvrIndex> {
        if self.state.recent.is_empty() {
            return None;
        }
        let mut points = Vec::with_capacity(self.state.history.len() + self.state.recent.len());
        points.extend_from_slice(&self.state.history);
        points.extend_from_slice(&self.state.recent);
        Some(LiveDvrIndex {
            init_bytes: self.state.init_bytes,
            edge_ms: self.state.edge_ms,
            points,
        })
    }

    pub fn join_point(&self) -> Option<LiveJoinPoint> {
        let threshold = self.state.edge_ms as i64 - 3000;
        let point = self
            .state
            .recent
            .iter()
            .rev()
            .find(|&&[ms, _]| (ms as i64) <= threshold)
            .or_else(|| self.state.recent.first())?;
        if point[1] > self.state.init_bytes {
            Some(LiveJoinPoint {
                init_bytes: self.state.init_bytes,
                media_offset: point[1],
            })
        } else {
            None
        }
    }
}
