//! Recognize server messages and group consecutive small deltas only.
//! All other frames are handled by the unchanged streaming observer.

use super::usage::{self, Report};

const FRAME: usize = 4096;
pub(crate) const MAX_RUN: usize = 255;
extern "C" {
    fn hub_inflate(src: *mut u8, len: u32, dst: *mut u8, capacity: u32) -> u32;
}

fn skip_ws(b: &[u8]) -> &[u8] {
    let mut rest = b;
    while matches!(rest.first(), Some(b' ' | b'\r' | b'\n' | b'\t')) {
        rest = &rest[1..];
    }
    rest
}

fn string(b: &[u8], escaped: bool) -> Option<(&[u8], &[u8])> {
    let s = b.strip_prefix(b"\"")?;
    let mut i = 0;
    while i < s.len() {
        match s[i] {
            b'"' => return Some((&s[..i], &s[i + 1..])),
            b'\\' if escaped => i += 2,
            b'\\' | 0..=31 => return None,
            _ => i += 1,
        }
    }
    None
}

// Require a literal top-level key. Never search for event names in content.
// Escaped keys go back to the regular parser. The extended mode skips nested values.
// Tags 1..255 count deltas. Other tags identify a single specific event.
// Only JS decides how these events affect the current turn.
const CREATED: usize = 256;
const IN_PROGRESS: usize = 257;
const COMPLETED: usize = 258;
const DONE: usize = 259;
const INCOMPLETE: usize = 260;
fn classify<const EXTENDED: bool>(b: &[u8]) -> Option<usize> {
    // The entire literal first key and value (including the closing quote)
    // establish the same first match as the normal top-level field observer.
    if EXTENDED && b.starts_with(br#"{"type":"response.output_text.delta""#) {
        return Some(1);
    }
    let mut rest = skip_ws(b).strip_prefix(b"{")?;
    for _ in 0..16 {
        let (key, tail) = string(skip_ws(rest), false)?;
        let value = skip_ws(skip_ws(tail).strip_prefix(b":")?);
        if key == b"type" {
            let (ty, _) = string(value, false)?;
            return match ty {
                b"response.created" => Some(CREATED),
                b"response.in_progress" => Some(IN_PROGRESS),
                b"response.completed" => Some(COMPLETED),
                b"response.done" => Some(DONE),
                b"response.incomplete" => Some(INCOMPLETE),
                _ if ty.len() <= 128
                    && ty.starts_with(b"response.")
                    && ty.ends_with(b".delta")
                    && ty
                        .iter()
                        .all(|c| matches!(c, b'a'..=b'z' | b'_' | b'.' | b'0'..=b'9')) =>
                {
                    Some(1)
                }
                b"response.output_item.added" if EXTENDED => Some(261),
                b"response.output_item.done" if EXTENDED => Some(262),
                b"response.content_part.added" if EXTENDED => Some(263),
                b"response.content_part.done" if EXTENDED => Some(264),
                b"response.output_text.done" if EXTENDED => Some(265),
                b"response.function_call_arguments.done" if EXTENDED => Some(266),
                b"response.reasoning_summary_part.added" if EXTENDED => Some(267),
                b"response.reasoning_summary_part.done" if EXTENDED => Some(268),
                b"response.reasoning_summary_text.done" if EXTENDED => Some(269),
                _ => None,
            };
        }
        let after = if EXTENDED {
            super::client::skip_value(value)?
        } else if value.first() == Some(&b'"') {
            string(value, true)?.1
        } else if let Some(tail) = value.strip_prefix(b"[]") {
            tail
        } else {
            let n = value
                .iter()
                .take_while(|x| matches!(x, b'0'..=b'9' | b'-'))
                .count();
            if n == 0 {
                return None;
            }
            &value[n..]
        };
        rest = skip_ws(after).strip_prefix(b",")?;
    }
    None
}

fn observe<const EXTENDED: bool>(
    body: &[u8],
    usage: Option<&mut Report>,
) -> Option<(usize, usize)> {
    let tag = classify::<EXTENDED>(body)?;
    if let Some(out) = usage {
        let name: &[u8] = match tag {
            COMPLETED => b"response.completed",
            DONE => b"response.done",
            INCOMPLETE => b"response.incomplete",
            _ => return Some((tag, body.len())),
        };
        *out = usage::read(body, name);
    }
    Some((tag, body.len()))
}

pub(crate) fn plain(body: &[u8], usage: &mut Report) -> Option<super::client::Observation> {
    let (tag, bytes) = observe::<true>(body, Some(usage))?;
    Some(super::client::Observation::Event { tag, bytes })
}

// After frame reassembly, inspect one compressed message up to the same
// limits as Node. Unknown events and errors keep their original JS preview.
pub(crate) fn message(
    body: &[u8],
    usage: Option<&mut Report>,
) -> Option<super::client::Observation> {
    use super::client::{inflate, Observation, MAX_DECODED};
    let raw = inflate(body, 0)?;
    if raw.len() > MAX_DECODED {
        return Some(Observation::TooLarge);
    }
    Some(match observe::<true>(&raw, usage) {
        Some((tag, bytes)) => Observation::Event { tag, bytes },
        None => Observation::Decoded(raw),
    })
}

