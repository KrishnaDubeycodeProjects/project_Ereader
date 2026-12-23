use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::text_similarity;

pub const IOS_MAX_CANVAS_PIXELS: f64 = 16_777_216.0;

/// Result of single-coordinate-system view scaling & tile-tier selection.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ViewScaleResult {
    pub scale: f64,
    pub sizer_w: u32,
    pub sizer_h: u32,
    pub effective_scale: f64,
    pub tile_tier: String,
    pub safe_for_canvas: bool,
}

/// Computes fit/zoom scale, exact integer sizer dimensions, effective DPR scale,
/// and the crispest PNG tile tier (`1x` | `2x` | `3x` | `4x`).
pub fn compute_view_scale(
    page_w: f64,
    page_h: f64,
    avail_w: f64,
    user_zoom: f64,
    dpr: f64,
) -> ViewScaleResult {
    let pw = if page_w.is_finite() && page_w > 0.0 { page_w } else { 520.0 };
    let ph = if page_h.is_finite() && page_h > 0.0 { page_h } else { 680.0 };
    let aw = if avail_w.is_finite() && avail_w > 0.0 { avail_w.max(180.0) } else { pw };
    let safe_dpr = if dpr.is_finite() && dpr > 0.0 { dpr.clamp(0.5, 6.0) } else { 1.0 };

    // user_zoom <= 0 means "fit to viewport width, capped at 1.0"
    let scale = if user_zoom.is_finite() && user_zoom > 0.0 {
        user_zoom.clamp(0.25, 6.0)
    } else {
        (aw / pw).min(1.0)
    };

    let effective_scale = scale * safe_dpr;
    let tile_tier = if effective_scale <= 1.02 {
        "1x"
    } else if effective_scale <= 2.02 {
        "2x"
    } else if effective_scale <= 3.02 {
        "3x"
    } else {
        "4x"
    }
    .to_string();

    let sizer_w = (pw * scale).round().max(1.0) as u32;
    let sizer_h = (ph * scale).round().max(1.0) as u32;
    let px_area = (sizer_w as f64 * safe_dpr) * (sizer_h as f64 * safe_dpr);

    ViewScaleResult {
        scale,
        sizer_w,
        sizer_h,
        effective_scale,
        tile_tier,
        safe_for_canvas: px_area <= IOS_MAX_CANVAS_PIXELS,
    }
}

/// Result of copy-quota validation & subtraction.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaDecision {
    pub valid: bool,
    pub allowed: bool,
    pub used: u64,
    pub limit: u64,
    pub remaining: u64,
    pub error: Option<String>,
}

/// Validates integer copy count strictly against overflow/NaN and checks quota.
pub fn validate_copy_quota(used: u64, limit: u64, req_chars: f64) -> QuotaDecision {
    let rem = limit.saturating_sub(used);
    if !req_chars.is_finite() || req_chars.fract() != 0.0 || req_chars <= 0.0 || req_chars > (u64::MAX as f64) {
        return QuotaDecision {
            valid: false,
            allowed: false,
            used,
            limit,
            remaining: rem,
            error: Some("bad_chars".to_string()),
        };
    }
    let req = req_chars as u64;
    if req == 0 || req > 9_007_199_254_740_991 {
        return QuotaDecision {
            valid: false,
            allowed: false,
            used,
            limit,
            remaining: rem,
            error: Some("bad_chars".to_string()),
        };
    }
    match used.checked_add(req) {
        Some(next) if next <= limit => QuotaDecision {
            valid: true,
            allowed: true,
            used: next,
            limit,
            remaining: limit - next,
            error: None,
        },
        _ => QuotaDecision {
            valid: true,
            allowed: false,
            used,
            limit,
            remaining: rem,
            error: Some("copy_quota_exceeded".to_string()),
        },
    }
}

/// Deterministic SM-2 spaced-repetition scheduler state.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sm2State {
    pub reps: u32,
    pub interval: u32,
    pub ease: f64,
}

