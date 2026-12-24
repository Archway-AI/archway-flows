use std::collections::HashSet;

use serde_json::{Map, Value};

use super::FormatError;

const HARD_MAX_DEPTH: usize = 64;

#[derive(Debug, Clone, Copy)]
pub(crate) struct XmlLimits {
    pub(crate) max_depth: usize,
    pub(crate) max_nodes: usize,
    pub(crate) max_text_bytes: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum XmlEvent {
    Start {
        name: String,
        attributes: Vec<(String, String)>,
    },
    End,
    Text(String),
}

pub(super) struct XmlReader<'a> {
    src: &'a str,
    pos: usize,
    limits: XmlLimits,
    open: Vec<&'a str>,
    pending_end: bool,
    seen_root: bool,
    nodes: usize,
    text_bytes: usize,
}

pub(super) fn local_name(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

fn is_name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-' | b'.') || b >= 0x80
}

fn is_xml_char(c: char) -> bool {
    matches!(c, '\u{9}' | '\u{A}' | '\u{D}' | '\u{20}'..='\u{D7FF}' | '\u{E000}'..='\u{FFFD}' | '\u{10000}'..='\u{10FFFF}')
}

fn decode_entities(raw: &str, out: &mut String) -> Result<(), FormatError> {
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(rest.get(..amp).ok_or(FormatError::Malformed)?);
        let after = rest.get(amp + 1..).ok_or(FormatError::Malformed)?;
        let semi = after.find(';').ok_or(FormatError::Malformed)?;
        let name = after.get(..semi).ok_or(FormatError::Malformed)?;
        let ch = match name {
            "lt" => '<',
            "gt" => '>',
            "amp" => '&',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                if let Some(num) = name.strip_prefix('#') {
                    let code = match num.strip_prefix('x') {
                        Some(hex)
                            if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) =>
                        {
                            u32::from_str_radix(hex, 16).map_err(|_| FormatError::Malformed)?
                        }
                        Some(_) => return Err(FormatError::Malformed),
                        None if !num.is_empty() && num.bytes().all(|b| b.is_ascii_digit()) => {
                            num.parse::<u32>().map_err(|_| FormatError::Malformed)?
                        }
                        None => return Err(FormatError::Malformed),
                    };
                    char::from_u32(code)
                        .filter(|c| is_xml_char(*c))
                        .ok_or(FormatError::Malformed)?
                } else if !name.is_empty() && name.bytes().all(is_name_byte) {
                    return Err(FormatError::Forbidden);
                } else {
                    return Err(FormatError::Malformed);
                }
            }
        };
        out.push(ch);
        rest = after.get(semi + 1..).ok_or(FormatError::Malformed)?;
    }
    out.push_str(rest);
    Ok(())
}

impl<'a> XmlReader<'a> {
    pub(super) fn new(input: &'a [u8], limits: XmlLimits) -> Result<Self, FormatError> {
        let src = std::str::from_utf8(input).map_err(|_| FormatError::Malformed)?;
        let src = src.strip_prefix('\u{FEFF}').unwrap_or(src);
        Ok(Self {
            src,
            pos: 0,
            limits: XmlLimits {
                max_depth: limits.max_depth.min(HARD_MAX_DEPTH),
                ..limits
            },
            open: Vec::new(),
            pending_end: false,
            seen_root: false,
            nodes: 0,
            text_bytes: 0,
        })
    }

