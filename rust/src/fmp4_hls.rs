use serde::{Deserialize, Serialize};
use std::collections::HashMap;

const BOX_MOOV: u32 = u32::from_be_bytes(*b"moov");
const BOX_MOOF: u32 = u32::from_be_bytes(*b"moof");
const BOX_MDAT: u32 = u32::from_be_bytes(*b"mdat");
const BOX_TRAK: u32 = u32::from_be_bytes(*b"trak");
const BOX_MDIA: u32 = u32::from_be_bytes(*b"mdia");
const BOX_HDLR: u32 = u32::from_be_bytes(*b"hdlr");
const BOX_MINF: u32 = u32::from_be_bytes(*b"minf");
const BOX_STBL: u32 = u32::from_be_bytes(*b"stbl");
const BOX_STSD: u32 = u32::from_be_bytes(*b"stsd");
const BOX_TKHD: u32 = u32::from_be_bytes(*b"tkhd");
const BOX_MDHD: u32 = u32::from_be_bytes(*b"mdhd");
const BOX_MVEX: u32 = u32::from_be_bytes(*b"mvex");
const BOX_MVHD: u32 = u32::from_be_bytes(*b"mvhd");
const BOX_MEHD: u32 = u32::from_be_bytes(*b"mehd");
const BOX_TREX: u32 = u32::from_be_bytes(*b"trex");
const BOX_TRAF: u32 = u32::from_be_bytes(*b"traf");
const BOX_TFHD: u32 = u32::from_be_bytes(*b"tfhd");
const BOX_TFDT: u32 = u32::from_be_bytes(*b"tfdt");
const BOX_TRUN: u32 = u32::from_be_bytes(*b"trun");

const HANDLER_SOUN: u32 = u32::from_be_bytes(*b"soun");
const HANDLER_VIDE: u32 = u32::from_be_bytes(*b"vide");
const CODEC_MP4A: u32 = u32::from_be_bytes(*b"mp4a");
const CODEC_AVC1: u32 = u32::from_be_bytes(*b"avc1");
const CODEC_AVC3: u32 = u32::from_be_bytes(*b"avc3");

const MAX_HEADER_BYTES: usize = 4 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;

#[inline]
fn read_u32(data: &[u8], at: usize) -> Result<u32, &'static str> {
    let slice = data.get(at..at + 4).ok_or("MP4 out of bounds")?;
    Ok(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

#[inline]
fn read_u64(data: &[u8], at: usize) -> Result<u64, &'static str> {
    let slice = data.get(at..at + 8).ok_or("MP4 out of bounds")?;
    Ok(u64::from_be_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

#[derive(Clone, Copy)]
struct BoxSpan {
    kind: u32,
    start: usize,
    end: usize,
}

#[inline]
fn next_box(data: &[u8], at: &mut usize, end: usize) -> Result<Option<BoxSpan>, &'static str> {
    if *at >= end {
        return Ok(None);
    }
    if end - *at < 8 {
        return Err("Invalid MP4 box");
    }
    let normal = read_u32(data, *at)?;
    let kind = read_u32(data, *at + 4)?;
    let header = if normal == 1 { 16 } else { 8 };
    let size = if normal == 1 {
        if end - *at < 16 {
            return Err("Invalid MP4 box");
        }
        let s = read_u64(data, *at + 8)?;
        if s > MAX_SAFE_INTEGER {
            return Err("Invalid MP4 box");
        }
        usize::try_from(s).map_err(|_| "Invalid MP4 box")?
    } else if normal == 0 {
        end - *at
    } else {
        normal as usize
    };
    if size < header || size > end - *at {
        return Err("Invalid MP4 box");
    }
    let span = BoxSpan {
        kind,
        start: *at + header,
        end: *at + size,
    };
    *at += size;
    Ok(Some(span))
}

#[inline]
fn find_child(data: &[u8], start: usize, end: usize, kind: u32) -> Result<BoxSpan, &'static str> {
    let mut at = start;
    while let Some(b) = next_box(data, &mut at, end)? {
        if b.kind == kind {
            return Ok(b);
        }
    }
    Err("Missing MP4 child box")
}

