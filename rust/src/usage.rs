//! Extract only unambiguous Responses usage, while the decoded event is
//! still available. Unknown syntax uses the normal JSON.parse path in JS.
//! Accounting, attribution and the decision to count a turn stay in JS.

pub(crate) type Report = [u32; 4];
const MISSING: Report = [0; 4];
const FALLBACK: Report = [0, 0, 0, u32::MAX];
const LIMIT: u32 = 1_000_000_000;

pub(crate) fn read(bytes: &[u8], expected_type: &[u8]) -> Report {
    parse(bytes, expected_type).unwrap_or(FALLBACK)
}

fn parse(bytes: &[u8], expected_type: &[u8]) -> Option<Report> {
    let mut p = Json(bytes);
    let (mut matched, mut response, mut usage) = (false, false, None);
    p.object(|p, key| match key {
        b"type" if !matched => {
            matched = p.string()? == expected_type;
            matched.then_some(())
        }
        b"response" if !response => {
            response = true;
            if p.null() {
                return Some(());
            }
            p.object(|p, key| {
                if key != b"usage" {
                    return p.skip(0);
                }
                if usage.is_some() {
                    return None;
                }
                usage = Some(if p.null() { MISSING } else { counts(p)? });
                Some(())
            })
        }
        b"type" | b"response" => None,
        _ => p.skip(0),
    })?;
    (matched && p.0.is_empty()).then_some(usage.unwrap_or(MISSING))
}

fn counts(p: &mut Json<'_>) -> Option<Report> {
    let (mut input, mut output, mut total, mut details) = (None, None, None, None);
    p.object(|p, key| {
        let slot = match key {
            b"input_tokens" => &mut input,
            b"output_tokens" => &mut output,
            b"total_tokens" => &mut total,
            b"input_tokens_details" => {
                if details.is_some() {
                    return None;
                }
                let mut cached = None;
                if !p.null() {
                    p.object(|p, key| {
                        if key != b"cached_tokens" {
                            return p.skip(0);
                        }
                        if cached.is_some() {
                            return None;
                        }
                        cached = Some(p.count()?);
                        Some(())
                    })?;
                }
                details = Some(cached.unwrap_or(0));
                return Some(());
            }
            _ => return p.skip(0),
        };
        if slot.is_some() {
            return None;
        }
        *slot = Some(p.count()?);
        Some(())
    })?;
    // Chat-style prompt_tokens/completion_tokens and non-literal numbers
    // deliberately defer to the shared JavaScript normalizer.
    let (input, output, cached) = (input?, output?, details.unwrap_or(0));
    let sum = input + output; // Both operands are <= LIMIT.
    if sum == 0 || sum > LIMIT || cached > input || total.is_some_and(|n| n != sum) {
        return Some(MISSING);
    }
    Some([input, output, cached, sum])
}

// Unlike the permissive type observer, enforce JSON boundaries even in
// uninteresting fields. Never treat text inside a nested object as usage.
// Limit recursion, validate escapes and fall back for escapes in selected keys.
struct Json<'a>(&'a [u8]);

impl<'a> Json<'a> {
    fn ws(&mut self) {
        while matches!(self.0.first(), Some(b' ' | b'\r' | b'\n' | b'\t')) {
            self.0 = &self.0[1..];
        }
    }

    fn take(&mut self, c: u8) -> bool {
        if self.0.first() != Some(&c) {
            return false;
        }
        self.0 = &self.0[1..];
        true
    }

    fn null(&mut self) -> bool {
        if let Some(tail) = self.0.strip_prefix(b"null") {
            self.0 = tail;
            return true;
        }
        false
    }

