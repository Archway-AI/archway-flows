use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
};

use serde_json::{Value, json};

use super::FormatError;
use super::inflate::zlib_inflate_charged;

const MAX_NESTING: usize = 32;
const MAX_CONTENT_REFS: usize = 4096;
const MAX_INFLATED_BYTES: usize = 64 * 1024 * 1024;
const TJ_SPACE_THRESHOLD: f64 = -200.0;

#[derive(Debug, Clone, Copy)]
pub(crate) struct PdfLimits {
    pub(crate) max_objects: usize,
    pub(crate) max_stream_decoded_bytes: usize,
    pub(crate) max_total_decoded_bytes: usize,
    pub(crate) max_ratio: usize,
    pub(crate) max_text_bytes: usize,
}

fn is_ws(b: u8) -> bool {
    matches!(b, 0 | 9 | 10 | 12 | 13 | 32)
}

fn is_delim(b: u8) -> bool {
    matches!(
        b,
        b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
    )
}

fn is_regular(b: u8) -> bool {
    !is_ws(b) && !is_delim(b)
}

const MIN_SCAN_BUDGET: usize = 65_536;
const SCAN_BUDGET_FACTOR: usize = 4;

struct Budget {
    remaining: Cell<usize>,
    exceeded: Cell<bool>,
}

impl Budget {
    fn for_len(len: usize) -> Self {
        Self {
            remaining: Cell::new(len.saturating_mul(SCAN_BUDGET_FACTOR).max(MIN_SCAN_BUDGET)),
            exceeded: Cell::new(false),
        }
    }

    fn charge(&self, bytes: usize) -> Result<(), FormatError> {
        if self.exceeded.get() {
            return Err(FormatError::BudgetExceeded);
        }
        match self.remaining.get().checked_sub(bytes) {
            Some(left) => {
                self.remaining.set(left);
                Ok(())
            }
            None => {
                self.remaining.set(0);
                self.exceeded.set(true);
                Err(FormatError::BudgetExceeded)
            }
        }
    }
}

fn lenient<T>(result: Result<Option<T>, FormatError>) -> Result<Option<T>, FormatError> {
    match result {
        Err(FormatError::BudgetExceeded) => Err(FormatError::BudgetExceeded),
        Err(_) => Ok(None),
        ok => ok,
    }
}

fn find(
    data: &[u8],
    from: usize,
    needle: &[u8],
    budget: &Budget,
) -> Result<Option<usize>, FormatError> {
    let Some(tail) = data.get(from..) else {
        return Ok(None);
    };
    let found = tail.windows(needle.len()).position(|w| w == needle);
    let scanned = found.map_or(tail.len(), |p| p + needle.len());
    budget.charge(scanned)?;
    Ok(found.map(|p| p + from))
}

fn hex_nibble(b: u8) -> Option<u8> {
    char::from(b)
        .to_digit(16)
        .and_then(|d| u8::try_from(d).ok())
}