    fn rest(&self) -> &'a str {
        self.src.get(self.pos..).unwrap_or("")
    }

    fn skip_past(&mut self, terminator: &str) -> Result<&'a str, FormatError> {
        let rest = self.rest();
        let at = rest.find(terminator).ok_or(FormatError::Malformed)?;
        self.pos += at + terminator.len();
        rest.get(..at).ok_or(FormatError::Malformed)
    }

    fn skip_ws(&mut self) -> usize {
        let rest = self.rest();
        let trimmed = rest.trim_start_matches([' ', '\t', '\r', '\n']);
        let skipped = rest.len() - trimmed.len();
        self.pos += skipped;
        skipped
    }

    fn read_name(&mut self) -> Result<&'a str, FormatError> {
        let rest = self.rest();
        let len = rest.bytes().take_while(|&b| is_name_byte(b)).count();
        let name = rest.get(..len).ok_or(FormatError::Malformed)?;
        match name.bytes().next() {
            Some(first) if !first.is_ascii_digit() && !matches!(first, b'-' | b'.') => {
                self.pos += len;
                Ok(name)
            }
            _ => Err(FormatError::Malformed),
        }
    }

    fn count_node(&mut self) -> Result<(), FormatError> {
        self.nodes += 1;
        if self.nodes > self.limits.max_nodes {
            return Err(FormatError::LimitExceeded);
        }
        Ok(())
    }

    fn count_text(&mut self, len: usize) -> Result<(), FormatError> {
        self.text_bytes = self.text_bytes.saturating_add(len);
        if self.text_bytes > self.limits.max_text_bytes {
            return Err(FormatError::LimitExceeded);
        }
        Ok(())
    }

    fn read_attributes(&mut self) -> Result<(Vec<(String, String)>, bool), FormatError> {
        let mut attributes: Vec<(String, String)> = Vec::new();
        let mut names: HashSet<&'a str> = HashSet::new();
        loop {
            let had_ws = self.skip_ws() > 0;
            let rest = self.rest();
            if rest.starts_with("/>") {
                self.pos += 2;
                return Ok((attributes, true));
            }
            if rest.starts_with('>') {
                self.pos += 1;
                return Ok((attributes, false));
            }
            if !had_ws {
                return Err(FormatError::Malformed);
            }
            let name = self.read_name()?;
            self.skip_ws();
            if !self.rest().starts_with('=') {
                return Err(FormatError::Malformed);
            }
            self.pos += 1;
            self.skip_ws();
            let quote = match self.rest().chars().next() {
                Some(q @ ('"' | '\'')) => q,
                _ => return Err(FormatError::Malformed),
            };
            self.pos += 1;
            let raw = self.skip_past(if quote == '"' { "\"" } else { "'" })?;
            if raw.contains('<') {
                return Err(FormatError::Malformed);
            }
            let mut value = String::with_capacity(raw.len());
            decode_entities(raw, &mut value)?;
            self.count_text(value.len())?;
            if !names.insert(name) {
                return Err(FormatError::Malformed);
            }
            attributes.push((name.to_owned(), value));
        }
    }

    fn text_allowed(&self, text: &str) -> Result<bool, FormatError> {
        if !self.open.is_empty() {
            return Ok(true);
        }
        if text.trim_matches([' ', '\t', '\r', '\n']).is_empty() {
            Ok(false)
        } else {
            Err(FormatError::Malformed)
        }
    }

    pub(super) fn next_event(&mut self) -> Result<Option<XmlEvent>, FormatError> {
        if self.pending_end {
            self.pending_end = false;
            self.open.pop();
            return Ok(Some(XmlEvent::End));
        }
        loop {
            let rest = self.rest();
            if rest.is_empty() {
                return if self.open.is_empty() && self.seen_root {
                    Ok(None)
                } else {
                    Err(FormatError::Malformed)
                };
            }
            if !rest.starts_with('<') {
                let len = rest.find('<').unwrap_or(rest.len());
                let raw = rest.get(..len).ok_or(FormatError::Malformed)?;
                self.pos += len;
                if !self.text_allowed(raw)? {
                    continue;
                }
                let mut text = String::with_capacity(raw.len());
                decode_entities(raw, &mut text)?;
                self.count_text(text.len())?;
                self.count_node()?;
                return Ok(Some(XmlEvent::Text(text)));
            }
            if rest.starts_with("<?") {
                self.pos += 2;
                self.skip_past("?>")?;
                continue;
            }
            if rest.starts_with("<!--") {
                self.pos += 4;
                self.skip_past("-->")?;
                continue;
            }
            if rest.starts_with("<![CDATA[") {
                if self.open.is_empty() {
                    return Err(FormatError::Malformed);
                }
                self.pos += 9;
                let text = self.skip_past("]]>")?;
                self.count_text(text.len())?;
                self.count_node()?;
                return Ok(Some(XmlEvent::Text(text.to_owned())));
            }
            if rest.starts_with("<!") {
                return Err(FormatError::Forbidden);
            }
            if rest.starts_with("</") {
                self.pos += 2;
                let name = self.read_name()?;
                self.skip_ws();
                if !self.rest().starts_with('>') {
                    return Err(FormatError::Malformed);
                }
                self.pos += 1;
                return match self.open.pop() {
                    Some(open) if open == name => Ok(Some(XmlEvent::End)),
                    _ => Err(FormatError::Malformed),
                };
            }
            self.pos += 1;
            if self.open.is_empty() && self.seen_root {
                return Err(FormatError::Malformed);
            }
            let name = self.read_name()?;
            if self.open.len() >= self.limits.max_depth {
                return Err(FormatError::LimitExceeded);
            }
            self.count_node()?;
            let (attributes, empty) = self.read_attributes()?;
            self.seen_root = true;
            self.open.push(name);
            self.pending_end = empty;
            return Ok(Some(XmlEvent::Start {
                name: name.to_owned(),
                attributes,
            }));
        }
    }
}

