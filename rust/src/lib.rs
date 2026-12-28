//! Stateless metadata scanner. JavaScript exclusively owns all model, event,
//! and usage interpretation. Nothing from an input survives a native call.
#![deny(unsafe_op_in_unsafe_fn)]

mod client;
#[cfg(not(test))]
mod node;
mod ws;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Cursor {
    offset: usize,
    depth: u64,
    in_string: bool,
    escape: bool,
}

const MAX_SAFE: u64 = (1_u64 << 53) - 1;

// The low set byte in the zero-byte test always marks the first quote.
// Little-endian conversion makes the first input byte least significant.
#[inline]
fn next_quote(mut bytes: &[u8]) -> usize {
    const QUOTES: u64 = u64::from_ne_bytes([b'"'; 8]);
    const ONES: u64 = u64::from_ne_bytes([1; 8]);
    const HIGH: u64 = u64::from_ne_bytes([0x80; 8]);
    let n = bytes.len();
    while let Some((word, tail)) = bytes.split_first_chunk::<8>() {
        let x = u64::from_le_bytes(*word) ^ QUOTES;
        let hit = x.wrapping_sub(ONES) & !x & HIGH;
        if hit != 0 {
            return n - bytes.len() + (hit.trailing_zeros() as usize >> 3);
        }
        bytes = tail;
    }
    n - bytes.len() + bytes.iter().position(|&b| b == b'"').unwrap_or(bytes.len())
}

// Only a run of backslashes immediately before a quote or a chunk boundary
// can change scanner state. Other escapes do not need to be decoded.
#[inline]
fn odd_slashes(bytes: &[u8]) -> bool {
    bytes.iter().rev().take_while(|&&b| b == b'\\').count() & 1 == 1
}

fn scan(bytes: &[u8], mut c: Cursor) -> Option<Cursor> {
    if c.offset >= bytes.len()
        || c.depth == 0
        || c.depth > MAX_SAFE
        || (c.depth == 1 || c.escape) && !c.in_string
    {
        return None;
    }
    if c.escape {
        c.escape = false;
        c.offset += 1;
    }
    while c.offset < bytes.len() {
        if c.in_string {
            let remaining = &bytes[c.offset..];
            let len = next_quote(remaining);
            let escaped = odd_slashes(&remaining[..len]);
            c.offset += len;
            if len == remaining.len() {
                c.escape = escaped;
                break;
            }
            c.offset += 1;
            if !escaped {
                c.in_string = false;
                if c.depth == 1 {
                    break;
                }
            }
        } else {
            let byte = bytes[c.offset];
            c.offset += 1;
            match byte {
                b'"' => c.in_string = true,
                b'[' | b'{' => {
                    if c.depth == MAX_SAFE {
                        return None;
                    }
                    c.depth += 1;
                }
                b']' | b'}' => {
                    c.depth -= 1;
                    if c.depth == 1 {
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    Some(c)
}

// Keep the destination explicitly uninitialized until every byte is filled.
// The repeated mask allows LLVM to vectorize large frame slices.
fn decode(input: &[u8], output: &mut [std::mem::MaybeUninit<u8>], mask: u32, phase: u32) -> bool {
    if output.len() != input.len() || phase > 3 {
        return false;
    }
    let rotated = mask.rotate_right(phase * 8);
    let pair = (rotated as u64) * 0x0000_0001_0000_0001;
    let (words, tail) = input.as_chunks::<8>();
    let (dest, rest) = output.as_chunks_mut::<8>();
    for (&src, dst) in words.iter().zip(dest) {
        *dst = (u64::from_le_bytes(src) ^ pair)
            .to_le_bytes()
            .map(std::mem::MaybeUninit::new);
    }
    let key = rotated.to_le_bytes();
    for (i, (&src, dst)) in tail.iter().zip(rest).enumerate() {
        dst.write(src ^ key[i & 3]);
    }
    true
}

#[cfg(test)]
mod tests;