enum Tok<'a> {
    Name(&'a [u8]),
    Num(&'a [u8]),
    Str(Vec<u8>),
    DictOpen,
    DictClose,
    ArrOpen,
    ArrClose,
    Kw(&'a [u8]),
}

#[derive(Clone, Copy)]
struct Lexer<'a> {
    data: &'a [u8],
    pos: usize,
    budget: &'a Budget,
}

impl<'a> Lexer<'a> {
    fn peek_byte(&self) -> Option<u8> {
        self.data.get(self.pos).copied()
    }

    fn bump(&mut self) -> Result<u8, FormatError> {
        let b = self.peek_byte().ok_or(FormatError::Malformed)?;
        self.budget.charge(1)?;
        self.pos += 1;
        Ok(b)
    }

    fn skip_ws(&mut self) -> Result<(), FormatError> {
        let start = self.pos;
        while let Some(b) = self.peek_byte() {
            if is_ws(b) {
                self.pos += 1;
            } else if b == b'%' {
                while self.peek_byte().is_some_and(|c| c != b'\n' && c != b'\r') {
                    self.pos += 1;
                }
            } else {
                break;
            }
        }
        self.budget.charge(self.pos - start)
    }

    fn run(&mut self) -> Result<&'a [u8], FormatError> {
        let start = self.pos;
        while self.peek_byte().is_some_and(is_regular) {
            self.pos += 1;
        }
        self.budget.charge(self.pos - start)?;
        Ok(self.data.get(start..self.pos).unwrap_or_default())
    }

    fn literal(&mut self) -> Result<Vec<u8>, FormatError> {
        let mut out = Vec::new();
        let mut depth = 1usize;
        loop {
            match self.bump()? {
                b'\\' => match self.bump()? {
                    b'n' => out.push(b'\n'),
                    b'r' => out.push(b'\r'),
                    b't' => out.push(b'\t'),
                    b'b' => out.push(8),
                    b'f' => out.push(12),
                    b'\r' => {
                        if self.peek_byte() == Some(b'\n') {
                            self.pos += 1;
                        }
                    }
                    b'\n' => {}
                    d @ b'0'..=b'7' => {
                        let mut value = u32::from(d - b'0');
                        for _ in 0..2 {
                            match self.peek_byte() {
                                Some(n @ b'0'..=b'7') => {
                                    value = value * 8 + u32::from(n - b'0');
                                    self.pos += 1;
                                }
                                _ => break,
                            }
                        }
                        out.push((value & 0xFF) as u8);
                    }
                    other => out.push(other),
                },
                b'(' => {
                    depth += 1;
                    out.push(b'(');
                }
                b')' => {
                    depth -= 1;
                    if depth == 0 {
                        return Ok(out);
                    }
                    out.push(b')');
                }
                b'\r' => {
                    if self.peek_byte() == Some(b'\n') {
                        self.pos += 1;
                    }
                    out.push(b'\n');
                }
                other => out.push(other),
            }
        }
    }

    fn hex(&mut self) -> Result<Vec<u8>, FormatError> {
        let mut out = Vec::new();
        let mut high: Option<u8> = None;
        loop {
            let b = self.bump()?;
            if b == b'>' {
                if let Some(h) = high {
                    out.push(h << 4);
                }
                return Ok(out);
            }
            if is_ws(b) {
                continue;
            }
            let nibble = hex_nibble(b).ok_or(FormatError::Malformed)?;
            match high.take() {
                Some(h) => out.push((h << 4) | nibble),
                None => high = Some(nibble),
            }
        }
    }

    fn next(&mut self) -> Result<Option<Tok<'a>>, FormatError> {
        self.skip_ws()?;
        let Some(b) = self.peek_byte() else {
            return Ok(None);
        };
        self.budget.charge(1)?;
        self.pos += 1;
        Ok(Some(match b {
            b'(' => Tok::Str(self.literal()?),
            b'<' if self.peek_byte() == Some(b'<') => {
                self.pos += 1;
                Tok::DictOpen
            }
            b'<' => Tok::Str(self.hex()?),
            b'>' if self.peek_byte() == Some(b'>') => {
                self.pos += 1;
                Tok::DictClose
            }
            b'[' => Tok::ArrOpen,
            b']' => Tok::ArrClose,
            b'{' | b'}' => Tok::Kw(self.data.get(self.pos - 1..self.pos).unwrap_or_default()),
            b'/' => Tok::Name(self.run()?),
            b')' | b'>' => return Err(FormatError::Malformed),
            _ => {
                self.pos -= 1;
                let run = self.run()?;
                if b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.') {
                    Tok::Num(run)
                } else {
                    Tok::Kw(run)
                }
            }
        }))
    }
}

enum Obj<'a> {
    Name(&'a [u8]),
    Int(i64),
    Ref(u64),
    Array(Vec<Obj<'a>>),
    Dict(Vec<(&'a [u8], Obj<'a>)>),
    Other,
}

fn parse_int(raw: &[u8]) -> Option<i64> {
    std::str::from_utf8(raw).ok()?.parse().ok()
}

fn parse_obj<'a>(lx: &mut Lexer<'a>, depth: usize) -> Result<Obj<'a>, FormatError> {
    if depth > MAX_NESTING {
        return Err(FormatError::Malformed);
    }
    Ok(match lx.next()?.ok_or(FormatError::Malformed)? {
        Tok::Num(raw) => match parse_int(raw) {
            Some(value) => {
                let save = *lx;
                let is_ref = matches!(lx.next(), Ok(Some(Tok::Num(g))) if parse_int(g).is_some())
                    && matches!(lx.next(), Ok(Some(Tok::Kw(b"R"))));
                match (is_ref, u64::try_from(value)) {
                    (true, Ok(num)) => Obj::Ref(num),
                    _ => {
                        *lx = save;
                        Obj::Int(value)
                    }
                }
            }
            None => Obj::Other,
        },
        Tok::Name(name) => Obj::Name(name),
        Tok::Str(_) | Tok::Kw(_) => Obj::Other,
        Tok::ArrOpen => {
            let mut items = Vec::new();
            loop {
                let save = *lx;
                if matches!(lx.next()?, Some(Tok::ArrClose)) {
                    break Obj::Array(items);
                }
                *lx = save;
                items.push(parse_obj(lx, depth + 1)?);
            }
        }
        Tok::DictOpen => {
            let mut entries = Vec::new();
            loop {
                match lx.next()?.ok_or(FormatError::Malformed)? {
                    Tok::DictClose => break Obj::Dict(entries),
                    Tok::Name(key) => entries.push((key, parse_obj(lx, depth + 1)?)),
                    _ => return Err(FormatError::Malformed),
                }
            }
        }
        Tok::DictClose | Tok::ArrClose => return Err(FormatError::Malformed),
    })
}

