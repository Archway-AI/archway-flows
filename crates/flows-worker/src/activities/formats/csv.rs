use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::FormatError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CsvHeaders {
    FirstRow,
    None,
    Explicit(Vec<String>),
}

#[derive(Debug, Clone)]
pub(crate) struct CsvParseOptions {
    pub(crate) delimiter: u8,
    pub(crate) headers: CsvHeaders,
    pub(crate) max_rows: usize,
    pub(crate) max_cells: usize,
    pub(crate) max_output_bytes: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct CsvGenerateOptions {
    pub(crate) delimiter: u8,
    pub(crate) headers: Option<Vec<String>>,
    pub(crate) include_header: bool,
    pub(crate) formula_safe: bool,
    pub(crate) max_bytes: usize,
}

const BOM: &[u8] = b"\xEF\xBB\xBF";
const CELL_OVERHEAD_BYTES: usize = 32;

fn check_delimiter(delimiter: u8) -> Result<(), FormatError> {
    if delimiter.is_ascii() && !matches!(delimiter, b'"' | b'\r' | b'\n') {
        Ok(())
    } else {
        Err(FormatError::Malformed)
    }
}

#[derive(Clone, Copy)]
enum State {
    FieldStart,
    Unquoted,
    Quoted,
    QuoteInQuoted,
}

struct RecordReader<'a> {
    bytes: &'a [u8],
    pos: usize,
    delimiter: u8,
    cells: usize,
    materialized_bytes: usize,
    max_cells: usize,
    max_output_bytes: usize,
}

impl RecordReader<'_> {
    fn charge(&mut self, cells: usize, bytes: usize) -> Result<(), FormatError> {
        self.cells = self.cells.saturating_add(cells);
        self.materialized_bytes = self.materialized_bytes.saturating_add(bytes);
        if self.cells > self.max_cells || self.materialized_bytes > self.max_output_bytes {
            return Err(FormatError::LimitExceeded);
        }
        Ok(())
    }

    fn finish_field(&mut self, field: &mut Vec<u8>) -> Result<String, FormatError> {
        self.charge(1, field.len().saturating_add(CELL_OVERHEAD_BYTES))?;
        take_field(field)
    }

    fn line_end(&mut self, byte: u8) -> Result<bool, FormatError> {
        match byte {
            b'\n' => Ok(true),
            b'\r' => {
                if self.bytes.get(self.pos) == Some(&b'\n') {
                    self.pos += 1;
                    Ok(true)
                } else {
                    Err(FormatError::Malformed)
                }
            }
            _ => Ok(false),
        }
    }

    fn next_record(&mut self) -> Result<Option<Vec<String>>, FormatError> {
        if self.pos >= self.bytes.len() {
            return Ok(None);
        }
        let mut record = Vec::new();
        let mut field = Vec::new();
        let mut state = State::FieldStart;
        while let Some(&byte) = self.bytes.get(self.pos) {
            self.pos += 1;
            match state {
                State::FieldStart | State::Unquoted | State::QuoteInQuoted
                    if byte == self.delimiter =>
                {
                    record.push(self.finish_field(&mut field)?);
                    state = State::FieldStart;
                }
                State::FieldStart | State::Unquoted | State::QuoteInQuoted
                    if self.line_end(byte)? =>
                {
                    record.push(self.finish_field(&mut field)?);
                    return Ok(Some(record));
                }
                State::FieldStart if byte == b'"' => state = State::Quoted,
                State::FieldStart | State::Unquoted => {
                    if byte == b'"' {
                        return Err(FormatError::Malformed);
                    }
                    field.push(byte);
                    state = State::Unquoted;
                }
                State::Quoted if byte == b'"' => state = State::QuoteInQuoted,
                State::Quoted => field.push(byte),
                State::QuoteInQuoted if byte == b'"' => {
                    field.push(b'"');
                    state = State::Quoted;
                }
                State::QuoteInQuoted => return Err(FormatError::Malformed),
            }
        }
        if matches!(state, State::Quoted) {
            return Err(FormatError::Malformed);
        }
        record.push(self.finish_field(&mut field)?);
        Ok(Some(record))
    }
}