#[derive(Clone, Copy)]
struct DurationField {
    offset: usize,
    wide: bool,
}

#[derive(Clone, Copy)]
struct TrackTiming {
    scale: u32,
    media: DurationField,
    track: DurationField,
    default_duration: u32,
    default_flags: u32,
    end: f64,
}

#[derive(Clone, Copy)]
struct Fragment {
    start: u64,
    time: f64,
    end_time: f64,
    presentation: f64,
    end_presentation: f64,
    sync: bool,
}

#[derive(Clone, Copy)]
struct Segment {
    start: u64,
    end: u64,
    duration: f64,
}

struct MovieHeader {
    data: Vec<u8>,
    offset: u64,
    duration: DurationField,
    scale: u32,
    extended: Option<DurationField>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveHeaderPatch {
    pub offset: u64,
    pub bytes: Vec<u8>,
}

fn duration_field(data: &[u8], b: BoxSpan, track: bool) -> Result<DurationField, &'static str> {
    let version = *data.get(b.start).ok_or("Invalid MP4 duration field")?;
    if version > 1 {
        return Err("Unsupported MP4 duration version");
    }
    let wide = version == 1;
    let offset = b.start + if wide { 24 } else { 16 } + if track { 4 } else { 0 };
    if offset + if wide { 8 } else { 4 } > b.end {
        return Err("Invalid MP4 duration field");
    }
    Ok(DurationField { offset, wide })
}

fn write_duration(buf: &mut [u8], field: DurationField, ticks: f64) {
    if !ticks.is_finite() || ticks < 0.0 || ticks.fract() != 0.0 || ticks > MAX_SAFE_INTEGER as f64 {
        return;
    }
    let v = ticks as u64;
    if field.wide {
        buf[field.offset..field.offset + 8].copy_from_slice(&v.to_be_bytes());
    } else if v < 0xffffffff {
        buf[field.offset..field.offset + 4].copy_from_slice(&(v as u32).to_be_bytes());
    }
}

/// Streaming ISO-BMFF fMP4 parser & HLS v7 byte-range playlist generator.
/// Reuses an internal scratch buffer across `moof` fragments for zero steady-state allocations.
pub struct Fmp4HlsIndex {
    header: [u8; 16],
    header_bytes: usize,
    remaining: u64,
    kind: u32,
    at: u64,
    box_start: u64,
    capturing: bool,
    payload: Vec<u8>,
    invalid: bool,
    compatible: Option<bool>,
    video_track: u32,
    tracks: HashMap<u32, TrackTiming>,
    pending_ends: Vec<(u32, f64)>,
    movie: Option<MovieHeader>,
    init_bytes: u64,
    pending: Option<Fragment>,
    current: Option<Fragment>,
    media_end: u64,
    segments: Vec<Segment>,
    target_duration: u64,
    collect_playlist: bool,
    min_segment_seconds: f64,
}

impl Fmp4HlsIndex {
    pub fn new(collect_playlist: bool, min_segment_seconds: f64) -> Self {
        let target = (min_segment_seconds.ceil() as i64).max(2) as u64;
        Self {
            header: [0u8; 16],
            header_bytes: 0,
            remaining: 0,
            kind: 0,
            at: 0,
            box_start: 0,
            capturing: false,
            payload: Vec::new(),
            invalid: false,
            compatible: None,
            video_track: 0,
            tracks: HashMap::new(),
            pending_ends: Vec::with_capacity(4),
            movie: None,
            init_bytes: 0,
            pending: None,
            current: None,
            media_end: 0,
            segments: Vec::new(),
            target_duration: target,
            collect_playlist,
            min_segment_seconds,
        }
    }

    pub fn unsupported(&self) -> bool {
        self.invalid || self.compatible == Some(false)
    }

    pub fn observe(&mut self, data: &[u8]) {
        self.observe_with_callback(data, |_, _, _, _| {});
    }