type Dict<'a> = Vec<(&'a [u8], Obj<'a>)>;

fn get<'o, 'a>(dict: &'o Dict<'a>, key: &[u8]) -> Option<&'o Obj<'a>> {
    dict.iter().find(|(k, _)| *k == key).map(|(_, v)| v)
}

fn name_is(dict: &Dict<'_>, key: &[u8], expected: &[u8]) -> bool {
    matches!(get(dict, key), Some(Obj::Name(n)) if *n == expected)
}

struct PdfObject<'a> {
    num: u64,
    dict: Dict<'a>,
    stream: Option<&'a [u8]>,
}

fn byte_before(data: &[u8], i: usize) -> Option<u8> {
    i.checked_sub(1).and_then(|j| data.get(j)).copied()
}

fn object_number(data: &[u8], at: usize, budget: &Budget) -> Result<Option<u64>, FormatError> {
    let mut i = at;
    let walk = |pred: fn(u8) -> bool, i: &mut usize| {
        let start = *i;
        while byte_before(data, *i).is_some_and(pred) {
            *i -= 1;
        }
        *i < start
    };
    let shape = walk(is_ws, &mut i) && walk(|b| b.is_ascii_digit(), &mut i) && walk(is_ws, &mut i);
    let num_end = i;
    let shape = shape && walk(|b| b.is_ascii_digit(), &mut i);
    budget.charge(at - i)?;
    if !shape || byte_before(data, i).is_some_and(is_regular) {
        return Ok(None);
    }
    Ok(data
        .get(i..num_end)
        .and_then(|digits| std::str::from_utf8(digits).ok())
        .and_then(|text| text.parse().ok()))
}

fn stream_body<'a>(
    data: &'a [u8],
    after_keyword: usize,
    dict: &Dict<'_>,
    budget: &'a Budget,
) -> Result<(&'a [u8], usize), FormatError> {
    let mut start = after_keyword;
    if data.get(start) == Some(&b'\r') {
        start += 1;
    }
    if data.get(start) == Some(&b'\n') {
        start += 1;
    }
    if let Some(Obj::Int(len)) = get(dict, b"Length")
        && let Ok(len) = usize::try_from(*len)
        && let Some(end) = start.checked_add(len).filter(|&e| e <= data.len())
    {
        let mut probe = Lexer {
            data,
            pos: end,
            budget,
        };
        probe.skip_ws()?;
        if data
            .get(probe.pos..)
            .is_some_and(|rest| rest.starts_with(b"endstream"))
        {
            let body = data.get(start..end).ok_or(FormatError::Malformed)?;
            return Ok((body, probe.pos + 9));
        }
    }
    let at = find(data, start, b"endstream", budget)?.ok_or(FormatError::Malformed)?;
    let mut body = data.get(start..at).ok_or(FormatError::Malformed)?;
    body = body
        .strip_suffix(b"\r\n")
        .or_else(|| body.strip_suffix(b"\n"))
        .or_else(|| body.strip_suffix(b"\r"))
        .unwrap_or(body);
    Ok((body, at + 9))
}

fn scan_objects<'a>(
    data: &'a [u8],
    limits: &PdfLimits,
    budget: &'a Budget,
) -> Result<Vec<PdfObject<'a>>, FormatError> {
    let mut objects = Vec::new();
    let mut detected = 0usize;
    let mut pos = 0;
    while let Some(at) = find(data, pos, b"obj", budget)? {
        pos = at + 3;
        if data.get(pos).is_some_and(|&b| is_regular(b)) {
            continue;
        }
        let Some(num) = object_number(data, at, budget)? else {
            continue;
        };
        detected += 1;
        if detected > limits.max_objects {
            return Err(FormatError::LimitExceeded);
        }
        let mut lx = Lexer { data, pos, budget };
        let obj = match parse_obj(&mut lx, 0) {
            Ok(obj) => obj,
            Err(FormatError::BudgetExceeded) => return Err(FormatError::BudgetExceeded),
            Err(_) => continue,
        };
        pos = lx.pos;
        let Obj::Dict(dict) = obj else {
            continue;
        };
        let mut probe = lx;
        probe.skip_ws()?;
        let stream = if data
            .get(probe.pos..)
            .is_some_and(|rest| rest.starts_with(b"stream"))
        {
            let (body, end) = stream_body(data, probe.pos + 6, &dict, budget)?;
            pos = end;
            Some(body)
        } else {
            None
        };
        objects.push(PdfObject { num, dict, stream });
    }
    Ok(objects)
}