fn take_field(field: &mut Vec<u8>) -> Result<String, FormatError> {
    String::from_utf8(std::mem::take(field)).map_err(|_| FormatError::Malformed)
}

fn validate_headers(headers: &[String]) -> Result<(), FormatError> {
    let mut seen = HashSet::with_capacity(headers.len());
    for header in headers {
        if header.is_empty() || !seen.insert(header.as_str()) {
            return Err(FormatError::Malformed);
        }
    }
    Ok(())
}

pub(crate) fn csv_parse(input: &[u8], opts: &CsvParseOptions) -> Result<Value, FormatError> {
    check_delimiter(opts.delimiter)?;
    let bytes = input.strip_prefix(BOM).unwrap_or(input);
    std::str::from_utf8(bytes).map_err(|_| FormatError::Malformed)?;
    let mut reader = RecordReader {
        bytes,
        pos: 0,
        delimiter: opts.delimiter,
        cells: 0,
        materialized_bytes: 0,
        max_cells: opts.max_cells,
        max_output_bytes: opts.max_output_bytes,
    };
    let columns: Option<Vec<String>> = match &opts.headers {
        CsvHeaders::None => None,
        CsvHeaders::Explicit(names) => Some(names.clone()),
        CsvHeaders::FirstRow => match reader.next_record()? {
            Some(names) => Some(names),
            None => {
                return Ok(json!({"rows": [], "rowCount": 0, "columns": []}));
            }
        },
    };
    if let Some(names) = &columns {
        validate_headers(names)?;
    }
    let key_bytes = columns
        .as_ref()
        .map_or(0, |names| names.iter().map(String::len).sum());
    let mut rows = Vec::new();
    while let Some(record) = reader.next_record()? {
        if rows.len() >= opts.max_rows {
            return Err(FormatError::LimitExceeded);
        }
        reader.charge(0, key_bytes)?;
        let row = match &columns {
            None => Value::Array(record.into_iter().map(Value::String).collect()),
            Some(names) => {
                if record.len() != names.len() {
                    return Err(FormatError::Malformed);
                }
                let object: Map<String, Value> = names
                    .iter()
                    .cloned()
                    .zip(record.into_iter().map(Value::String))
                    .collect();
                Value::Object(object)
            }
        };
        rows.push(row);
    }
    let row_count = rows.len();
    Ok(json!({
        "rows": rows,
        "rowCount": row_count,
        "columns": columns.unwrap_or_default(),
    }))
}

struct CappedWriter {
    buf: Vec<u8>,
    max_bytes: usize,
}

impl CappedWriter {
    fn write(&mut self, bytes: &[u8]) -> Result<(), FormatError> {
        if self.buf.len().saturating_add(bytes.len()) > self.max_bytes {
            return Err(FormatError::LimitExceeded);
        }
        self.buf.extend_from_slice(bytes);
        Ok(())
    }
}

fn cell_text(value: &Value, formula_safe: bool) -> Result<String, FormatError> {
    Ok(match value {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => guard_formula(s, formula_safe),
        Value::Array(_) | Value::Object(_) => {
            serde_json::to_string(value).map_err(|_| FormatError::Malformed)?
        }
    })
}

fn guard_formula(text: &str, formula_safe: bool) -> String {
    if formula_safe && text.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{text}")
    } else {
        text.to_owned()
    }
}