fn inspect<const EXTENDED: bool>(
    body: &[u8],
    compressed: bool,
    usage: Option<&mut Report>,
) -> Option<(usize, usize)> {
    if !compressed {
        return observe::<EXTENDED>(body, usage);
    }
    // A single stored block followed by the start of an empty sync block.
    if body.first() == Some(&0) && body.len() >= 6 && body.last() == Some(&0) {
        let length = u16::from_le_bytes([body[1], body[2]]);
        let check = u16::from_le_bytes([body[3], body[4]]);
        if length == !check && length as usize + 6 == body.len() {
            return observe::<EXTENDED>(&body[5..body.len() - 1], usage);
        }
    }
    if body.len() > FRAME {
        return None;
    }
    let mut src = [0u8; FRAME + 4];
    let mut dst = [0u8; FRAME + 1];
    let size = body.len();
    src[..size].copy_from_slice(body);
    src[size..size + 4].copy_from_slice(&[0, 0, 255, 255]);
    // SAFETY: both arrays are live, disjoint, and cover the advertised bounds.
    // The adapter owns the z_stream only for the duration of this call.
    let n = unsafe {
        hub_inflate(
            src.as_mut_ptr(),
            (size + 4) as u32,
            dst.as_mut_ptr(),
            dst.len() as u32,
        )
    } as usize;
    if n == 0 || n > FRAME {
        return None;
    }
    observe::<EXTENDED>(&dst[..n], usage)
}

// Return wire bytes, decoded bytes, and a tag in one exactly representable
// integer (16, 20, 9 bits). Never consume the first unrecognized frame.
pub(crate) fn run<const EXTENDED: bool>(
    b: &[u8],
    limit: usize,
    mut usage: Option<&mut Report>,
) -> u64 {
    let Some(&first) = b.first() else { return 0 };
    if !matches!(first, 0x81 | 0xc1) {
        return 0;
    }
    let (mut wire, mut bytes, mut count) = (0, 0, 0);
    while count < limit.min(MAX_RUN) {
        let data = &b[wire..];
        if data.len() < 2 || data[0] != first || data[1] >= 127 {
            break;
        }
        let (h, n) = if data[1] == 126 {
            if data.len() < 4 {
                break;
            }
            (4, u16::from_be_bytes([data[2], data[3]]) as usize)
        } else {
            (2, data[1] as usize)
        };
        if n == 0 || n > FRAME || n + h > data.len() || wire + h + n > 65535 {
            break;
        }
        // A terminal event after a run of deltas is only a lookahead.
        // Only the first frame can return a single-event tag and report.
        let Some((tag, decoded)) =
            inspect::<EXTENDED>(&data[h..h + n], first == 0xc1, usage.take())
        else {
            break;
        };
        if tag != 1 {
            if count == 0 {
                return (h + n) as u64 | ((decoded as u64) << 16) | ((tag as u64) << 36);
            }
            break;
        }
        bytes += decoded;
        wire += h + n;
        count += 1;
    }
    wire as u64 | ((bytes as u64) << 16) | ((count as u64) << 36)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn assembled_event() {
        let input = br#"{"response":{"type":"error"},"type":"response.completed"}"#;
        let n = input.len() as u16;
        let mut encoded = vec![0];
        encoded.extend(n.to_le_bytes());
        encoded.extend((!n).to_le_bytes());
        encoded.extend(input);
        encoded.push(0);
        match message(&encoded, None) {
            Some(super::super::client::Observation::Event { tag, bytes }) => {
                assert_eq!((tag, bytes), (COMPLETED, input.len()));
            }
            _ => panic!("missing completion"),
        }
        assert_eq!(classify::<true>(br#"{"type":"response.failed"}"#), None);
        assert_eq!(classify::<true>(br#"{"type":"error"}"#), None);
    }
    #[test]
    fn usage_follows_only_the_returned_terminal() {
        let terminal = br#"{"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":3}}}"#;
        let delta = br#"{"type":"response.output_text.delta"}"#;
        let mut wire = vec![129, delta.len() as u8];
        wire.extend_from_slice(delta);
        wire.extend_from_slice(&[129, terminal.len() as u8]);
        wire.extend_from_slice(terminal);
        let mut out = [42; 4];
        let count = run::<true>(&wire, 255, Some(&mut out));
        assert_eq!(count >> 36, 1);
        assert_eq!(out, [42; 4]);
        let packed = run::<true>(&wire[delta.len() + 2..], 255, Some(&mut out));
        assert_eq!(packed >> 36, COMPLETED as u64);
        assert_eq!(out, [2, 3, 0, 5]);
        plain(br#"{"type":"response.done"}"#, &mut out).unwrap();
        assert_eq!(out, [0; 4]);
    }

    #[test]
    fn restricted_delta_types() {
        assert_eq!(
            classify::<false>(br#"{"type":"response.output_text.delta","delta":"empty"}"#),
            Some(1)
        );
        assert_eq!(classify::<false>(br#" {"delta":"quoted \"type\"","output_index":3, "type": "response.function_call_arguments.delta"}"#),Some(1));
        for b in [
            br#"{"type":"error","type":"response.a.delta"}"#.as_slice(),
            br#"{"extra":{"type":"response.a.delta"},"type":"response.failed"}"#,
            br#"{"type":"response.completed"}"#,
            br#"{"type":"response.a.delTa"}"#,
        ] {
            assert_ne!(classify::<false>(b), Some(1));
        }
    }
    #[test]
    fn stop_at_unsupported_and_partial() {
        let body = br#"{"type":"response.a.delta"}"#;
        let mut msg = vec![129, body.len() as u8];
        msg.extend_from_slice(body);
        for i in 0..msg.len() {
            let b = [msg.as_slice(), &msg[..i]].concat();
            assert_eq!(
                run::<false>(&b, 255, None),
                msg.len() as u64 | ((body.len() as u64) << 16) | 1 << 36
            );
        }
        let many = msg.repeat(300);
        assert_eq!(run::<false>(&many, 900, None) >> 36, 255);
        assert_eq!(run::<false>(&many, 1, None) >> 36, 1);
        assert_eq!(run::<false>(&many, 0, None), 0);
    }
}