    pub fn observe_with_callback<F>(&mut self, data: &[u8], mut on_fragment: F)
    where
        F: FnMut(u64, f64, f64, Option<u64>),
    {
        if self.invalid {
            return;
        }
        if self.observe_inner(data, &mut on_fragment).is_err() {
            self.invalid = true;
            self.capturing = false;
            self.payload.clear();
        }
    }

    fn observe_inner<F>(&mut self, data: &[u8], on_fragment: &mut F) -> Result<(), &'static str>
    where
        F: FnMut(u64, f64, f64, Option<u64>),
    {
        let mut i = 0usize;
        while i < data.len() {
            if self.remaining == 0 {
                if self.header_bytes == 0 {
                    self.box_start = self.at;
                }
                let needed = if self.header_bytes >= 8
                    && u32::from_be_bytes([self.header[0], self.header[1], self.header[2], self.header[3]]) == 1
                {
                    16
                } else {
                    8
                };
                let n = (needed - self.header_bytes).min(data.len() - i);
                self.header[self.header_bytes..self.header_bytes + n]
                    .copy_from_slice(&data[i..i + n]);
                self.header_bytes += n;
                self.at += n as u64;
                i += n;
                if self.header_bytes < needed {
                    continue;
                }
                let normal =
                    u32::from_be_bytes([self.header[0], self.header[1], self.header[2], self.header[3]]);
                if normal == 1 && needed == 8 {
                    continue;
                }
                let size = if normal == 1 {
                    u64::from_be_bytes([
                        self.header[8],
                        self.header[9],
                        self.header[10],
                        self.header[11],
                        self.header[12],
                        self.header[13],
                        self.header[14],
                        self.header[15],
                    ])
                } else {
                    normal as u64
                };
                if size > MAX_SAFE_INTEGER || size < needed as u64 {
                    return Err("Unbounded MP4 box");
                }
                self.remaining = size - needed as u64;
                self.kind =
                    u32::from_be_bytes([self.header[4], self.header[5], self.header[6], self.header[7]]);
                self.header_bytes = 0;
                if self.kind == BOX_MOOV || self.kind == BOX_MOOF {
                    let rem = usize::try_from(self.remaining).map_err(|_| "Oversized MP4 header")?;
                    if rem > MAX_HEADER_BYTES {
                        return Err("Oversized MP4 header");
                    }
                    self.payload.clear();
                    self.payload.reserve(rem);
                    self.capturing = true;
                } else {
                    self.capturing = false;
                }
                if self.remaining == 0 {
                    self.finish_box(on_fragment)?;
                }
                continue;
            }
            let n = (self.remaining.min((data.len() - i) as u64)) as usize;
            if self.capturing {
                self.payload.extend_from_slice(&data[i..i + n]);
            }
            self.remaining -= n as u64;
            i += n;
            self.at += n as u64;
            if self.remaining == 0 {
                self.finish_box(on_fragment)?;
            }
        }
        Ok(())
    }

    fn parse_initialization(&mut self) -> Result<(), &'static str> {
        let data = &self.payload;
        let mut avc = false;
        let mut has_audio = false;
        let mut aac = false;
        let mut mvex: Option<BoxSpan> = None;
        let mut mvhd: Option<BoxSpan> = None;