fn write_row<'a>(
    out: &mut CappedWriter,
    cells: impl Iterator<Item = &'a str>,
    delimiter: u8,
) -> Result<(), FormatError> {
    for (i, cell) in cells.enumerate() {
        if i > 0 {
            out.write(&[delimiter])?;
        }
        let needs_quotes = cell
            .bytes()
            .any(|b| b == delimiter || matches!(b, b'"' | b'\r' | b'\n'))
            || cell.starts_with(' ')
            || cell.ends_with(' ');
        if needs_quotes {
            out.write(b"\"")?;
            out.write(cell.replace('"', "\"\"").as_bytes())?;
            out.write(b"\"")?;
        } else {
            out.write(cell.as_bytes())?;
        }
    }
    out.write(b"\r\n")
}

pub(crate) fn csv_generate(
    rows: &Value,
    opts: &CsvGenerateOptions,
) -> Result<Vec<u8>, FormatError> {
    check_delimiter(opts.delimiter)?;
    let rows = rows.as_array().ok_or(FormatError::Malformed)?;
    let mut out = CappedWriter {
        buf: Vec::new(),
        max_bytes: opts.max_bytes,
    };
    let all_objects = rows.iter().all(Value::is_object);
    let all_arrays = rows.iter().all(Value::is_array);
    if !all_objects && !all_arrays {
        return Err(FormatError::Malformed);
    }
    let columns: Option<Vec<String>> = match &opts.headers {
        Some(names) => Some(names.clone()),
        None if all_objects && !rows.is_empty() => {
            let mut seen = HashSet::new();
            let mut names = Vec::new();
            for key in rows.iter().filter_map(Value::as_object).flat_map(Map::keys) {
                if seen.insert(key.as_str()) {
                    names.push(key.clone());
                }
            }
            Some(names)
        }
        None => None,
    };
    if opts.include_header
        && let Some(names) = &columns
    {
        let guarded: Vec<String> = names
            .iter()
            .map(|n| guard_formula(n, opts.formula_safe))
            .collect();
        write_row(&mut out, guarded.iter().map(String::as_str), opts.delimiter)?;
    }
    for row in rows {
        let cells: Vec<String> = match (row, &columns) {
            (Value::Object(object), Some(names)) => names
                .iter()
                .map(|name| cell_text(object.get(name).unwrap_or(&Value::Null), opts.formula_safe))
                .collect::<Result<_, _>>()?,
            (Value::Array(items), _) => items
                .iter()
                .map(|item| cell_text(item, opts.formula_safe))
                .collect::<Result<_, _>>()?,
            _ => return Err(FormatError::Malformed),
        };
        write_row(&mut out, cells.iter().map(String::as_str), opts.delimiter)?;
    }
    Ok(out.buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(input: &[u8], headers: CsvHeaders) -> Result<Value, FormatError> {
        csv_parse(
            input,
            &CsvParseOptions {
                delimiter: b',',
                headers,
                max_rows: 100,
                max_cells: 1_000,
                max_output_bytes: 100_000,
            },
        )
    }

    fn gen_opts() -> CsvGenerateOptions {
        CsvGenerateOptions {
            delimiter: b',',
            headers: None,
            include_header: true,
            formula_safe: false,
            max_bytes: 10_000,
        }
    }

    #[test]
    fn parses_quoted_fields_with_newlines_delimiters_and_doubled_quotes() {
        let input = b"name,note\r\n\"Smith, J\",\"line1\r\nline2\"\r\nplain,\"say \"\"hi\"\"\"\n";
        let out = parse(input, CsvHeaders::FirstRow).unwrap();
        assert_eq!(
            out,
            json!({
                "rows": [
                    {"name": "Smith, J", "note": "line1\r\nline2"},
                    {"name": "plain", "note": "say \"hi\""}
                ],
                "rowCount": 2,
                "columns": ["name", "note"]
            })
        );
    }

    #[test]
    fn strips_bom_and_handles_lf_without_trailing_newline() {
        let out = parse(b"\xEF\xBB\xBFa,b\n1,2", CsvHeaders::FirstRow).unwrap();
        assert_eq!(out["columns"], json!(["a", "b"]));
        assert_eq!(out["rows"], json!([{"a": "1", "b": "2"}]));
    }

    #[test]
    fn trailing_delimiter_yields_empty_last_field() {
        let out = parse(b"a,b\n1,\n", CsvHeaders::FirstRow).unwrap();
        assert_eq!(out["rows"], json!([{"a": "1", "b": ""}]));
    }

    #[test]
    fn rejects_ragged_rows_with_headers() {
        assert_eq!(
            parse(b"a,b\n1,2,3\n", CsvHeaders::FirstRow),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            parse(b"1\n", CsvHeaders::Explicit(vec!["x".into(), "y".into()])),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn rejects_unterminated_and_stray_quotes() {
        assert_eq!(
            parse(b"a\n\"open", CsvHeaders::FirstRow),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            parse(b"a\nab\"c\n", CsvHeaders::FirstRow),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            parse(b"a\n\"ab\"c\n", CsvHeaders::FirstRow),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            parse(b"a\rb\n", CsvHeaders::None),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn rejects_invalid_utf8() {
        assert_eq!(
            parse(b"a\n\xFF\xFE\n", CsvHeaders::FirstRow),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn enforces_max_rows_without_truncating() {
        let opts = CsvParseOptions {
            delimiter: b',',
            headers: CsvHeaders::FirstRow,
            max_rows: 2,
            max_cells: 1_000,
            max_output_bytes: 100_000,
        };
        assert!(csv_parse(b"h\n1\n2\n", &opts).is_ok());
        assert_eq!(
            csv_parse(b"h\n1\n2\n3\n", &opts),
            Err(FormatError::LimitExceeded)
        );
    }

    #[test]
    fn wide_single_row_fails_fast_before_materializing() {
        let opts = CsvParseOptions {
            delimiter: b',',
            headers: CsvHeaders::None,
            max_rows: 100,
            max_cells: 500_000,
            max_output_bytes: 8 * 1024 * 1024,
        };
        let started = std::time::Instant::now();
        assert_eq!(
            csv_parse(&b",".repeat(600_000), &opts),
            Err(FormatError::LimitExceeded)
        );
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
    }

    #[test]
    fn materialized_bytes_are_bounded_by_the_output_cap() {
        let opts = CsvParseOptions {
            delimiter: b',',
            headers: CsvHeaders::FirstRow,
            max_rows: 100,
            max_cells: 1_000,
            max_output_bytes: 200,
        };
        assert!(csv_parse(b"a,b\n1,2\n", &opts).is_ok());
        let big = format!("a,b\n{},2\n", "x".repeat(300));
        assert_eq!(
            csv_parse(big.as_bytes(), &opts),
            Err(FormatError::LimitExceeded)
        );
    }

    #[test]
    fn supports_tab_delimiter_and_rejects_bad_delimiters() {
        let opts = CsvParseOptions {
            delimiter: b'\t',
            headers: CsvHeaders::None,
            max_rows: 10,
            max_cells: 1_000,
            max_output_bytes: 100_000,
        };
        let out = csv_parse(b"a\tb,c\n", &opts).unwrap();
        assert_eq!(out["rows"], json!([["a", "b,c"]]));
        for bad in [b'"', b'\n', b'\r', 0xC3] {
            let opts = CsvParseOptions {
                delimiter: bad,
                ..opts.clone()
            };
            assert_eq!(csv_parse(b"a", &opts), Err(FormatError::Malformed));
        }
    }

    #[test]
    fn rejects_duplicate_or_empty_headers() {
        assert_eq!(
            parse(b"a,a\n1,2\n", CsvHeaders::FirstRow),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            parse(b"a,\n1,2\n", CsvHeaders::FirstRow),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn no_header_mode_returns_arrays_and_allows_ragged_rows() {
        let out = parse(b"1,2\n3\n", CsvHeaders::None).unwrap();
        assert_eq!(
            out,
            json!({"rows": [["1", "2"], ["3"]], "rowCount": 2, "columns": []})
        );
    }

    #[test]
    fn empty_input_has_zero_rows() {
        for headers in [CsvHeaders::FirstRow, CsvHeaders::None] {
            let out = parse(b"", headers).unwrap();
            assert_eq!(out["rowCount"], json!(0));
            assert_eq!(out["rows"], json!([]));
        }
        assert_eq!(
            parse(b"\xEF\xBB\xBF", CsvHeaders::None).unwrap()["rowCount"],
            json!(0)
        );
    }

    #[test]
    fn generate_round_trips_through_parse() {
        let rows = json!([
            {"id": 1, "text": "a,b", "quote": "say \"x\"", "multi": "l1\nl2", "pad": " sp "},
            {"id": 2, "text": "plain", "extra": true}
        ]);
        let bytes = csv_generate(&rows, &gen_opts()).unwrap();
        let parsed = parse(&bytes, CsvHeaders::FirstRow).unwrap();
        let columns: Vec<String> = serde_json::from_value(parsed["columns"].clone()).unwrap();
        let mut sorted = columns.clone();
        sorted.sort();
        assert_eq!(sorted, ["extra", "id", "multi", "pad", "quote", "text"]);
        assert_eq!(parsed["rows"][0]["text"], json!("a,b"));
        assert_eq!(parsed["rows"][0]["quote"], json!("say \"x\""));
        assert_eq!(parsed["rows"][0]["multi"], json!("l1\nl2"));
        assert_eq!(parsed["rows"][0]["pad"], json!(" sp "));
        assert_eq!(parsed["rows"][0]["extra"], json!(""));
        assert_eq!(parsed["rows"][1]["extra"], json!("true"));
        assert!(bytes.ends_with(b"\r\n"));
    }

    #[test]
    fn generate_is_deterministic_with_explicit_columns() {
        let rows = json!([{"b": 2, "a": null}, {"a": "x"}]);
        let opts = CsvGenerateOptions {
            headers: Some(vec!["a".into(), "b".into()]),
            ..gen_opts()
        };
        let first = csv_generate(&rows, &opts).unwrap();
        assert_eq!(first, csv_generate(&rows, &opts).unwrap());
        assert_eq!(first, b"a,b\r\n,2\r\nx,\r\n");
    }

    #[test]
    fn generate_prefixes_formula_injection() {
        let rows = json!([["=SUM(A1)", "+1", "-2", "@cmd", "\tx", "\rx", "safe", -3]]);
        let opts = CsvGenerateOptions {
            formula_safe: true,
            ..gen_opts()
        };
        let bytes = csv_generate(&rows, &opts).unwrap();
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            "'=SUM(A1),'+1,'-2,'@cmd,'\tx,\"'\rx\",safe,-3\r\n"
        );
    }

    #[test]
    fn generate_serializes_nested_values_compactly() {
        let rows = json!([[{"k": [1, 2]}, [true, null], 1.5, false, null]]);
        let bytes = csv_generate(&rows, &gen_opts()).unwrap();
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            "\"{\"\"k\"\":[1,2]}\",\"[true,null]\",1.5,false,\r\n"
        );
    }

    #[test]
    fn generate_enforces_byte_cap() {
        let rows = json!([["aaaa", "bbbb"], ["cccc", "dddd"]]);
        let opts = CsvGenerateOptions {
            max_bytes: 22,
            ..gen_opts()
        };
        assert_eq!(csv_generate(&rows, &opts).unwrap().len(), 22);
        let opts = CsvGenerateOptions {
            max_bytes: 15,
            ..gen_opts()
        };
        assert_eq!(csv_generate(&rows, &opts), Err(FormatError::LimitExceeded));
    }

    #[test]
    fn generate_rejects_non_tabular_input() {
        assert_eq!(
            csv_generate(&json!({"a": 1}), &gen_opts()),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            csv_generate(&json!([{"a": 1}, [1]]), &gen_opts()),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            csv_generate(&json!([1, 2]), &gen_opts()),
            Err(FormatError::Malformed)
        );
    }
}