struct Frame {
    name: String,
    attributes: Vec<(String, String)>,
    children: Vec<Value>,
    text: String,
}

impl Frame {
    fn flush_text(&mut self) {
        let text = std::mem::take(&mut self.text);
        if !text.trim_matches([' ', '\t', '\r', '\n']).is_empty() {
            self.children.push(Value::String(text));
        }
    }

    fn into_value(mut self) -> Value {
        self.flush_text();
        let mut object = Map::new();
        object.insert("name".into(), Value::String(self.name));
        if !self.attributes.is_empty() {
            let attributes: Map<String, Value> = self
                .attributes
                .into_iter()
                .map(|(k, v)| (k, Value::String(v)))
                .collect();
            object.insert("attributes".into(), Value::Object(attributes));
        }
        if !self.children.is_empty() {
            object.insert("children".into(), Value::Array(self.children));
        }
        Value::Object(object)
    }
}

pub(crate) fn xml_parse(input: &[u8], opts: &XmlLimits) -> Result<Value, FormatError> {
    let mut reader = XmlReader::new(input, *opts)?;
    let mut stack: Vec<Frame> = Vec::new();
    let mut root = None;
    while let Some(event) = reader.next_event()? {
        match event {
            XmlEvent::Start { name, attributes } => {
                if let Some(parent) = stack.last_mut() {
                    parent.flush_text();
                }
                stack.push(Frame {
                    name,
                    attributes,
                    children: Vec::new(),
                    text: String::new(),
                });
            }
            XmlEvent::Text(text) => {
                stack
                    .last_mut()
                    .ok_or(FormatError::Malformed)?
                    .text
                    .push_str(&text);
            }
            XmlEvent::End => {
                let value = stack.pop().ok_or(FormatError::Malformed)?.into_value();
                match stack.last_mut() {
                    Some(parent) => parent.children.push(value),
                    None => root = Some(value),
                }
            }
        }
    }
    root.ok_or(FormatError::Malformed)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const LIMITS: XmlLimits = XmlLimits {
        max_depth: 16,
        max_nodes: 100,
        max_text_bytes: 1000,
    };

    fn parse(src: &str) -> Result<Value, FormatError> {
        xml_parse(src.as_bytes(), &LIMITS)
    }

    #[test]
    fn parses_prolog_attributes_cdata_and_mixed_text() {
        let doc = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!-- c -->\n<ns:root a=\"1\" b='two &amp; &#x41;&#66;'>\n  <item/>\n  <p>Hi <b>there</b> &lt;you&gt;</p>\n  <![CDATA[<raw & text>]]>\n</ns:root>\n";
        assert_eq!(
            parse(doc).unwrap(),
            json!({
                "name": "ns:root",
                "attributes": {"a": "1", "b": "two & AB"},
                "children": [
                    {"name": "item"},
                    {"name": "p", "children": ["Hi ", {"name": "b", "children": ["there"]}, " <you>"]},
                    "\n  <raw & text>\n"
                ]
            })
        );
    }

    #[test]
    fn rejects_doctype_and_entity_declarations() {
        let laughs = "<?xml version=\"1.0\"?><!DOCTYPE lolz [<!ENTITY lol \"lol\"><!ENTITY lol2 \"&lol;&lol;&lol;&lol;\">]><lolz>&lol2;</lolz>";
        assert_eq!(parse(laughs), Err(FormatError::Forbidden));
        assert_eq!(parse("<!doctype html><a/>"), Err(FormatError::Forbidden));
        assert_eq!(
            parse("<a><!ENTITY x \"y\"></a>"),
            Err(FormatError::Forbidden)
        );
    }

    #[test]
    fn rejects_unknown_entities_and_bad_char_refs() {
        assert_eq!(parse("<a>&nbsp;</a>"), Err(FormatError::Forbidden));
        assert_eq!(parse("<a b=\"&ext;\"/>"), Err(FormatError::Forbidden));
        assert_eq!(parse("<a>&#0;</a>"), Err(FormatError::Malformed));
        assert_eq!(parse("<a>&#xD800;</a>"), Err(FormatError::Malformed));
        assert_eq!(parse("<a>&#x110000;</a>"), Err(FormatError::Malformed));
        assert_eq!(parse("<a>& b</a>"), Err(FormatError::Malformed));
    }

    #[test]
    fn rejects_mismatched_unclosed_and_multiple_roots() {
        assert_eq!(parse("<a><b></a></b>"), Err(FormatError::Malformed));
        assert_eq!(parse("<a><b></b>"), Err(FormatError::Malformed));
        assert_eq!(parse("<a/><b/>"), Err(FormatError::Malformed));
        assert_eq!(parse("text<a/>"), Err(FormatError::Malformed));
        assert_eq!(parse(""), Err(FormatError::Malformed));
        assert_eq!(parse("<a b=\"1\" b=\"2\"/>"), Err(FormatError::Malformed));
        assert_eq!(parse("<a b=1/>"), Err(FormatError::Malformed));
        assert_eq!(
            xml_parse(b"<a>\xFF</a>", &LIMITS),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn enforces_depth_without_recursion() {
        let deep = format!("{}{}", "<d>".repeat(100_000), "</d>".repeat(100_000));
        assert_eq!(parse(&deep), Err(FormatError::LimitExceeded));
        let ok = format!("{}{}", "<d>".repeat(16), "</d>".repeat(16));
        assert!(parse(&ok).is_ok());
        let over = format!("{}{}", "<d>".repeat(17), "</d>".repeat(17));
        assert_eq!(parse(&over), Err(FormatError::LimitExceeded));
        let huge = XmlLimits {
            max_depth: usize::MAX,
            ..LIMITS
        };
        assert_eq!(
            xml_parse(deep.as_bytes(), &huge),
            Err(FormatError::LimitExceeded)
        );
    }

    #[test]
    fn enforces_node_and_text_caps() {
        let many = format!("<r>{}</r>", "<i/>".repeat(100));
        assert_eq!(parse(&many), Err(FormatError::LimitExceeded));
        let long = format!("<r>{}</r>", "x".repeat(1001));
        assert_eq!(parse(&long), Err(FormatError::LimitExceeded));
    }
}