        let mut at = 0usize;
        while let Some(b) = next_box(data, &mut at, data.len())? {
            match b.kind {
                BOX_TRAK => {
                    let mdia = find_child(data, b.start, b.end, BOX_MDIA)?;
                    let hdlr = find_child(data, mdia.start, mdia.end, BOX_HDLR)?;
                    let handler = read_u32(data, hdlr.start + 8)?;
                    let minf = find_child(data, mdia.start, mdia.end, BOX_MINF)?;
                    let stbl = find_child(data, minf.start, minf.end, BOX_STBL)?;
                    let stsd = find_child(data, stbl.start, stbl.end, BOX_STSD)?;
                    let codec = read_u32(data, stsd.start + 12)?;
                    if handler == HANDLER_SOUN {
                        has_audio = true;
                        if codec == CODEC_MP4A {
                            aac = true;
                        }
                    }
                    let tkhd = find_child(data, b.start, b.end, BOX_TKHD)?;
                    let mdhd = find_child(data, mdia.start, mdia.end, BOX_MDHD)?;
                    let media = duration_field(data, mdhd, false)?;
                    let tkhd_ver = *data.get(tkhd.start).ok_or("Invalid tkhd")?;
                    let id = read_u32(data, tkhd.start + if tkhd_ver != 0 { 20 } else { 12 })?;
                    let scale = read_u32(data, media.offset - 4)?;
                    if id == 0 || scale == 0 {
                        return Err("Invalid MP4 track timescale or id");
                    }
                    self.tracks.insert(
                        id,
                        TrackTiming {
                            scale,
                            media,
                            track: duration_field(data, tkhd, true)?,
                            default_duration: 0,
                            default_flags: 0,
                            end: 0.0,
                        },
                    );
                    if handler == HANDLER_VIDE && self.video_track == 0 {
                        avc = codec == CODEC_AVC1 || codec == CODEC_AVC3;
                        self.video_track = id;
                    }
                }
                BOX_MVEX => mvex = Some(b),
                BOX_MVHD => mvhd = Some(b),
                _ => {}
            }
        }
        self.compatible = Some(avc && (!has_audio || aac));
        if self.video_track == 0 {
            return Err("Missing MP4 video track");
        }
        let mvex = mvex.ok_or("Not fragmented MP4")?;
        let mvhd = mvhd.ok_or("Missing MP4 movie header")?;
        let duration = duration_field(data, mvhd, false)?;
        let scale = read_u32(data, duration.offset - 4)?;
        let mut extended = None;

