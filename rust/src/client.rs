//! Stateless response.create observer. JavaScript owns frame boundaries,
//! model validation, routing and accounting. A miss retries the original bytes.
use super::{decode, scan, Cursor};

pub(crate) const MAX_WIRE: usize = 256 * 1024;
pub(crate) const MAX_DECODED: usize = MAX_WIRE * 2;
const PREFIX: usize = 512;
const MODEL: usize = 128;

extern "C" {
    fn hub_inflate(src: *mut u8, len: u32, dst: *mut u8, capacity: u32) -> u32;
}

pub(crate) enum Observation {
    Create(Request),
    Event { tag: usize, bytes: usize },
    Decoded(Vec<u8>),
    TooLarge,
}

pub(crate) struct Request {
    name: [u8; MODEL],
    len: usize,
    pub(crate) bytes: usize,
}

impl Request {
    pub(crate) fn model(&self) -> &[u8] {
        &self.name[..self.len]
    }
}

// Restrict native captures to literal ASCII. JS handles escaped names,
// ambiguous primitives, invalid model encodings and duplicate target keys.
fn literal(s: &[u8], limit: usize) -> Option<(&[u8], &[u8])> {
    let value = s.strip_prefix(b"\"")?;
    for (i, &c) in value.iter().take(limit + 1).enumerate() {
        match c {
            b'"' => return Some((&value[..i], &value[i + 1..])),
            b'\\' | 0..=31 | 127..=255 => return None,
            _ => {}
        }
    }
    None
}

fn space(mut s: &[u8]) -> &[u8] {
    while matches!(s.first(), Some(b' ' | b'\t' | b'\r' | b'\n')) {
        s = &s[1..];
    }
    s
}

pub(crate) fn skip_value(s: &[u8]) -> Option<&[u8]> {
    let string = match *s.first()? {
        b'"' => true,
        b'{' | b'[' => false,
        b't' => return s.strip_prefix(b"true"),
        b'f' => return s.strip_prefix(b"false"),
        b'n' => return s.strip_prefix(b"null"),
        b'-' | b'0'..=b'9' => {
            let end = s
                .iter()
                .take_while(|b| matches!(b, b'0'..=b'9' | b'-' | b'+' | b'.' | b'E' | b'e'))
                .count();
            return Some(&s[end..]);
        }
        _ => return None,
    };
    // Skip ignored values with the same escape and delimiter rules as the
    // original metadata observer, never searching nested content for fields.
    let c = scan(
        s,
        Cursor {
            offset: 1,
            depth: if string { 1 } else { 2 },
            in_string: string,
            escape: false,
        },
    )?;
    (c.depth == 1 && !c.in_string).then_some(&s[c.offset..])
}

fn fields(input: &[u8], bytes: usize) -> Option<Request> {
    let mut rest = space(input).strip_prefix(b"{")?;
    let (mut create, mut model) = (false, None);
    loop {
        let (key, tail) = literal(space(rest), 32)?;
        let value = space(space(tail).strip_prefix(b":")?);
        rest = space(match key {
            b"type" => {
                if create {
                    return None;
                }
                create = true;
                value.strip_prefix(b"\"response.create\"")?
            }
            b"model" => {
                if model.is_some() {
                    return None;
                }
                let (id, tail) = literal(value, MODEL)?;
                if id.is_empty() {
                    return None;
                }
                model = Some(id);
                tail
            }
            _ => skip_value(value)?,
        });
        if create {
            // A complete top-level object may omit the model on subsequent
            // turns. The existing JS callback then reuses the last model.
            if model.is_none() && rest.first() == Some(&b'}') {
                return Some(Request {
                    name: [0; MODEL],
                    len: 0,
                    bytes,
                });
            }
            if let Some(id) = model {
                if !matches!(rest.first(), Some(b'}' | b',')) {
                    return None;
                }
                let mut name = [0; MODEL];
                name[..id.len()].copy_from_slice(id);
                return Some(Request {
                    name,
                    len: id.len(),
                    bytes,
                });
            }
        }
        rest = rest.strip_prefix(b",")?;
    }
}

fn unmask(input: &[u8], mask: u32, extra: usize) -> Option<Vec<u8>> {
    let n = input.len();
    let mut v = Vec::new();
    v.try_reserve_exact(n.checked_add(extra)?).ok()?;
    if mask == 0 {
        v.extend_from_slice(input);
    } else {
        if !decode(input, &mut v.spare_capacity_mut()[..n], mask, 0) {
            return None;
        }
        // SAFETY: decode returns true only after writing every output byte.
        unsafe {
            v.set_len(n);
        }
    }
    Some(v)
}