/// Applies an SM-2 flashcard review (`again` | `hard` | `good` | `easy`).
pub fn apply_sm2_review(reps: u32, interval: u32, ease: f64, rating: &str) -> Result<Sm2State, String> {
    let q: f64 = match rating.trim().to_ascii_lowercase().as_str() {
        "again" => 1.0,
        "hard" => 3.0,
        "good" => 4.0,
        "easy" => 5.0,
        other => return Err(format!("bad_rating: {other}")),
    };
    let mut e = if ease.is_finite() { ease.clamp(1.3, 4.0) } else { 2.5 };
    let (next_reps, next_interval) = if q < 3.0 {
        (0, 1)
    } else {
        let nr = reps.saturating_add(1);
        let ni = if nr == 1 {
            1
        } else if nr == 2 {
            6
        } else {
            let base = interval.max(1) as f64;
            let mult = if q == 3.0 { 1.2 } else if q == 5.0 { e * 1.3 } else { e };
            (base * mult).round().clamp(1.0, 3650.0) as u32
        };
        (nr, ni)
    };
    let diff = 5.0 - q;
    e = (e + (0.1 - diff * (0.08 + diff * 0.02))).max(1.3);
    let rounded_ease = (e * 100.0).round() / 100.0;

    Ok(Sm2State {
        reps: next_reps,
        interval: next_interval,
        ease: rounded_ease,
    })
}

/// Euclidean distance from point `(px, py)` to segment `(x1, y1)-(x2, y2)`.
pub fn dist_point_to_seg(px: f64, py: f64, x1: f64, y1: f64, x2: f64, y2: f64) -> f64 {
    let dx = x2 - x1;
    let dy = y2 - y1;
    let len_sq = dx * dx + dy * dy;
    if len_sq == 0.0 {
        return (px - x1).hypot(py - y1);
    }
    let t = (((px - x1) * dx + (py - y1) * dy) / len_sq).clamp(0.0, 1.0);
    (px - (x1 + t * dx)).hypot(py - (y1 + t * dy))
}

/// Hit-tests a normalized `[u0, v0, u1, v1, ...]` ink stroke in page coordinates `(w, h)`.
pub fn hit_test_stroke_eraser(
    px: f64,
    py: f64,
    tol: f64,
    flat_uv: &[f64],
    page_w: f64,
    page_h: f64,
) -> bool {
    let pair_count = flat_uv.len() / 2;
    if pair_count == 0 {
        return false;
    }
    let safe_tol = if tol.is_finite() && tol > 0.0 { tol } else { 12.0 };
    for i in 0..pair_count {
        let x0 = flat_uv[i * 2] * page_w;
        let y0 = flat_uv[i * 2 + 1] * page_h;
        if (px - x0).hypot(py - y0) <= safe_tol {
            return true;
        }
        if i + 1 < pair_count {
            let x1 = flat_uv[(i + 1) * 2] * page_w;
            let y1 = flat_uv[(i + 1) * 2 + 1] * page_h;
            if dist_point_to_seg(px, py, x0, y0, x1, y1) <= safe_tol {
                return true;
            }
        }
    }
    false
}

