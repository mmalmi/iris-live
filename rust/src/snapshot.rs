use crate::ebml::MAX_SAFE_INTEGER;
use crate::video_index::{LiveDvrIndex, LiveJoinPoint};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveVideoSnapshot {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    pub mime_type: String,
    pub live: bool,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub join: Option<LiveJoinPoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dvr: Option<LiveDvrIndex>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checkpoint_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bitrate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
}

pub fn indexed_mp4(snapshot: &LiveVideoSnapshot) -> bool {
    if snapshot.dvr.is_none() {
        return false;
    }
    let lower = snapshot.mime_type.to_ascii_lowercase();
    lower == "video/mp4" || lower.starts_with("video/mp4;")
}

fn as_safe_u64(v: &Value) -> Option<u64> {
    let n = v.as_u64()?;
    if n <= MAX_SAFE_INTEGER {
        Some(n)
    } else {
        None
    }
}

pub fn parse_dvr_index(value: &Value, size: u64) -> Option<LiveDvrIndex> {
    let obj = value.as_object()?;
    let init_bytes = as_safe_u64(obj.get("initBytes")?)?;
    let edge_ms = as_safe_u64(obj.get("edgeMs")?)?;
    let raw_points = obj.get("points")?.as_array()?;
    if init_bytes == 0 || init_bytes >= size || raw_points.is_empty() || raw_points.len() > 256 {
        return None;
    }
    let mut points = Vec::with_capacity(raw_points.len());
    let mut prev_time: Option<u64> = None;
    let mut prev_offset: u64 = init_bytes - 1;
    for item in raw_points {
        let pair = item.as_array()?;
        if pair.len() != 2 {
            return None;
        }
        let time = as_safe_u64(&pair[0])?;
        let offset = as_safe_u64(&pair[1])?;
        if let Some(pt) = prev_time {
            if time <= pt {
                return None;
            }
        }
        if time > edge_ms || offset <= prev_offset || offset >= size {
            return None;
        }
        prev_time = Some(time);
        prev_offset = offset;
        points.push([time, offset]);
    }
    Some(LiveDvrIndex {
        init_bytes,
        edge_ms,
        points,
    })
}

/// O(log N) binary search for the latest sync point at or before `seconds`.
pub fn join_at_time(dvr: &LiveDvrIndex, seconds: f64) -> LiveJoinPoint {
    let target_ms = seconds * 1000.0;
    let idx = dvr
        .points
        .partition_point(|&[time, _]| (time as f64) <= target_ms);
    let point = if idx == 0 {
        dvr.points[0]
    } else {
        dvr.points[idx - 1]
    };
    LiveJoinPoint {
        init_bytes: dvr.init_bytes,
        media_offset: point[1],
    }
}