    fn string(&mut self) -> Option<&'a [u8]> {
        self.take(b'"').then_some(())?;
        let s = self.0;
        let mut i = 0;
        while i < s.len() {
            match s[i] {
                b'"' => {
                    self.0 = &s[i + 1..];
                    return Some(&s[..i]);
                }
                0..=31 => return None,
                b'\\' => {
                    i += 1;
                    match s.get(i)? {
                        b'u' => {
                            if !s.get(i + 1..i + 5)?.iter().all(u8::is_ascii_hexdigit) {
                                return None;
                            }
                            i += 4;
                        }
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                        _ => return None,
                    }
                }
                _ => {}
            }
            i += 1;
        }
        None
    }

    fn object(&mut self, mut field: impl FnMut(&mut Self, &[u8]) -> Option<()>) -> Option<()> {
        self.ws();
        self.take(b'{').then_some(())?;
        self.ws();
        if !self.take(b'}') {
            loop {
                let key = self.string()?;
                if key.contains(&b'\\') {
                    return None;
                }
                self.ws();
                self.take(b':').then_some(())?;
                self.ws();
                field(self, key)?;
                self.ws();
                if self.take(b'}') {
                    break;
                }
                self.take(b',').then_some(())?;
                self.ws();
            }
        }
        self.ws();
        Some(())
    }

    fn count(&mut self) -> Option<u32> {
        if self.take(b'0') {
            return Some(0);
        }
        let mut n = 0u32;
        for _ in 0..10 {
            let Some(&d @ b'0'..=b'9') = self.0.first() else {
                break;
            };
            n = n.checked_mul(10)?.checked_add(u32::from(d - b'0'))?;
            self.0 = &self.0[1..];
        }
        (n > 0 && n <= LIMIT).then_some(n)
    }

    fn digits(&mut self) -> Option<()> {
        let n = self.0.iter().take_while(|b| b.is_ascii_digit()).count();
        self.0 = &self.0[n..];
        (n > 0).then_some(())
    }

    fn skip(&mut self, depth: u8) -> Option<()> {
        if depth > 48 {
            return None;
        }
        match *self.0.first()? {
            b'"' => {
                self.string()?;
            }
            b't' => self.0 = self.0.strip_prefix(b"true")?,
            b'f' => self.0 = self.0.strip_prefix(b"false")?,
            b'n' => self.null().then_some(())?,
            b'-' | b'0'..=b'9' => {
                self.take(b'-');
                if !self.take(b'0') {
                    self.digits()?;
                }
                if self.take(b'.') {
                    self.digits()?;
                }
                if self.take(b'e') || self.take(b'E') {
                    if !self.take(b'+') {
                        self.take(b'-');
                    }
                    self.digits()?;
                }
            }
            c @ (b'[' | b'{') => {
                let close = if c == b'[' { b']' } else { b'}' };
                self.0 = &self.0[1..];
                self.ws();
                if self.take(close) {
                    return Some(());
                }
                loop {
                    if c == b'{' {
                        self.string()?;
                        self.ws();
                        self.take(b':').then_some(())?;
                        self.ws();
                    }
                    self.skip(depth + 1)?;
                    self.ws();
                    if self.take(close) {
                        break;
                    }
                    self.take(b',').then_some(())?;
                    self.ws();
                }
            }
            _ => return None,
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const TYPE: &[u8] = b"response.done";

    #[test]
    fn only_uses_the_top_level_responses_report() {
        let body = br#" {
            "response": {
                "input_tokens": 99,
                "metadata": {"usage": {"input_tokens":12, "output_tokens":45}},
                "output": [true,null,false,-1.2e-9,{},[],{"a":"\"usage\":1\\\u2134"}],
                "usage": {
                    "input_tokens_details": {"cached_tokens":3},
                    "output_tokens_details": {"reasoning_tokens":7},
                    "output_tokens":10,"input_tokens":5,"total_tokens":15
                }
            },
            "type":"response.done",
            "usage": {"input_tokens":1, "output_tokens":2}
        } "#;
        assert_eq!(read(body, TYPE), [5, 10, 3, 15]);
        assert_eq!(read(body, b"response.incomplete"), FALLBACK);
        let background = br#"{"type":"response.done","response":{"other":{"usage":{"input_tokens":1,"output_tokens":2}}}}"#;
        assert_eq!(read(background, TYPE), MISSING);
        for cut in 0..body.len() - 1 {
            assert_eq!(read(&body[..cut], TYPE), FALLBACK);
        }
    }

    #[test]
    fn require_json_boundaries_and_unambiguous_integer_fields() {
        let report = |s: &str| {
            let body = format!(r#"{{"type":"response.done","response":{{"usage":{s}}}}}"#);
            read(body.as_bytes(), TYPE)
        };
        for s in [
            r#"{"input_tokens":1,"output_tokens":2,"input_tokens":3}"#,
            r#"{"input_tokens":1,"output_tokens":2,"input_tokens_details":{"cached_tokens":0,"cached_tokens":1}}"#,
            r#"{"input_tokens":1,"output_tokens":2,"output_t\u006fkens":4}"#,
            r#"{"input_tokens":1,"output_tokens":2,"other":"\u00G0"}"#,
            r#"{"input_tokens":1,"output_tokens":2,"other":[-01.0e6]}"#,
            r#"{"input_tokens":1,"output_tokens":2,"other":{]}"#,
            r#"{"input_tokens":1,"output_tokens":2,"other":[true,]}"#,
            r#"{"input_tokens":1,"output_tokens":2e0}"#,
            r#"{"input_tokens":18446744073709551616,"output_tokens":1}"#,
            r#"{"prompt_tokens":1,"completion_tokens":2}"#,
        ] {
            assert_eq!(report(s), FALLBACK);
        }
        let nested = format!(
            r#"{{"input_tokens":1,"output_tokens":2,"extra":{}{}}}"#,
            "[".repeat(10000),
            "]".repeat(10000)
        );
        assert_eq!(report(&nested), FALLBACK);
        for s in [
            "null",
            r#"{"input_tokens":1,"output_tokens":2,"total_tokens":4}"#,
            r#"{"input_tokens":0,"output_tokens":0}"#,
            r#"{"input_tokens":1,"output_tokens":2,"input_tokens_details":{"cached_tokens":2}}"#,
            r#"{"input_tokens":1000000000,"output_tokens":1}"#,
        ] {
            assert_eq!(report(s), MISSING);
        }
        assert_eq!(
            report(r#"{"input_tokens":0,"output_tokens":1000000000}"#),
            [0, LIMIT, 0, LIMIT]
        );
    }
}