        let mut mvex_at = mvex.start;
        while let Some(b) = next_box(data, &mut mvex_at, mvex.end)? {
            if b.kind == BOX_MEHD {
                let ver = *data.get(b.start).ok_or("Invalid mehd")?;
                let wide = ver == 1;
                if ver <= 1 && b.start + if wide { 12 } else { 8 } <= b.end {
                    extended = Some(DurationField {
                        offset: b.start + 4,
                        wide,
                    });
                }
            } else if b.kind == BOX_TREX {
                let track_id = read_u32(data, b.start + 4)?;
                if let Some(track) = self.tracks.get_mut(&track_id) {
                    track.default_duration = read_u32(data, b.start + 12)?;
                    track.default_flags = read_u32(data, b.start + 20)?;
                }
            }
        }
        self.movie = Some(MovieHeader {
            data: self.payload.clone(),
            offset: self.at - self.payload.len() as u64,
            duration,
            scale,
            extended,
        });
        Ok(())
    }

    fn parse_fragment(&mut self) -> Result<Option<Fragment>, &'static str> {
        let data = &self.payload;
        let mut video: Option<Fragment> = None;
        self.pending_ends.clear();

        let mut at = 0usize;
        while let Some(traf) = next_box(data, &mut at, data.len())? {
            if traf.kind != BOX_TRAF {
                continue;
            }
            let tfhd = find_child(data, traf.start, traf.end, BOX_TFHD)?;
            let head = tfhd.start;
            let id = read_u32(data, head + 4)?;
            let Some(&track) = self.tracks.get(&id) else {
                continue;
            };
            let flags = read_u32(data, head)? & 0xffffff;
            let mut pos = head + 8 + if flags & 1 != 0 { 8 } else { 0 } + if flags & 2 != 0 { 4 } else { 0 };
            let default_dur = if flags & 8 != 0 {
                read_u32(data, pos)?
            } else {
                track.default_duration
            };
            pos += if flags & 8 != 0 { 4 } else { 0 } + if flags & 16 != 0 { 4 } else { 0 };
            let sample_flags = if flags & 32 != 0 {
                read_u32(data, pos)?
            } else {
                track.default_flags
            };
            let tfdt = find_child(data, traf.start, traf.end, BOX_TFDT)?;
            let tfdt_ver = *data.get(tfdt.start).ok_or("Invalid tfdt")?;
            let time = if tfdt_ver != 0 {
                read_u64(data, tfdt.start + 4)? as f64
            } else {
                read_u32(data, tfdt.start + 4)? as f64
            };

            let mut ticks = 0.0f64;
            let mut first: Option<u32> = None;
            let mut first_composition = 0.0f64;
            let mut end_presentation = 0.0f64;

            let mut child_at = traf.start;
            while let Some(run) = next_box(data, &mut child_at, traf.end)? {
                if run.kind != BOX_TRUN {
                    continue;
                }
                let options = read_u32(data, run.start)? & 0xffffff;
                let count = read_u32(data, run.start + 4)?;
                if count > 100_000 {
                    return Err("Invalid MP4 sample count");
                }
                let run_ver = *data.get(run.start).ok_or("Invalid trun")?;
                let mut p = run.start + 8 + if options & 1 != 0 { 4 } else { 0 };
                let first_flags = if options & 4 != 0 {
                    let v = read_u32(data, p)?;
                    p += 4;
                    Some(v)
                } else {
                    None
                };
                for _ in 0..count {
                    let sample_dur = if options & 0x100 != 0 {
                        read_u32(data, p)?
                    } else {
                        default_dur
                    };
                    p += if options & 0x100 != 0 { 4 } else { 0 } + if options & 0x200 != 0 { 4 } else { 0 };
                    let item_flags = if options & 0x400 != 0 {
                        let v = read_u32(data, p)?;
                        p += 4;
                        v
                    } else {
                        sample_flags
                    };
                    let mut composition = 0.0f64;
                    if options & 0x800 != 0 {
                        let raw = read_u32(data, p)?;
                        composition = if run_ver == 1 {
                            (raw as i32) as f64
                        } else {
                            raw as f64
                        };
                        p += 4;
                    }
                    if first.is_none() {
                        first = Some(first_flags.unwrap_or(item_flags));
                        first_composition = composition;
                    }
                    ticks += sample_dur as f64;
                    let pres = ticks + composition;
                    if pres > end_presentation {
                        end_presentation = pres;
                    }
                }
                if p > run.end {
                    return Err("Invalid MP4 sample table");
                }
            }
            let Some(first_val) = first else {
                continue;
            };
            self.pending_ends.push((id, time + end_presentation));
            if id == self.video_track {
                let scale = track.scale as f64;
                video = Some(Fragment {
                    start: self.box_start,
                    time: time / scale,
                    end_time: (time + ticks) / scale,
                    presentation: (time + first_composition) / scale,
                    end_presentation: (time + end_presentation) / scale,
                    sync: (first_val & 0x10000) == 0 && ((first_val >> 24) & 3) != 1,
                });
            }
        }
        Ok(video)
    }

    fn finish_box<F>(&mut self, on_fragment: &mut F) -> Result<(), &'static str>
    where
        F: FnMut(u64, f64, f64, Option<u64>),
    {
        if self.kind == BOX_MOOV {
            self.parse_initialization()?;
        } else if self.kind == BOX_MOOF {
            if self.init_bytes == 0 {
                self.init_bytes = self.box_start;
            }
            self.pending = self.parse_fragment()?;
        } else if self.kind == BOX_MDAT {
            for &(id, end) in &self.pending_ends {
                if let Some(track) = self.tracks.get_mut(&id) {
                    if end > track.end {
                        track.end = end;
                    }
                }
            }
            self.pending_ends.clear();
            let next = self.pending.take();
            if let Some(frag) = next {
                on_fragment(
                    self.init_bytes,
                    frag.presentation * 1000.0,
                    frag.end_presentation * 1000.0,
                    if frag.sync { Some(frag.start) } else { None },
                );
            }
            if self.collect_playlist && self.compatible == Some(true) {
                let min_gap = if self.min_segment_seconds > 1.0 {
                    self.min_segment_seconds - 0.25
                } else {
                    self.min_segment_seconds
                };
                if let Some(frag) = next {
                    let starts_segment = frag.sync
                        && match self.current {
                            None => true,
                            Some(cur) => frag.time - cur.time >= min_gap,
                        };
                    if starts_segment {
                        if let Some(cur) = self.current {
                            let duration = frag.time - cur.time;
                            let ceil = duration.ceil() as u64;
                            if ceil > self.target_duration {
                                self.target_duration = ceil;
                            }
                            self.segments.push(Segment {
                                start: cur.start,
                                end: frag.start,
                                duration,
                            });
                        }
                        self.current = Some(Fragment {
                            start: if self.current.is_some() {
                                frag.start
                            } else {
                                self.init_bytes
                            },
                            ..frag
                        });
                    }
                    if let Some(cur) = &mut self.current {
                        if frag.end_time > cur.end_time {
                            cur.end_time = frag.end_time;
                        }
                    }
                }
                if self.current.is_some() {
                    self.media_end = self.at;
                }
            }
        }
        self.capturing = false;
        self.payload.clear();
        Ok(())
    }

    /// Finalize each track in its own media timescale for archived fMP4 seekability.
    pub fn archive_header(&self) -> Option<ArchiveHeaderPatch> {
        let movie = self.movie.as_ref()?;
        if self.invalid {
            return None;
        }
        if self.tracks.get(&self.video_track).map_or(true, |t| t.end == 0.0) {
            return None;
        }
        let mut bytes = movie.data.clone();
        write_duration(&mut bytes, movie.duration, 0.0);
        let mut seconds = 0.0f64;
        for track in self.tracks.values() {
            write_duration(&mut bytes, track.track, 0.0);
            if track.end == 0.0 {
                continue;
            }
            write_duration(&mut bytes, track.media, track.end);
            let s = track.end / track.scale as f64;
            if s > seconds {
                seconds = s;
            }
        }
        if let Some(ext) = movie.extended {
            write_duration(&mut bytes, ext, (seconds * movie.scale as f64).round());
        }
        Some(ArchiveHeaderPatch {
            offset: movie.offset,
            bytes,
        })
    }

    pub fn playlist(&self, live: bool) -> Option<String> {
        if self.unsupported() || self.init_bytes == 0 {
            return None;
        }
        let last = self.current?;
        let window_size = if self.min_segment_seconds >= 5.0 { 5 } else { 8 };
        let sequence = if live {
            self.segments.len().saturating_sub(window_size)
        } else {
            0
        };
        let mut segments: Vec<Segment> = self.segments[sequence..].to_vec();
        if !live && self.media_end > last.start && last.end_time > last.time {
            segments.push(Segment {
                start: last.start,
                end: self.media_end,
                duration: last.end_time - last.time,
            });
        }
        if segments.is_empty() {
            return None;
        }
        let target = if live {
            self.target_duration
        } else {
            self.target_duration.max((last.end_time - last.time).ceil() as u64)
        };

        let mut out = String::with_capacity(160 + segments.len() * 64);
        use std::fmt::Write;
        let _ = writeln!(out, "#EXTM3U");
        let _ = writeln!(out, "#EXT-X-VERSION:7");
        let _ = writeln!(out, "#EXT-X-TARGETDURATION:{}", target);
        let _ = writeln!(out, "#EXT-X-MEDIA-SEQUENCE:{}", sequence);
        let _ = writeln!(
            out,
            "#EXT-X-MAP:URI=\"media.mp4\",BYTERANGE=\"{}@0\"",
            self.init_bytes
        );
        for seg in &segments {
            let _ = writeln!(out, "#EXTINF:{:.6},", seg.duration);
            let _ = writeln!(
                out,
                "#EXT-X-BYTERANGE:{}@{}",
                seg.end - seg.start,
                seg.start
            );
            let _ = writeln!(out, "media.mp4");
        }
        if !live {
            let _ = writeln!(out, "#EXT-X-ENDLIST");
        }
        Some(out)
    }
}