/// Hit-tests a normalized SVG shape (`underline` | `rect` | `ellipse`) in page coordinates.
#[allow(clippy::too_many_arguments)]
pub fn hit_test_shape_eraser(
    px: f64,
    py: f64,
    tol: f64,
    kind: &str,
    u0: f64,
    v0: f64,
    u1: f64,
    v1: f64,
    page_w: f64,
    page_h: f64,
) -> bool {
    let x0 = u0 * page_w;
    let y0 = v0 * page_h;
    let x1 = u1 * page_w;
    let y1 = v1 * page_h;
    let safe_tol = if tol.is_finite() && tol > 0.0 { tol } else { 12.0 };

    if kind == "underline" || kind == "line" {
        return dist_point_to_seg(px, py, x0, y0, x1, y1) <= safe_tol;
    }
    let min_x = x0.min(x1);
    let max_x = x0.max(x1);
    let min_y = y0.min(y1);
    let max_y = y0.max(y1);
    if kind == "ellipse" {
        let rx = ((max_x - min_x) * 0.5).max(1.0);
        let ry = ((max_y - min_y) * 0.5).max(1.0);
        let cx = (min_x + max_x) * 0.5;
        let cy = (min_y + max_y) * 0.5;
        let nx = (px - cx) / rx;
        let ny = (py - cy) / ry;
        let d = (nx * nx + ny * ny).sqrt();
        let norm_tol = safe_tol / rx.min(ry);
        return (d - 1.0).abs() <= norm_tol;
    }
    // rect edge hit test
    px >= min_x - safe_tol
        && px <= max_x + safe_tol
        && py >= min_y - safe_tol
        && py <= max_y + safe_tol
        && ((px - min_x).abs() <= safe_tol
            || (px - max_x).abs() <= safe_tol
            || (py - min_y).abs() <= safe_tol
            || (py - max_y).abs() <= safe_tol)
}

/// Ramer-Douglas-Peucker polyline simplification over packed `[u, v, p, ...]` ink triples.
/// Keeps stroke pressure `p` attached to surviving control points.
pub fn simplify_stroke_rdp(flat_uvp: &[f64], epsilon: f64) -> Vec<f64> {
    let n = flat_uvp.len() / 3;
    if n <= 2 || !epsilon.is_finite() || epsilon <= 0.0 {
        return flat_uvp.to_vec();
    }
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;
    let mut stack = vec![(0usize, n - 1)];

    while let Some((start, end)) = stack.pop() {
        if end <= start + 1 {
            continue;
        }
        let x0 = flat_uvp[start * 3];
        let y0 = flat_uvp[start * 3 + 1];
        let x1 = flat_uvp[end * 3];
        let y1 = flat_uvp[end * 3 + 1];
        let mut max_dist = -1.0;
        let mut max_idx = start;

        for i in (start + 1)..end {
            let px = flat_uvp[i * 3];
            let py = flat_uvp[i * 3 + 1];
            let d = dist_point_to_seg(px, py, x0, y0, x1, y1);
            if d > max_dist {
                max_dist = d;
                max_idx = i;
            }
        }
        if max_dist > epsilon && max_idx != start {
            keep[max_idx] = true;
            stack.push((start, max_idx));
            stack.push((max_idx, end));
        }
    }

    let mut out = Vec::with_capacity(flat_uvp.len());
    for (i, &k) in keep.iter().enumerate() {
        if k {
            out.push(flat_uvp[i * 3]);
            out.push(flat_uvp[i * 3 + 1]);
            out.push(flat_uvp[i * 3 + 2]);
        }
    }
    out
}