// The input may already be unmasked (mask == 0). The output allocation is
// uninitialized, never retained, and only the actual decoded prefix is read.
// A length of MAX_DECODED + 1 means proven overflow. In that case this
// vector is a prefix only and must never be interpreted as a full message.
pub(crate) fn inflate(input: &[u8], mask: u32) -> Option<Vec<u8>> {
    if input.is_empty() || input.len() > MAX_WIRE {
        return None;
    }
    let mut src = unmask(input, mask, 4)?;
    src.extend_from_slice(&[0, 0, 255, 255]);
    let mut dst: Vec<u8> = Vec::new();
    // One extra byte distinguishes a valid output exactly at the cap.
    dst.try_reserve_exact(MAX_DECODED + 1).ok()?;
    // SAFETY: distinct allocations cover all advertised bounds. hub_inflate
    // returns the initialized output length, or zero for any rejected input.
    let n = unsafe {
        hub_inflate(
            src.as_mut_ptr(),
            src.len() as u32,
            dst.as_mut_ptr(),
            (MAX_DECODED + 1) as u32,
        )
    } as usize;
    if n == 0 || n > MAX_DECODED + 1 {
        return None;
    }
    // SAFETY: the adapter wrote n bytes, checked against the reserved space.
    unsafe {
        dst.set_len(n);
    }
    Some(dst)
}

pub(crate) fn inspect(input: &[u8], mask: u32, compressed: bool) -> Option<Observation> {
    if input.is_empty() || input.len() > MAX_WIRE {
        return None;
    }
    if compressed {
        let raw = inflate(input, mask)?;
        if raw.len() > MAX_DECODED {
            return Some(Observation::TooLarge);
        }
        // Escaped fields and other ambiguous metadata use
        // the original JS observer without decoding the message a second time.
        return Some(match fields(&raw, raw.len()) {
            Some(request) => Observation::Create(request),
            None => Observation::Decoded(raw),
        });
    }
    if mask == 0 {
        return fields(input, input.len()).map(Observation::Create);
    }
    // The usual uncompressed frame needs only its prefix, even for large
    // contexts. Allocate a full scratch buffer only if the model is late.
    let key = mask.to_le_bytes();
    let mut prefix = [0; PREFIX];
    let len = input.len().min(PREFIX);
    for i in 0..len {
        prefix[i] = input[i] ^ key[i & 3];
    }
    let early = fields(&prefix[..len], input.len());
    if early.is_some() || input.len() <= PREFIX {
        return early.map(Observation::Create);
    }
    fields(&unmask(input, mask, 0)?, input.len()).map(Observation::Create)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(input: &[u8], key: u32, compressed: bool) -> Request {
        match inspect(input, key, compressed) {
            Some(Observation::Create(result)) => result,
            Some(Observation::Event { .. }) => panic!("unexpected server event"),
            Some(Observation::Decoded(raw)) => panic!("metadata miss of {} bytes", raw.len()),
            _ => panic!("expected a matching request"),
        }
    }

    #[test]
    fn metadata_after_nested_content_and_prefix_boundary() {
        for pad in [0, 1, 462, 463, 464, 509, 510, 511, 512, 513, 65536] {
            let json = format!(
                r#"{{"type":"response.create","input":[{{"model":"other","x":"{}\"}}\\"}}],"model":"gpt-test"}}"#,
                " ".repeat(pad)
            );
            for mask in [0, 0xffff_ffff, 0x6543_2100u32] {
                let wire: Vec<_> = json
                    .bytes()
                    .enumerate()
                    .map(|(i, b)| b ^ mask.to_le_bytes()[i & 3])
                    .collect();
                let result = request(&wire, mask, false);
                assert_eq!(result.model(), b"gpt-test");
                assert_eq!(result.bytes, json.len());
            }
        }
    }

    #[test]
    fn independent_deflate_and_fallback() {
        let plain = br#"{"model":"abc","type":"response.create"}"#;
        let len = plain.len() as u16;
        let mut compressed = vec![0];
        compressed.extend_from_slice(&len.to_le_bytes());
        compressed.extend_from_slice(&(!len).to_le_bytes());
        compressed.extend_from_slice(plain);
        compressed.push(0);
        let result = request(&compressed, 0, true);
        assert_eq!(result.model(), b"abc");
        assert_eq!(result.bytes, plain.len());
        compressed[3] ^= 1;
        assert!(inspect(&compressed, 0, true).is_none());
        let omitted = br#"{"type":"response.create","input":{"model":"nested"}}"#;
        let inherited = request(omitted, 0, false);
        assert_eq!(inherited.model(), b"");
        assert_eq!(inherited.bytes, omitted.len());
        for invalid in [
            br#"{"model":"a","type":"response.failed"}"#.as_slice(),
            br#"{"type":"response.create","model":"\u0061"}"#,
            br#"{"model":"a","model":"b","type":"response.create"}"#,
            br#"{"model":false,"type":"response.create"}"#,
            br#"{"model":"a","type":"response.create""#,
        ] {
            assert!(inspect(invalid, 0, false).is_none());
        }
    }
}