fn reject_encryption(
    data: &[u8],
    objects: &[PdfObject<'_>],
    limits: &PdfLimits,
    budget: &Budget,
) -> Result<(), FormatError> {
    let mut pos = 0;
    let mut trailers = 0usize;
    while let Some(at) = find(data, pos, b"trailer", budget)? {
        pos = at + 7;
        trailers += 1;
        if trailers > limits.max_objects {
            return Err(FormatError::LimitExceeded);
        }
        let mut lx = Lexer { data, pos, budget };
        match parse_obj(&mut lx, 0) {
            Ok(Obj::Dict(dict)) if get(&dict, b"Encrypt").is_some() => {
                return Err(FormatError::Forbidden);
            }
            Err(FormatError::BudgetExceeded) => return Err(FormatError::BudgetExceeded),
            _ => {}
        }
    }
    let encrypted_xref = objects
        .iter()
        .any(|o| name_is(&o.dict, b"Type", b"XRef") && get(&o.dict, b"Encrypt").is_some());
    if encrypted_xref {
        return Err(FormatError::Forbidden);
    }
    Ok(())
}

fn flate_passes(dict: &Dict<'_>) -> Option<usize> {
    let is_flate = |obj: &Obj<'_>| matches!(obj, Obj::Name(b"FlateDecode" | b"Fl"));
    match get(dict, b"Filter") {
        None => Some(0),
        Some(obj) if is_flate(obj) => Some(1),
        Some(Obj::Array(items)) if items.iter().all(is_flate) => Some(items.len()),
        Some(_) => None,
    }
}

fn decode_stream(
    object: &PdfObject<'_>,
    limits: &PdfLimits,
    total: &mut usize,
    inflated_budget: &mut usize,
) -> Result<Option<Vec<u8>>, FormatError> {
    let (Some(raw), Some(passes)) = (object.stream, flate_passes(&object.dict)) else {
        return Ok(None);
    };
    let mut data = raw.to_vec();
    for _ in 0..passes {
        let cap = limits
            .max_stream_decoded_bytes
            .min(data.len().saturating_mul(limits.max_ratio))
            .min(limits.max_total_decoded_bytes.saturating_sub(*total));
        data = match zlib_inflate_charged(&data, cap, inflated_budget) {
            Ok(decoded) => decoded,
            Err(FormatError::Malformed) => return Ok(None),
            Err(other) => return Err(other),
        };
    }
    if data.len() > limits.max_stream_decoded_bytes {
        return Err(FormatError::LimitExceeded);
    }
    *total = total.saturating_add(data.len());
    if *total > limits.max_total_decoded_bytes {
        return Err(FormatError::LimitExceeded);
    }
    Ok(Some(data))
}

struct TextSink {
    text: String,
    max_bytes: usize,
}

impl TextSink {
    fn push(&mut self, c: char) -> Result<(), FormatError> {
        if self.text.len() + c.len_utf8() > self.max_bytes {
            return Err(FormatError::LimitExceeded);
        }
        self.text.push(c);
        Ok(())
    }

    fn newline(&mut self) -> Result<(), FormatError> {
        if self.text.is_empty() || self.text.ends_with('\n') {
            return Ok(());
        }
        self.push('\n')
    }

    fn bytes(&mut self, bytes: &[u8]) -> Result<(), FormatError> {
        let keep = |c: &char| !c.is_control() || *c == '\n';
        if let Some(utf16) = bytes.strip_prefix(&[0xFE, 0xFF]) {
            let units = utf16.chunks(2).map(|pair| {
                u16::from_be_bytes([
                    pair.first().copied().unwrap_or(0),
                    pair.get(1).copied().unwrap_or(0),
                ])
            });
            for c in char::decode_utf16(units).map(|r| r.unwrap_or(char::REPLACEMENT_CHARACTER)) {
                if keep(&c) {
                    self.push(c)?;
                }
            }
        } else {
            for c in bytes.iter().map(|&b| char::from(b)) {
                if keep(&c) {
                    self.push(c)?;
                }
            }
        }
        Ok(())
    }
}

enum Operand {
    Num(f64),
    Str(Vec<u8>),
    Arr(Vec<Operand>),
    Other,
}

fn num(raw: &[u8]) -> f64 {
    std::str::from_utf8(raw)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.0)
}