/// Finds the best fuzzy match index in `candidates` for `target` (used for Mode 2 <-> Plan D anchor recovery).
/// Returns `-1` if no candidate meets `min_score` (default `0.45`).
pub fn find_best_anchor_index(target: &str, candidates: &[String], min_score: f64) -> i32 {
    let needle = target.trim().to_lowercase();
    if needle.is_empty() || candidates.is_empty() {
        return -1;
    }
    let threshold = if min_score.is_finite() { min_score.clamp(0.0, 1.0) } else { 0.45 };
    let mut best_idx: i32 = -1;
    let mut best_score = threshold;
    for (idx, c) in candidates.iter().enumerate() {
        let cand = c.trim().to_lowercase();
        if cand.is_empty() {
            continue;
        }
        let score = if cand.contains(&needle) || needle.contains(&cand) {
            1.0
        } else {
            text_similarity(&needle, &cand)
        };
        if score >= best_score {
            best_score = score;
            best_idx = idx as i32;
        }
    }
    best_idx
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldGradeResult {
    pub correct: bool,
    pub score: f64,
    pub max_score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GradeSummary {
    pub total_score: f64,
    pub max_score: f64,
    pub results: std::collections::BTreeMap<String, FieldGradeResult>,
}

fn value_to_bool(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => {
            let t = s.trim().to_ascii_lowercase();
            matches!(t.as_str(), "true" | "1" | "on" | "yes")
        }
        _ => false,
    }
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

/// Evaluates declarative answer-key JSON rules purely in Rust without ever leaking `expected`.
pub fn grade_responses_json(values_json: &str, answer_key_json: &str) -> Result<GradeSummary, String> {
    let vals: Value = serde_json::from_str(values_json).map_err(|e| format!("bad values json: {e}"))?;
    let key: Value = serde_json::from_str(answer_key_json).map_err(|e| format!("bad answer key json: {e}"))?;
    let val_map = vals.as_object();

    let mut rules: Vec<(String, &Value)> = Vec::new();
    for list_key in ["fields", "rules"] {
        if let Some(arr) = key.get(list_key).and_then(|v| v.as_array()) {
            for item in arr {
                let fid = item
                    .get("fieldId")
                    .or_else(|| item.get("id"))
                    .and_then(|v| v.as_str());
                if let Some(id) = fid {
                    rules.push((id.to_string(), item));
                }
            }
            break;
        }
    }
    if rules.is_empty() {
        for map_key in ["fields", "rules", "answers"] {
            if let Some(obj) = key.get(map_key).and_then(|v| v.as_object()) {
                for (id, rule) in obj {
                    if rule.is_object() {
                        rules.push((id.clone(), rule));
                    }
                }
                break;
            }
        }
    }

    let mut total_score = 0.0;
    let mut max_score_total = 0.0;
    let mut results = std::collections::BTreeMap::new();

    for (field_id, rule) in rules {
        let user_val = val_map
            .and_then(|m| m.get(&field_id))
            .unwrap_or(&Value::Null);
        let rtype = rule
            .get("type")
            .or_else(|| rule.get("op"))
            .and_then(|v| v.as_str())
            .unwrap_or("exact")
            .to_ascii_lowercase();
        let weight = rule
            .get("points")
            .or_else(|| rule.get("weight"))
            .and_then(|v| v.as_f64())
            .unwrap_or(1.0)
            .max(0.0);

        let correct = match rtype.as_str() {
            "exact" => {
                let exp = rule.get("expected").or_else(|| rule.get("value")).unwrap_or(&Value::Null);
                value_to_string(user_val) == value_to_string(exp)
            }
            "exact_ci" => {
                let exp = rule.get("expected").or_else(|| rule.get("value")).unwrap_or(&Value::Null);
                value_to_string(user_val).trim().to_lowercase()
                    == value_to_string(exp).trim().to_lowercase()
            }
            "non_empty" => {
                let min_len = rule.get("minLength").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as usize;
                value_to_string(user_val).trim().chars().count() >= min_len
            }
            "boolean" => {
                let exp = rule.get("expected").or_else(|| rule.get("value")).unwrap_or(&Value::Null);
                value_to_bool(user_val) == value_to_bool(exp)
            }
            "range" => {
                let num = match user_val {
                    Value::Number(n) => n.as_f64(),
                    Value::String(s) => s.trim().parse::<f64>().ok(),
                    _ => None,
                };
                if let Some(n) = num.filter(|x| x.is_finite()) {
                    if rule.get("min").is_some() || rule.get("max").is_some() {
                        let min_ok = rule.get("min").and_then(|v| v.as_f64()).map(|m| n >= m).unwrap_or(true);
                        let max_ok = rule.get("max").and_then(|v| v.as_f64()).map(|m| n <= m).unwrap_or(true);
                        min_ok && max_ok
                    } else if let Some(target) = rule.get("expected").or_else(|| rule.get("value")).and_then(|v| v.as_f64()) {
                        let tol = rule.get("tolerance").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        (n - target).abs() <= tol
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
            "includes_ci" => {
                let hay = value_to_string(user_val).to_lowercase();
                let exp = rule
                    .get("expected")
                    .or_else(|| rule.get("value"))
                    .or_else(|| rule.get("terms"))
                    .or_else(|| rule.get("substring"));
                match exp {
                    Some(Value::Array(arr)) => {
                        let terms: Vec<String> = arr
                            .iter()
                            .map(|v| value_to_string(v).to_lowercase())
                            .filter(|s| !s.is_empty())
                            .collect();
                        let any_mode = rule.get("any").and_then(|v| v.as_bool()).unwrap_or(false);
                        !terms.is_empty()
                            && if any_mode {
                                terms.iter().any(|t| hay.contains(t))
                            } else {
                                terms.iter().all(|t| hay.contains(t))
                            }
                    }
                    Some(v) => {
                        let needle = value_to_string(v).to_lowercase();
                        !needle.is_empty() && hay.contains(&needle)
                    }
                    None => false,
                }
            }
            _ => false,
        };

        let score = if correct { weight } else { 0.0 };
        total_score += score;
        max_score_total += weight;
        results.insert(
            field_id,
            FieldGradeResult {
                correct,
                score,
                max_score: weight,
                feedback: rule.get("feedback").and_then(|v| v.as_str()).map(|s| s.to_string()),
            },
        );
    }

    Ok(GradeSummary {
        total_score,
        max_score: max_score_total,
        results,
    })
}

#[derive(Debug, Clone, Deserialize)]
struct WordRectInput {
    #[serde(default)]
    l: Option<String>,
    r: [f64; 4],
}

fn round5(n: f64) -> f64 {
    (n * 100_000.0).round() / 100_000.0
}

/// Merges contiguous same-line normalized highlight rects `[x, y, w, h]`.
pub fn merge_contiguous_rects_json(rects_json: &str) -> Result<Vec<[f64; 4]>, String> {
    let inputs: Vec<WordRectInput> =
        serde_json::from_str(rects_json).map_err(|e| format!("bad rects json: {e}"))?;
    let mut merged: Vec<WordRectInput> = Vec::new();
    for cur in inputs {
        if let Some(prev) = merged.last_mut() {
            let same_line = prev.l.is_some() && prev.l == cur.l;
            let prev_cy = prev.r[1] + prev.r[3] * 0.5;
            let cur_cy = cur.r[1] + cur.r[3] * 0.5;
            let tol_y = prev.r[3].max(cur.r[3]).max(0.004) * 0.55;
            let close_y = (prev_cy - cur_cy).abs() <= tol_y;
            let gap_x = cur.r[0] - (prev.r[0] + prev.r[2]);
            let overlap_x = prev.r[0] - (cur.r[0] + cur.r[2]);
            let contiguous = (-0.01..=0.045).contains(&gap_x) || (-0.01..=0.045).contains(&overlap_x);
            if (same_line || close_y) && contiguous {
                let min_x = prev.r[0].min(cur.r[0]);
                let min_y = prev.r[1].min(cur.r[1]);
                let max_x = (prev.r[0] + prev.r[2]).max(cur.r[0] + cur.r[2]);
                let max_y = (prev.r[1] + prev.r[3]).max(cur.r[1] + cur.r[3]);
                prev.r = [round5(min_x), round5(min_y), round5(max_x - min_x), round5(max_y - min_y)];
                continue;
            }
        }
        merged.push(WordRectInput {
            l: cur.l,
            r: [round5(cur.r[0]), round5(cur.r[1]), round5(cur.r[2]), round5(cur.r[3])],
        });
    }
    Ok(merged.into_iter().map(|m| m.r).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scale_selects_crisp_tier_up_to_4x() {
        assert_eq!(compute_view_scale(520.0, 680.0, 1200.0, 1.0, 1.0).tile_tier, "1x");
        assert_eq!(compute_view_scale(520.0, 680.0, 1200.0, 2.0, 1.0).tile_tier, "2x");
        assert_eq!(compute_view_scale(520.0, 680.0, 1200.0, 2.0, 1.5).tile_tier, "3x");
        assert_eq!(compute_view_scale(520.0, 680.0, 1200.0, 2.0, 2.0).tile_tier, "4x");
        let fit = compute_view_scale(520.0, 680.0, 366.0, 0.0, 2.0);
        assert_eq!(fit.sizer_w, 366);
        assert!(fit.safe_for_canvas);
    }

    #[test]
    fn copy_quota_rejects_bad_and_overflow() {
        assert!(!validate_copy_quota(0, 100, f64::NAN).valid);
        assert!(!validate_copy_quota(0, 100, -5.0).valid);
        assert!(!validate_copy_quota(0, 100, 1.5).valid);
        assert!(validate_copy_quota(0, 100, 40.0).allowed);
        assert_eq!(validate_copy_quota(0, 100, 40.0).remaining, 60);
        assert!(!validate_copy_quota(90, 100, 20.0).allowed);
    }

    #[test]
    fn sm2_scheduler_progresses_and_resets() {
        let s1 = apply_sm2_review(0, 0, 2.5, "good").unwrap();
        assert_eq!((s1.reps, s1.interval), (1, 1));
        let s2 = apply_sm2_review(s1.reps, s1.interval, s1.ease, "good").unwrap();
        assert_eq!((s2.reps, s2.interval), (2, 6));
        let s_again = apply_sm2_review(s2.reps, s2.interval, s2.ease, "again").unwrap();
        assert_eq!((s_again.reps, s_again.interval), (0, 1));
    }

    #[test]
    fn eraser_and_rdp_simplify_work() {
        assert!(hit_test_stroke_eraser(50.0, 50.0, 10.0, &[0.0, 0.1, 0.2, 0.1], 500.0, 500.0));
        assert!(!hit_test_stroke_eraser(50.0, 200.0, 10.0, &[0.0, 0.1, 0.2, 0.1], 500.0, 500.0));
        assert!(hit_test_shape_eraser(100.0, 100.0, 8.0, "underline", 0.0, 0.2, 0.5, 0.2, 500.0, 500.0));
        let line = [0.0, 0.0, 0.5, 0.1, 0.0001, 0.5, 0.2, 0.0, 0.5, 0.3, 0.0001, 0.5, 0.4, 0.0, 0.5];
        let simp = simplify_stroke_rdp(&line, 0.002);
        assert_eq!(simp.len(), 6);
    }

    #[test]
    fn declarative_grading_never_leaks_expected() {
        let vals = r#"{"name":"Asha","choice":"b","chk":true,"rng":65,"essay":"Great layout engine"}"#;
        let key = r#"{"rules":[
            {"fieldId":"name","type":"non_empty","points":1},
            {"fieldId":"choice","type":"exact","expected":"b","points":1},
            {"fieldId":"chk","type":"boolean","expected":true,"points":1},
            {"fieldId":"rng","type":"range","min":60,"max":70,"points":1},
            {"fieldId":"essay","type":"includes_ci","expected":"layout","points":2}
        ]}"#;
        let summary = grade_responses_json(vals, key).unwrap();
        assert_eq!(summary.total_score, 6.0);
        assert_eq!(summary.max_score, 6.0);
        let json = serde_json::to_string(&summary).unwrap();
        assert!(!json.contains("expected"));
    }

    #[test]
    fn fuzzy_anchor_recovers_match() {
        let cands = vec!["Introduction".into(), "Deterministic Typography".into(), "Appendix".into()];
        assert_eq!(find_best_anchor_index("Determinstic Typogaphy", &cands, 0.6), 1);
    }
}
