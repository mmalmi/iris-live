use serde::{Deserialize, Serialize};
use std::fmt;

pub const MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;

// Void (ID EC, 9 payload bytes) takes the same 11 bytes as a float64 Duration.
const DURATION_PLACEHOLDER: [u8; 11] = [0xec, 0x89, 0, 0, 0, 0, 0, 0, 0, 0, 0];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EbmlError {
    InvalidHeader,
    SizeExceedsSafeRange,
}

impl fmt::Display for EbmlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EbmlError::InvalidHeader => write!(f, "Invalid EBML header"),
            EbmlError::SizeExceedsSafeRange => write!(f, "EBML size exceeds supported range"),
        }
    }
}

impl std::error::Error for EbmlError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EbmlHeader {
    pub id: u32,
    pub size_offset: usize,
    pub payload: usize,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebmDurationSlot {
    pub offset: usize,
    pub timestamp_scale: u64,
    pub float_bytes: u8,
}

#[inline]
pub(crate) fn vint_length(first: u8, max: usize) -> Result<usize, EbmlError> {
    if first == 0 {
        return Err(EbmlError::InvalidHeader);
    }
    let len = first.leading_zeros() as usize + 1;
    if len <= max {
        Ok(len)
    } else {
        Err(EbmlError::InvalidHeader)
    }
}

/// Read an EBML element header without inspecting its payload.
/// An unknown size is represented by `None`.
#[inline]
pub fn read_ebml_header(data: &[u8], offset: usize) -> Result<Option<EbmlHeader>, EbmlError> {
    if offset >= data.len() {
        return Ok(None);
    }
    let id_bytes = vint_length(data[offset], 4)?;
    let size_offset = offset + id_bytes;
    if size_offset >= data.len() {
        return Ok(None);
    }
    let mut id = 0u32;
    for &b in &data[offset..size_offset] {
        id = (id << 8) | (b as u32);
    }

    let size_bytes = vint_length(data[size_offset], 8)?;
    let payload = size_offset + size_bytes;
    if payload > data.len() {
        return Ok(None);
    }
    let mask = ((1u16 << (8 - size_bytes)) - 1) as u8;
    let first_val = data[size_offset] & mask;
    let mut size = first_val as u64;
    let mut unknown = first_val == mask;
    for &b in &data[size_offset + 1..payload] {
        size = (size << 8) | (b as u64);
        unknown &= b == 0xff;
    }
    if !unknown && size > MAX_SAFE_INTEGER {
        return Err(EbmlError::SizeExceedsSafeRange);
    }
    Ok(Some(EbmlHeader {
        id,
        size_offset,
        payload,
        size: if unknown { None } else { Some(size) },
    }))
}

/// Reserve space in a live WebM before publishing any offsets.
/// Indexed or unfamiliar files retain their original bytes untouched.
pub fn reserve_webm_duration(bytes: &[u8]) -> (Vec<u8>, Option<WebmDurationSlot>) {
    match try_reserve_webm_duration(bytes) {
        Some(res) => res,
        None => (bytes.to_vec(), None),
    }
}

fn try_reserve_webm_duration(bytes: &[u8]) -> Option<(Vec<u8>, Option<WebmDurationSlot>)> {
    let header = read_ebml_header(bytes, 0).ok()??;
    if header.id != 0x1a45dfa3 {
        return None;
    }
    let header_size = usize::try_from(header.size?).ok()?;
    let segment_offset = header.payload.checked_add(header_size)?;
    let segment = read_ebml_header(bytes, segment_offset).ok()??;
    if segment.id != 0x18538067 || segment.size.is_some() {
        return None;
    }

    let mut info = read_ebml_header(bytes, segment.payload).ok()?;
    while let Some(cur) = info {
        if cur.id == 0xec {
            let sz = usize::try_from(cur.size?).ok()?;
            info = read_ebml_header(bytes, cur.payload.checked_add(sz)?).ok()?;
        } else {
            break;
        }
    }
    let info = info?;
    if info.id != 0x1549a966 {
        return None;
    }
    let info_size = usize::try_from(info.size?).ok()?;
    let end = info.payload.checked_add(info_size)?;
    if end > bytes.len() {
        return None;
    }

    let mut timestamp_scale: u64 = 1_000_000;
    let mut existing: Option<(usize, u8)> = None;
    let mut at = info.payload;
    while at < end {
        let field = read_ebml_header(bytes, at).ok()??;
        let fsize = usize::try_from(field.size?).ok()?;
        let fend = field.payload.checked_add(fsize)?;
        if fend > end {
            return None;
        }
        if field.id == 0xbf {
            return None; // CRC element requires rewriting the master element.
        }
        if field.id == 0x4489 {
            if fsize != 4 && fsize != 8 {
                return None;
            }
            let value = if fsize == 4 {
                f32::from_be_bytes(bytes[field.payload..fend].try_into().ok()?) as f64
            } else {
                f64::from_be_bytes(bytes[field.payload..fend].try_into().ok()?)
            };
            if value != 0.0 && value != 1.0 {
                return None;
            }
            if field.payload - at != 3 {
                return None;
            }
            existing = Some((at, fsize as u8));
        }
        if field.id == 0x2ad7b1 {
            let mut scale: u64 = 0;
            for &b in &bytes[field.payload..fend] {
                scale = scale.checked_mul(256)?.checked_add(b as u64)?;
            }
            if scale == 0 || scale > MAX_SAFE_INTEGER {
                return None;
            }
            timestamp_scale = scale;
        }
        at = fend;
    }

    if let Some((offset, float_bytes)) = existing {
        let mut result = bytes.to_vec();
        result[offset] = 0xec;
        result[offset + 1] = 0x80 | (float_bytes + 1);
        for b in &mut result[offset + 2..offset + 3 + float_bytes as usize] {
            *b = 0;
        }
        return Some((
            result,
            Some(WebmDurationSlot {
                offset,
                timestamp_scale,
                float_bytes,
            }),
        ));
    }

    let new_size = info_size as u64 + DURATION_PLACEHOLDER.len() as u64;
    let orig_width = info.payload - info.size_offset;
    let mut width = orig_width;
    while width < 8 && new_size >= (1u64 << (width * 7)) - 1 {
        width += 1;
    }
    let extra_width = width - orig_width;
    let mut result = Vec::with_capacity(bytes.len() + extra_width + DURATION_PLACEHOLDER.len());
    result.extend_from_slice(&bytes[..info.size_offset]);
    let mut size_buf = [0u8; 8];
    let mut val = new_size;
    for i in (0..width).rev() {
        size_buf[i] = (val & 0xff) as u8;
        val >>= 8;
    }
    size_buf[0] |= (0x100u16 >> width) as u8;
    result.extend_from_slice(&size_buf[..width]);
    result.extend_from_slice(&bytes[info.payload..end]);
    let offset = end + extra_width;
    result.extend_from_slice(&DURATION_PLACEHOLDER);
    result.extend_from_slice(&bytes[end..]);
    Some((
        result,
        Some(WebmDurationSlot {
            offset,
            timestamp_scale,
            float_bytes: 8,
        }),
    ))
}

/// Encode the archived EBML Duration element bytes to patch at `slot.offset`.
pub fn encode_webm_duration_patch(slot: &WebmDurationSlot, duration_ms: f64) -> Vec<u8> {
    let ticks = duration_ms.max(1.0) * 1_000_000.0 / (slot.timestamp_scale as f64);
    let mut field = Vec::with_capacity(3 + slot.float_bytes as usize);
    field.push(0x44);
    field.push(0x89);
    field.push(0x80 | slot.float_bytes);
    if slot.float_bytes == 4 {
        field.extend_from_slice(&(ticks as f32).to_be_bytes());
    } else {
        field.extend_from_slice(&ticks.to_be_bytes());
    }
    field
}