fn read_text_array(lx: &mut Lexer<'_>) -> Result<Vec<Operand>, FormatError> {
    let mut items = Vec::new();
    let mut depth = 0usize;
    while let Some(tok) = lenient(lx.next())? {
        match tok {
            Tok::ArrClose if depth == 0 => break,
            Tok::ArrClose => depth -= 1,
            Tok::ArrOpen => depth += 1,
            Tok::Str(s) if depth == 0 => items.push(Operand::Str(s)),
            Tok::Num(n) if depth == 0 => items.push(Operand::Num(num(n))),
            _ => {}
        }
    }
    Ok(items)
}

fn skip_dict(lx: &mut Lexer<'_>) -> Result<(), FormatError> {
    let mut depth = 1usize;
    while let Some(tok) = lenient(lx.next())? {
        match tok {
            Tok::DictOpen => depth += 1,
            Tok::DictClose => {
                depth -= 1;
                if depth == 0 {
                    return Ok(());
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn skip_inline_image(lx: &mut Lexer<'_>) -> Result<(), FormatError> {
    let data = lx.data;
    let mut from = lx.pos;
    while let Some(at) = find(data, from, b"EI", lx.budget)? {
        let before_ok = byte_before(data, at).is_some_and(is_ws);
        let after_ok = data.get(at + 2).is_none_or(|&b| !is_regular(b));
        if before_ok && after_ok {
            lx.pos = at + 2;
            return Ok(());
        }
        from = at + 2;
    }
    lx.pos = data.len();
    Ok(())
}

fn extract_content(content: &[u8], sink: &mut TextSink) -> Result<(), FormatError> {
    let budget = Budget::for_len(content.len());
    let mut lx = Lexer {
        data: content,
        pos: 0,
        budget: &budget,
    };
    let mut operands: Vec<Operand> = Vec::new();
    let mut last_tm_y: Option<f64> = None;
    while let Some(tok) = lenient(lx.next())? {
        let op = match tok {
            Tok::Num(raw) => {
                operands.push(Operand::Num(num(raw)));
                continue;
            }
            Tok::Str(s) => {
                operands.push(Operand::Str(s));
                continue;
            }
            Tok::ArrOpen => {
                operands.push(Operand::Arr(read_text_array(&mut lx)?));
                continue;
            }
            Tok::DictOpen => {
                skip_dict(&mut lx)?;
                operands.push(Operand::Other);
                continue;
            }
            Tok::Name(_) | Tok::ArrClose | Tok::DictClose => {
                operands.push(Operand::Other);
                continue;
            }
            Tok::Kw(op) => op,
        };
        let last_str = match operands.last() {
            Some(Operand::Str(s)) => Some(s.as_slice()),
            _ => None,
        };
        let number = |i: usize| match operands.get(i) {
            Some(Operand::Num(n)) => Some(*n),
            _ => None,
        };
        match op {
            b"Tj" => {
                if let Some(s) = last_str {
                    sink.bytes(s)?;
                }
            }
            b"'" | b"\"" => {
                sink.newline()?;
                if let Some(s) = last_str {
                    sink.bytes(s)?;
                }
            }
            b"TJ" => {
                if let Some(Operand::Arr(items)) = operands.last() {
                    for item in items {
                        match item {
                            Operand::Str(s) => sink.bytes(s)?,
                            Operand::Num(n) if *n < TJ_SPACE_THRESHOLD => sink.push(' ')?,
                            _ => {}
                        }
                    }
                }
            }
            b"ET" | b"T*" => sink.newline()?,
            b"Td" | b"TD" => {
                if number(1).is_some_and(|y| y != 0.0) {
                    sink.newline()?;
                }
            }
            b"Tm" => {
                let y = number(5);
                if last_tm_y.is_some() && y != last_tm_y {
                    sink.newline()?;
                }
                last_tm_y = y;
            }
            b"ID" => skip_inline_image(&mut lx)?,
            _ => {}
        }
        operands.clear();
    }
    Ok(())
}

fn is_plain_stream(object: &PdfObject<'_>) -> bool {
    [
        b"Type".as_slice(),
        b"Subtype",
        b"Length1",
        b"Length2",
        b"Length3",
    ]
    .iter()
    .all(|key| get(&object.dict, key).is_none())
}

fn page_count(objects: &[PdfObject<'_>]) -> usize {
    let pages = objects
        .iter()
        .filter(|o| name_is(&o.dict, b"Type", b"Page"))
        .count();
    if pages > 0 {
        return pages;
    }
    objects
        .iter()
        .find(|o| name_is(&o.dict, b"Type", b"Pages") && get(&o.dict, b"Parent").is_none())
        .and_then(|o| match get(&o.dict, b"Count") {
            Some(Obj::Int(n)) => usize::try_from(*n).ok(),
            _ => None,
        })
        .unwrap_or(0)
}

pub(crate) fn pdf_extract_text(input: &[u8], limits: &PdfLimits) -> Result<Value, FormatError> {
    if !input.starts_with(b"%PDF-") {
        return Err(FormatError::Malformed);
    }
    let budget = Budget::for_len(input.len());
    let objects = scan_objects(input, limits, &budget)?;
    if objects.is_empty() {
        return Err(FormatError::Malformed);
    }
    reject_encryption(input, &objects, limits, &budget)?;
    let by_num: HashMap<u64, &PdfObject<'_>> = objects.iter().map(|o| (o.num, o)).collect();
    let mut content_nums: Vec<u64> = Vec::new();
    let mut seen_contents: HashSet<u64> = HashSet::new();
    let mut content_refs = 0usize;
    for page in objects
        .iter()
        .filter(|o| name_is(&o.dict, b"Type", b"Page"))
    {
        let refs: Vec<u64> = match get(&page.dict, b"Contents") {
            Some(Obj::Ref(n)) => vec![*n],
            Some(Obj::Array(items)) => items
                .iter()
                .filter_map(|i| match i {
                    Obj::Ref(n) => Some(*n),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        content_refs = content_refs.saturating_add(refs.len());
        if content_refs > MAX_CONTENT_REFS {
            return Err(FormatError::LimitExceeded);
        }
        for n in refs {
            if seen_contents.insert(n) {
                content_nums.push(n);
            }
        }
    }
    let streams: Vec<&PdfObject<'_>> = if content_nums.is_empty() {
        objects
            .iter()
            .filter(|o| o.stream.is_some() && is_plain_stream(o))
            .collect()
    } else {
        content_nums
            .iter()
            .filter_map(|n| by_num.get(n).copied())
            .collect()
    };
    let mut sink = TextSink {
        text: String::new(),
        max_bytes: limits.max_text_bytes,
    };
    let mut total = 0usize;
    let mut inflated_budget = limits
        .max_text_bytes
        .saturating_mul(4)
        .min(MAX_INFLATED_BYTES);
    for object in streams {
        if let Some(content) = decode_stream(object, limits, &mut total, &mut inflated_budget)? {
            extract_content(&content, &mut sink)?;
            sink.newline()?;
        }
    }
    let text = sink.text.trim_end_matches('\n');
    Ok(json!({"text": text, "pageCount": page_count(&objects)}))
}

#[cfg(test)]
mod tests {
    use super::super::inflate::test_support::{hex, stored_zlib, zlib_zero_bomb};
    use super::*;

    const LIMITS: PdfLimits = PdfLimits {
        max_objects: 50,
        max_stream_decoded_bytes: 100_000,
        max_total_decoded_bytes: 150_000,
        max_ratio: 100,
        max_text_bytes: 100_000,
    };

    const PAGE_ONE_ZLIB: &str = "789c730a51d07733543034520849533037523007b15214343c527372f27514025cdc341542b2140c14740d4d4012d11ae1f9459a0abaa6060a1a3929408689019095989e9899a719ab10e2a5e01a020037341435";

    fn build_pdf(objects: &[(u32, &str, Option<Vec<u8>>)], trailer: &str) -> Vec<u8> {
        let mut out = b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n".to_vec();
        for (num, dict, stream) in objects {
            out.extend_from_slice(format!("{num} 0 obj\n").as_bytes());
            match stream {
                Some(body) => {
                    out.extend_from_slice(
                        format!(
                            "{} /Length {} >>\nstream\r\n",
                            dict.trim_end_matches(">>"),
                            body.len()
                        )
                        .as_bytes(),
                    );
                    out.extend_from_slice(body);
                    out.extend_from_slice(b"\nendstream\n");
                }
                None => {
                    out.extend_from_slice(dict.as_bytes());
                    out.push(b'\n');
                }
            }
            out.extend_from_slice(b"endobj\n");
        }
        out.extend_from_slice(format!("trailer\n{trailer}\nstartxref\n0\n%%EOF\n").as_bytes());
        out
    }

    fn two_page_pdf() -> Vec<u8> {
        let page_two = stored_zlib(b"BT (Page \\(two\\)) Tj T* <FEFF00480069> Tj (Caf\\351) ' ET");
        build_pdf(
            &[
                (1, "<< /Type /Catalog /Pages 2 0 R >>", None),
                (2, "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>", None),
                (
                    3,
                    "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
                    None,
                ),
                (4, "<< /Filter /FlateDecode >>", Some(hex(PAGE_ONE_ZLIB))),
                (5, "<< /Type /Page /Parent 2 0 R /Contents [6 0 R] >>", None),
                (6, "<< /Filter [/FlateDecode] >>", Some(page_two)),
                (
                    8,
                    "<< /Type /ObjStm /N 1 /First 4 >>",
                    Some(b"(SECRET) Tj".to_vec()),
                ),
            ],
            "<< /Root 1 0 R /Size 9 >>",
        )
    }

    #[test]
    fn extracts_text_from_flate_content_streams_across_pages() {
        let out = pdf_extract_text(&two_page_pdf(), &LIMITS).unwrap();
        assert_eq!(
            out,
            json!({"text": "Hello, PDF\nWorld again\nPage (two)\nHi\nCaf\u{e9}", "pageCount": 2})
        );
    }

    #[test]
    fn falls_back_to_plain_streams_and_pages_count() {
        let pdf = build_pdf(
            &[
                (1, "<< /Type /Pages /Count 3 /Kids [] >>", None),
                (
                    2,
                    "<< >>",
                    Some(b"BT 1 0 0 1 10 700 Tm (top) Tj 1 0 0 1 10 680 Tm (next) Tj ET".to_vec()),
                ),
                (
                    3,
                    "<< /Filter /DCTDecode >>",
                    Some(b"\xFF\xD8(jpeg) Tj".to_vec()),
                ),
                (4, "<< /Length1 10 >>", Some(b"(font) Tj".to_vec())),
            ],
            "<< /Size 5 >>",
        );
        let out = pdf_extract_text(&pdf, &LIMITS).unwrap();
        assert_eq!(out, json!({"text": "top\nnext", "pageCount": 3}));
    }

    #[test]
    fn indirect_length_falls_back_to_endstream_search() {
        let mut pdf =
            b"%PDF-1.4\n1 0 obj << /Length 9 0 R >>\nstream\n(a\\\nb\\101) Tj\nendstream\nendobj\n"
                .to_vec();
        pdf.extend_from_slice(b"2 0 obj << /Length 999999 >>\nstream\n(c) Tj\nendstream\nendobj\n");
        let out = pdf_extract_text(&pdf, &LIMITS).unwrap();
        assert_eq!(out["text"], json!("abA\nc"));
    }

    #[test]
    fn refuses_encrypted_documents() {
        let pdf = build_pdf(
            &[(1, "<< /Type /Catalog >>", None)],
            "<< /Root 1 0 R /Encrypt 9 0 R /ID [<AB> <CD>] >>",
        );
        assert_eq!(pdf_extract_text(&pdf, &LIMITS), Err(FormatError::Forbidden));
        let xref = build_pdf(
            &[(1, "<< /Type /XRef /Encrypt 3 0 R >>", Some(Vec::new()))],
            "<< >>",
        );
        assert_eq!(
            pdf_extract_text(&xref, &LIMITS),
            Err(FormatError::Forbidden)
        );
    }

    #[test]
    fn refuses_decompression_bombs() {
        let pdf = build_pdf(
            &[(1, "<< /Filter /FlateDecode >>", Some(zlib_zero_bomb()))],
            "<< >>",
        );
        assert_eq!(
            pdf_extract_text(&pdf, &LIMITS),
            Err(FormatError::LimitExceeded)
        );
        let roomy = PdfLimits {
            max_ratio: 10_000,
            max_stream_decoded_bytes: 1_000_000,
            max_total_decoded_bytes: 1_000_000,
            ..LIMITS
        };
        assert!(pdf_extract_text(&pdf, &roomy).is_ok());
        let tight_total = PdfLimits {
            max_total_decoded_bytes: 100_000,
            ..roomy
        };
        assert_eq!(
            pdf_extract_text(&pdf, &tight_total),
            Err(FormatError::LimitExceeded)
        );
    }

    #[test]
    fn enforces_text_and_object_caps() {
        let tight = PdfLimits {
            max_text_bytes: 5,
            ..LIMITS
        };
        assert_eq!(
            pdf_extract_text(&two_page_pdf(), &tight),
            Err(FormatError::BudgetExceeded)
        );
        let few = PdfLimits {
            max_objects: 3,
            ..LIMITS
        };
        assert_eq!(
            pdf_extract_text(&two_page_pdf(), &few),
            Err(FormatError::LimitExceeded)
        );
    }

    #[test]
    fn repeated_unterminated_literals_fail_in_linear_time() {
        let roomy = PdfLimits {
            max_objects: 10_000_000,
            ..LIMITS
        };
        let mut pdf = b"%PDF-1.4\n".to_vec();
        pdf.extend_from_slice(&b"1 0 obj(".repeat(50_000));
        let started = std::time::Instant::now();
        assert_eq!(
            pdf_extract_text(&pdf, &roomy),
            Err(FormatError::BudgetExceeded)
        );
        assert!(started.elapsed() < std::time::Duration::from_millis(100));
    }

    #[test]
    fn rejects_garbage() {
        assert_eq!(
            pdf_extract_text(b"hello world", &LIMITS),
            Err(FormatError::Malformed)
        );
        assert_eq!(pdf_extract_text(b"", &LIMITS), Err(FormatError::Malformed));
        assert_eq!(
            pdf_extract_text(b"%PDF-1.7\n\x00\x01 garbage obj endobj", &LIMITS),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            pdf_extract_text(b"%PDF-1.7\n1 0 obj << >>\nstream\nnever ends", &LIMITS),
            Err(FormatError::Malformed)
        );
        let nested = format!("%PDF-1.7\n1 0 obj {} endobj", "[".repeat(10_000));
        assert_eq!(
            pdf_extract_text(nested.as_bytes(), &LIMITS),
            Err(FormatError::Malformed)
        );
    }

    fn corrupt_after_output(bytes: usize) -> Vec<u8> {
        let mut stream = vec![0x78, 0x01, 0x00];
        stream.extend_from_slice(&(bytes as u16).to_le_bytes());
        stream.extend_from_slice(&(!(bytes as u16)).to_le_bytes());
        stream.extend(std::iter::repeat_n(b'A', bytes));
        stream.push(0b0000_0111);
        stream
    }

    #[test]
    fn repeated_contents_references_fail_fast() {
        let refs = "4 0 R ".repeat(10_000);
        let page = format!("<< /Type /Page /Contents [{refs}] >>");
        let pdf = build_pdf(
            &[
                (3, page.as_str(), None),
                (
                    4,
                    "<< /Filter /FlateDecode >>",
                    Some(corrupt_after_output(4_000)),
                ),
            ],
            "<< >>",
        );
        let started = std::time::Instant::now();
        assert_eq!(
            pdf_extract_text(&pdf, &LIMITS),
            Err(FormatError::LimitExceeded)
        );
        assert!(started.elapsed() < std::time::Duration::from_millis(100));
    }

    #[test]
    fn duplicate_contents_references_decode_once() {
        let refs = "4 0 R ".repeat(100);
        let page = format!("<< /Type /Page /Contents [{refs}] >>");
        let pdf = build_pdf(
            &[
                (3, page.as_str(), None),
                (
                    4,
                    "<< /Filter /FlateDecode >>",
                    Some(stored_zlib(b"(Hi) Tj")),
                ),
            ],
            "<< >>",
        );
        let tight = PdfLimits {
            max_text_bytes: 4,
            ..LIMITS
        };
        assert_eq!(pdf_extract_text(&pdf, &tight).unwrap()["text"], json!("Hi"));
    }

    #[test]
    fn failed_inflation_is_charged_against_the_total_budget() {
        let mut objects: Vec<(u32, String, Option<Vec<u8>>)> = vec![(
            1,
            format!(
                "<< /Type /Page /Contents [{}] >>",
                (10..200)
                    .map(|n| format!("{n} 0 R"))
                    .collect::<Vec<_>>()
                    .join(" ")
            ),
            None,
        )];
        for n in 10..200 {
            objects.push((
                n,
                "<< /Filter /FlateDecode >>".to_owned(),
                Some(corrupt_after_output(4_000)),
            ));
        }
        let borrowed: Vec<(u32, &str, Option<Vec<u8>>)> = objects
            .iter()
            .map(|(n, dict, stream)| (*n, dict.as_str(), stream.clone()))
            .collect();
        let pdf = build_pdf(&borrowed, "<< >>");
        let limits = PdfLimits {
            max_objects: 1_000,
            max_text_bytes: 1_000,
            ..LIMITS
        };
        let started = std::time::Instant::now();
        assert_eq!(
            pdf_extract_text(&pdf, &limits),
            Err(FormatError::BudgetExceeded)
        );
        assert!(started.elapsed() < std::time::Duration::from_millis(100));
    }
}
