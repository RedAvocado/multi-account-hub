use super::*;

// Byte-at-a-time model of the JavaScript observer for non-captured fields.
fn reference(bytes: &[u8], mut c: Cursor) -> Cursor {
    while c.offset < bytes.len() {
        let b = bytes[c.offset];
        c.offset += 1;
        if c.in_string {
            if c.escape {
                c.escape = false;
            } else if b == b'\\' {
                c.escape = true;
            } else if b == b'"' {
                c.in_string = false;
            }
        } else {
            match b {
                b'"' => c.in_string = true,
                b'[' | b'{' => c.depth += 1,
                b']' | b'}' => c.depth -= 1,
                _ => {}
            }
        }
        if c.depth == 1 && !c.in_string {
            break;
        }
    }
    c
}

#[test]
fn quote_positions_and_neighbors() {
    for size in 0..90 {
        for pos in 0..=size {
            let mut data = vec![b'#'; size]; // differs from a quote by one bit
            if pos < size {
                data[pos] = b'"';
            }
            assert_eq!(next_quote(&data), pos);
        }
    }
}

#[test]
fn arbitrary_binary_and_escape_parity() {
    let mut seed = 0xd7b4_104b_u32;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize
    };
    let mut buffer = [0_u8; 1024];
    for _ in 0..20000 {
        let n = 1 + next() % buffer.len();
        for byte in &mut buffer[..n] {
            *byte = match next() % 16 {
                0..=2 => b'\\',
                3..=4 => b'"',
                5 => b'[',
                6 => b'{',
                7 => b'}',
                8 => b']',
                _ => next() as u8,
            }
        }
        let depth = (1 + next() % 10) as u64;
        let in_string = depth == 1 || next() % 2 == 0;
        let state = Cursor {
            offset: next() % n,
            depth,
            in_string,
            escape: in_string && next() % 2 == 0,
        };
        assert_eq!(
            scan(&buffer[..n], state),
            Some(reference(&buffer[..n], state))
        );
    }
}

#[test]
fn backslash_runs_split_across_chunks() {
    for n in 0..=100 {
        let mut text = vec![b'\\'; n];
        text.extend_from_slice(br#""}"tail","model":"wanted"}"#);
        for split in 1..text.len() {
            let start = Cursor {
                offset: 0,
                depth: 1,
                in_string: true,
                escape: false,
            };
            let first = scan(&text[..split], start).unwrap();
            let result = if first.in_string {
                let mut c = scan(&text[split..], Cursor { offset: 0, ..first }).unwrap();
                c.offset += split;
                c
            } else {
                first
            };
            assert_eq!(result, reference(&text, start));
        }
    }
}

#[test]
fn bad_states_fail_closed() {
    let valid = Cursor {
        offset: 0,
        depth: 2,
        in_string: false,
        escape: false,
    };
    for c in [
        Cursor {
            offset: usize::MAX,
            ..valid
        },
        Cursor { depth: 0, ..valid },
        Cursor { depth: 1, ..valid },
        Cursor {
            depth: MAX_SAFE,
            ..valid
        },
        Cursor {
            depth: MAX_SAFE + 1,
            ..valid
        },
        Cursor {
            escape: true,
            ..valid
        },
    ] {
        assert_eq!(scan(b"[", c), None);
    }
}

#[test]
fn mask_roundtrip_all_phases_and_tails() {
    for n in 0..=257 {
        let input: Vec<u8> = (0..n).map(|n| (n * 113) as u8).collect();
        let key = [0x80u8, 1, 0xff, 7];
        for phase in 0..4 {
            let mut dest = vec![std::mem::MaybeUninit::new(0); n];
            assert!(decode(&input, &mut dest, u32::from_le_bytes(key), phase));
            for (i, b) in dest.into_iter().enumerate() {
                // SAFETY: every destination byte was initialized above.
                assert_eq!(
                    unsafe { b.assume_init() },
                    input[i] ^ key[(i + phase as usize) & 3]
                );
            }
        }
    }
}
