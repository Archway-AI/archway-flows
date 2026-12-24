use std::collections::HashSet;

use serde_json::{Map, Number, Value, json};

use super::FormatError;
use super::xml::{XmlEvent, XmlLimits, XmlReader, local_name};
use super::zip::{ZipArchive, ZipLimits};

const MAX_COLUMNS: usize = 16_384;
const MAX_CELLS: usize = 500_000;
const MAX_IN_MEMORY_BYTES: usize = 128 * 1024 * 1024;
const PART_LIMITS: XmlLimits = XmlLimits {
    max_depth: 32,
    max_nodes: usize::MAX,
    max_text_bytes: 16 * 1024 * 1024,
};
const CELL_OVERHEAD_BYTES: usize = 8;
const KEY_ENTRY_OVERHEAD_BYTES: usize = 64;
const SERIALIZED_ENTRY_OVERHEAD_BYTES: usize = 6;
const EXACT_INT_LIMIT: f64 = 9_007_199_254_740_992.0;

fn attr<'a>(attributes: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attributes
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn read_part(zip: &mut ZipArchive<'_>, name: &str) -> Result<Vec<u8>, FormatError> {
    zip.read(name)?.ok_or(FormatError::Malformed)
}

fn workbook_sheets(xml: &[u8]) -> Result<Vec<(String, String)>, FormatError> {
    let mut reader = XmlReader::new(xml, PART_LIMITS)?;
    let mut sheets = Vec::new();
    while let Some(event) = reader.next_event()? {
        if let XmlEvent::Start { name, attributes } = event
            && local_name(&name) == "sheet"
        {
            let sheet_name = attr(&attributes, "name").ok_or(FormatError::Malformed)?;
            let rel_id = attributes
                .iter()
                .find(|(key, _)| key.contains(':') && local_name(key) == "id")
                .map(|(_, value)| value.as_str())
                .ok_or(FormatError::Malformed)?;
            sheets.push((sheet_name.to_owned(), rel_id.to_owned()));
        }
    }
    Ok(sheets)
}

fn relationship_target(xml: &[u8], rel_id: &str) -> Result<String, FormatError> {
    let mut reader = XmlReader::new(xml, PART_LIMITS)?;
    while let Some(event) = reader.next_event()? {
        if let XmlEvent::Start { name, attributes } = event
            && local_name(&name) == "Relationship"
            && attr(&attributes, "Id") == Some(rel_id)
        {
            let target = attr(&attributes, "Target").ok_or(FormatError::Malformed)?;
            return Ok(match target.strip_prefix('/') {
                Some(absolute) => absolute.to_owned(),
                None => format!("xl/{}", target.trim_start_matches("./")),
            });
        }
    }
    Err(FormatError::Malformed)
}

#[derive(Default)]
struct RichText {
    depth_in_phonetic: usize,
    in_text: bool,
    value: String,
}

impl RichText {
    fn on_start(&mut self, local: &str) {
        match local {
            "rPh" => self.depth_in_phonetic += 1,
            "t" if self.depth_in_phonetic == 0 => self.in_text = true,
            _ => {}
        }
    }

    fn on_end(&mut self, local: &str) {
        match local {
            "rPh" => self.depth_in_phonetic = self.depth_in_phonetic.saturating_sub(1),
            "t" => self.in_text = false,
            _ => {}
        }
    }

    fn on_text(&mut self, text: &str) {
        if self.in_text {
            self.value.push_str(text);
        }
    }
}

fn shared_strings(xml: &[u8]) -> Result<Vec<String>, FormatError> {
    let mut reader = XmlReader::new(xml, PART_LIMITS)?;
    let mut names: Vec<String> = Vec::new();
    let mut strings = Vec::new();
    let mut current: Option<RichText> = None;
    while let Some(event) = reader.next_event()? {
        match event {
            XmlEvent::Start { name, .. } => {
                let local = local_name(&name);
                if local == "si" {
                    current = Some(RichText::default());
                } else if let Some(rich) = current.as_mut() {
                    rich.on_start(local);
                }
                names.push(name);
            }
            XmlEvent::End => {
                let name = names.pop().ok_or(FormatError::Malformed)?;
                let local = local_name(&name);
                if local == "si" {
                    strings.push(current.take().map(|r| r.value).unwrap_or_default());
                } else if let Some(rich) = current.as_mut() {
                    rich.on_end(local);
                }
            }
            XmlEvent::Text(text) => {
                if let Some(rich) = current.as_mut() {
                    rich.on_text(&text);
                }
            }
        }
    }
    Ok(strings)
}

fn column_index(reference: &str) -> Result<usize, FormatError> {
    let letters = reference.bytes().take_while(u8::is_ascii_uppercase);
    let mut index: usize = 0;
    let mut count = 0;
    for letter in letters {
        index = index * 26 + usize::from(letter - b'A') + 1;
        count += 1;
        if index > MAX_COLUMNS {
            return Err(FormatError::Malformed);
        }
    }
    let digits = reference.get(count..).ok_or(FormatError::Malformed)?;
    if count == 0 || digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(FormatError::Malformed);
    }
    Ok(index - 1)
}

fn number_value(text: &str) -> Result<Value, FormatError> {
    let trimmed = text.trim();
    if let Ok(int) = trimmed.parse::<i64>() {
        return Ok(Value::Number(int.into()));
    }
    let float: f64 = trimmed.parse().map_err(|_| FormatError::Malformed)?;
    if !float.is_finite() {
        return Err(FormatError::Malformed);
    }
    if float.fract() == 0.0 && float.abs() < EXACT_INT_LIMIT {
        return Ok(Value::Number((float as i64).into()));
    }
    Number::from_f64(float)
        .map(Value::Number)
        .ok_or(FormatError::Malformed)
}

#[derive(Default)]
struct Cell {
    column: usize,
    kind: String,
    value: Option<String>,
    inline: Option<RichText>,
    in_value: bool,
}

impl Cell {
    fn into_value(self, strings: &[String]) -> Result<Value, FormatError> {
        let inline = self.inline.map(|r| r.value);
        let raw = self.value;
        Ok(match self.kind.as_str() {
            "s" => {
                let index: usize = raw
                    .as_deref()
                    .ok_or(FormatError::Malformed)?
                    .trim()
                    .parse()
                    .map_err(|_| FormatError::Malformed)?;
                Value::String(strings.get(index).ok_or(FormatError::Malformed)?.clone())
            }
            "inlineStr" => inline.or(raw).map_or(Value::Null, Value::String),
            "str" | "e" | "d" => raw.map_or(Value::Null, Value::String),
            "b" => match raw.as_deref().map(str::trim) {
                None => Value::Null,
                Some("1") => Value::Bool(true),
                Some("0") => Value::Bool(false),
                Some(_) => return Err(FormatError::Malformed),
            },
            "" | "n" => match raw {
                None => Value::Null,
                Some(text) => number_value(&text)?,
            },
            _ => return Err(FormatError::Malformed),
        })
    }
}

struct SheetCollector<'s> {
    strings: &'s [String],
    rows: Vec<Vec<Value>>,
    row: Option<Vec<Value>>,
    cell: Option<Cell>,
    cells: usize,
    max_rows: usize,
    materialized_bytes: usize,
    max_bytes: usize,
}

impl SheetCollector<'_> {
    fn start(&mut self, local: &str, attributes: &[(String, String)]) -> Result<(), FormatError> {
        match local {
            "row" => self.row = Some(Vec::new()),
            "c" => {
                let row = self.row.as_ref().ok_or(FormatError::Malformed)?;
                let column = match attr(attributes, "r") {
                    Some(reference) => column_index(reference)?,
                    None => row.len(),
                };
                if column < row.len() || column >= MAX_COLUMNS {
                    return Err(FormatError::Malformed);
                }
                self.cell = Some(Cell {
                    column,
                    kind: attr(attributes, "t").unwrap_or("").to_owned(),
                    ..Cell::default()
                });
            }
            "v" => {
                if let Some(cell) = self.cell.as_mut() {
                    cell.in_value = true;
                    cell.value.get_or_insert_with(String::new);
                }
            }
            "is" => {
                if let Some(cell) = self.cell.as_mut() {
                    cell.inline = Some(RichText::default());
                }
            }
            _ => {
                if let Some(rich) = self.cell.as_mut().and_then(|c| c.inline.as_mut()) {
                    rich.on_start(local);
                }
            }
        }
        Ok(())
    }

    fn end(&mut self, local: &str) -> Result<(), FormatError> {
        match local {
            "row" => {
                let row = self.row.take().ok_or(FormatError::Malformed)?;
                if row.iter().any(|v| !v.is_null()) {
                    if self.rows.len() > self.max_rows {
                        return Err(FormatError::LimitExceeded);
                    }
                    self.rows.push(row);
                }
            }
            "c" => {
                let cell = self.cell.take().ok_or(FormatError::Malformed)?;
                let row = self.row.as_mut().ok_or(FormatError::Malformed)?;
                let column = cell.column;
                let value = cell.into_value(self.strings)?;
                let resolved = match &value {
                    Value::String(text) => text.len(),
                    _ => 0,
                };
                self.materialized_bytes = self
                    .materialized_bytes
                    .saturating_add(resolved.saturating_add(CELL_OVERHEAD_BYTES));
                if self.materialized_bytes > self.max_bytes {
                    return Err(FormatError::LimitExceeded);
                }
                self.cells = self
                    .cells
                    .saturating_add((column + 1).saturating_sub(row.len()));
                if self.cells > MAX_CELLS {
                    return Err(FormatError::LimitExceeded);
                }
                row.resize(column, Value::Null);
                row.push(value);
            }
            "v" => {
                if let Some(cell) = self.cell.as_mut() {
                    cell.in_value = false;
                }
            }
            _ => {
                if let Some(rich) = self.cell.as_mut().and_then(|c| c.inline.as_mut()) {
                    rich.on_end(local);
                }
            }
        }
        Ok(())
    }

    fn text(&mut self, text: &str) {
        if let Some(cell) = self.cell.as_mut() {
            if cell.in_value {
                if let Some(value) = cell.value.as_mut() {
                    value.push_str(text);
                }
            } else if let Some(rich) = cell.inline.as_mut() {
                rich.on_text(text);
            }
        }
    }
}

fn sheet_rows(
    xml: &[u8],
    strings: &[String],
    max_rows: usize,
    max_bytes: usize,
) -> Result<Vec<Vec<Value>>, FormatError> {
    let mut reader = XmlReader::new(xml, PART_LIMITS)?;
    let mut names: Vec<String> = Vec::new();
    let mut collector = SheetCollector {
        strings,
        rows: Vec::new(),
        row: None,
        cell: None,
        cells: 0,
        max_rows,
        materialized_bytes: 0,
        max_bytes,
    };
    while let Some(event) = reader.next_event()? {
        match event {
            XmlEvent::Start { name, attributes } => {
                collector.start(local_name(&name), &attributes)?;
                names.push(name);
            }
            XmlEvent::End => {
                let name = names.pop().ok_or(FormatError::Malformed)?;
                collector.end(local_name(&name))?;
            }
            XmlEvent::Text(text) => collector.text(&text),
        }
    }
    Ok(collector.rows)
}

fn header_names(rows: &[Vec<Value>]) -> Option<Vec<String>> {
    let first = rows.first()?;
    let mut seen = HashSet::new();
    let mut names = Vec::with_capacity(first.len());
    for cell in first {
        let name = cell.as_str().filter(|s| !s.is_empty())?;
        if !seen.insert(name) {
            return None;
        }
        names.push(name.to_owned());
    }
    let fits = rows.iter().skip(1).all(|row| row.len() <= names.len());
    fits.then_some(names)
}

fn serialized_value_bytes(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len() + 2,
        Value::Null => 4,
        _ => 8,
    }
}

fn check_object_costs(
    rows: &[Vec<Value>],
    names: &[String],
    max_output_bytes: usize,
) -> Result<(), FormatError> {
    let padded_rows = rows.len().saturating_sub(1);
    if padded_rows.saturating_mul(names.len()) > MAX_CELLS {
        return Err(FormatError::LimitExceeded);
    }
    let key_bytes: usize = names.iter().map(String::len).sum();
    let in_memory = padded_rows.saturating_mul(
        key_bytes.saturating_add(names.len().saturating_mul(KEY_ENTRY_OVERHEAD_BYTES)),
    );
    if in_memory > MAX_IN_MEMORY_BYTES {
        return Err(FormatError::LimitExceeded);
    }
    let per_row_keys =
        key_bytes.saturating_add(names.len().saturating_mul(SERIALIZED_ENTRY_OVERHEAD_BYTES));
    let mut serialized = 0usize;
    for row in rows.iter().skip(1) {
        let cells: usize = row.iter().map(serialized_value_bytes).sum();
        serialized = serialized
            .saturating_add(per_row_keys)
            .saturating_add(cells);
        if serialized > max_output_bytes {
            return Err(FormatError::LimitExceeded);
        }
    }
    Ok(())
}

pub(crate) fn xlsx_parse(
    input: &[u8],
    sheet_name: Option<&str>,
    limits: &ZipLimits,
    max_rows: usize,
    max_output_bytes: usize,
) -> Result<Value, FormatError> {
    let mut zip = ZipArchive::open(input, *limits)?;
    let workbook = read_part(&mut zip, "xl/workbook.xml")?;
    let sheets = workbook_sheets(&workbook)?;
    let (name, rel_id) = match sheet_name {
        Some(wanted) => sheets.iter().find(|(name, _)| name == wanted),
        None => sheets.first(),
    }
    .ok_or(FormatError::Malformed)?;
    let rels = read_part(&mut zip, "xl/_rels/workbook.xml.rels")?;
    let target = relationship_target(&rels, rel_id)?;
    let strings = match zip.read("xl/sharedStrings.xml")? {
        Some(xml) => shared_strings(&xml)?,
        None => Vec::new(),
    };
    let sheet = read_part(&mut zip, &target)?;
    let rows = sheet_rows(&sheet, &strings, max_rows, max_output_bytes)?;
    let (columns, rows): (Vec<String>, Vec<Value>) = match header_names(&rows) {
        Some(names) => {
            check_object_costs(&rows, &names, max_output_bytes)?;
            let objects = rows
                .into_iter()
                .skip(1)
                .map(|row| {
                    let mut object = Map::new();
                    let mut cells = row.into_iter();
                    for column in &names {
                        object.insert(column.clone(), cells.next().unwrap_or(Value::Null));
                    }
                    Value::Object(object)
                })
                .collect();
            (names, objects)
        }
        None => (Vec::new(), rows.into_iter().map(Value::Array).collect()),
    };
    if rows.len() > max_rows {
        return Err(FormatError::LimitExceeded);
    }
    let row_count = rows.len();
    Ok(json!({
        "sheet": name,
        "rows": rows,
        "rowCount": row_count,
        "columns": columns,
    }))
}

#[cfg(test)]
mod tests {
    use super::super::inflate::test_support::{raw_zero_bomb, stored_deflate};
    use super::super::zip::test_support::{TestEntry, build_zip};
    use super::*;

    const LIMITS: ZipLimits = ZipLimits {
        max_entries: 20,
        max_entry_uncompressed_bytes: 100_000,
        max_total_uncompressed_bytes: 500_000,
        max_ratio: 100,
    };

    const OUT: usize = 1_000_000;

    const WORKBOOK: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Summary" sheetId="1" r:id="rId1"/>
    <sheet name="Data" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"#;

    const RELS: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="worksheet" Target="/xl/worksheets/sheet2.xml"/>
</Relationships>"#;

    const SHARED: &str = r#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>sku</t></si>
  <si><t>qty</t></si>
  <si><r><t>Pri</t></r><r><rPr><b/></rPr><t xml:space="preserve">ce &amp; tax</t></r><rPh sb="0" eb="1"><t>IGNORED</t></rPh></si>
  <si><t>A-1</t></si>
</sst>"#;

    const SHEET1: &str = r#"<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>only</t></is></c></row></sheetData></worksheet>"#;

    const SHEET2: &str = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="inlineStr"><is><t>note</t></is></c></row>
    <row r="2"><c r="A2" t="s"><v>3</v></c><c r="C2"><v>19.5</v></c><c r="D2" t="b"><v>1</v></c></row>
    <row r="3"></row>
    <row r="4"><c r="A4" t="str"><f>A2</f><v>calc</v></c><c r="B4"><v>1.2E+1</v></c><c r="D4" t="e"><v>#DIV/0!</v></c></row>
  </sheetData>
</worksheet>"#;

    fn workbook(extra: Vec<TestEntry>) -> Vec<u8> {
        let mut entries = vec![
            TestEntry::stored("[Content_Types].xml", b"<Types/>"),
            TestEntry::stored("xl/workbook.xml", WORKBOOK.as_bytes()),
            TestEntry::stored("xl/_rels/workbook.xml.rels", RELS.as_bytes()),
            TestEntry::stored("xl/sharedStrings.xml", SHARED.as_bytes()),
            TestEntry::stored("xl/worksheets/sheet1.xml", SHEET1.as_bytes()),
        ];
        let mut sheet2 = TestEntry::stored("xl/worksheets/sheet2.xml", SHEET2.as_bytes());
        sheet2.payload = stored_deflate(SHEET2.as_bytes());
        sheet2.method = 8;
        entries.push(sheet2);
        entries.extend(extra);
        build_zip(&entries)
    }

    #[test]
    fn parses_named_sheet_with_shared_strings_and_sparse_cells() {
        let out = xlsx_parse(&workbook(Vec::new()), Some("Data"), &LIMITS, 10, OUT).unwrap();
        assert_eq!(
            out,
            json!({
                "sheet": "Data",
                "columns": ["sku", "qty", "Price & tax", "note"],
                "rowCount": 2,
                "rows": [
                    {"sku": "A-1", "qty": null, "Price & tax": 19.5, "note": true},
                    {"sku": "calc", "qty": 12, "Price & tax": null, "note": "#DIV/0!"}
                ]
            })
        );
    }

    #[test]
    fn defaults_to_first_sheet() {
        let out = xlsx_parse(&workbook(Vec::new()), None, &LIMITS, 10, OUT).unwrap();
        assert_eq!(out["sheet"], json!("Summary"));
        assert_eq!(out["columns"], json!(["only"]));
        assert_eq!(out["rowCount"], json!(0));
    }

    #[test]
    fn enforces_max_rows_and_unknown_sheet() {
        assert_eq!(
            xlsx_parse(&workbook(Vec::new()), Some("Data"), &LIMITS, 1, OUT),
            Err(FormatError::LimitExceeded)
        );
        assert_eq!(
            xlsx_parse(&workbook(Vec::new()), Some("Nope"), &LIMITS, 10, OUT),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn refuses_zip_bombs() {
        let bomb = |declared: u32| TestEntry {
            name: "xl/media/bomb.bin".into(),
            payload: raw_zero_bomb(),
            method: 8,
            crc: 0,
            uncompressed: declared,
            flags: 0,
        };
        assert_eq!(
            xlsx_parse(&workbook(vec![bomb(200_000)]), None, &LIMITS, 10, OUT),
            Err(FormatError::LimitExceeded)
        );
        let mut lying = bomb(2_000);
        lying.name = "xl/sharedStrings.xml".into();
        let entries = vec![
            TestEntry::stored("xl/workbook.xml", WORKBOOK.as_bytes()),
            TestEntry::stored("xl/_rels/workbook.xml.rels", RELS.as_bytes()),
            lying,
            TestEntry::stored("xl/worksheets/sheet1.xml", SHEET1.as_bytes()),
        ];
        assert_eq!(
            xlsx_parse(&build_zip(&entries), None, &LIMITS, 10, OUT),
            Err(FormatError::LimitExceeded)
        );
    }

    #[test]
    fn shared_string_amplification_fails_fast() {
        let big = format!("<sst><si><t>{}</t></si></sst>", "A".repeat(1_000_000));
        let mut sheet = String::from("<worksheet><sheetData><row>");
        for _ in 0..5_000 {
            sheet.push_str("<c t=\"s\"><v>0</v></c>");
        }
        sheet.push_str("</row></sheetData></worksheet>");
        let entries = vec![
            TestEntry::stored("xl/workbook.xml", WORKBOOK.as_bytes()),
            TestEntry::stored("xl/_rels/workbook.xml.rels", RELS.as_bytes()),
            TestEntry::stored("xl/sharedStrings.xml", big.as_bytes()),
            TestEntry::stored("xl/worksheets/sheet1.xml", sheet.as_bytes()),
        ];
        let limits = ZipLimits {
            max_entries: 20,
            max_entry_uncompressed_bytes: 2_000_000,
            max_total_uncompressed_bytes: 4_000_000,
            max_ratio: 100,
        };
        let started = std::time::Instant::now();
        assert_eq!(
            xlsx_parse(&build_zip(&entries), None, &limits, 10, 8 * 1024 * 1024),
            Err(FormatError::LimitExceeded)
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn header_padding_amplification_fails_fast() {
        let mut sheet = String::from("<worksheet><sheetData><row>");
        for index in 0..8_000 {
            sheet.push_str(&format!(
                "<c t=\"inlineStr\"><is><t>h{index:04}</t></is></c>"
            ));
        }
        sheet.push_str("</row>");
        for _ in 0..200 {
            sheet.push_str("<row><c t=\"inlineStr\"><is><t>x</t></is></c></row>");
        }
        sheet.push_str("</sheetData></worksheet>");
        let entries = vec![
            TestEntry::stored("xl/workbook.xml", WORKBOOK.as_bytes()),
            TestEntry::stored("xl/_rels/workbook.xml.rels", RELS.as_bytes()),
            TestEntry::stored("xl/worksheets/sheet1.xml", sheet.as_bytes()),
        ];
        let limits = ZipLimits {
            max_entries: 20,
            max_entry_uncompressed_bytes: 4_000_000,
            max_total_uncompressed_bytes: 8_000_000,
            max_ratio: 100,
        };
        let started = std::time::Instant::now();
        assert_eq!(
            xlsx_parse(&build_zip(&entries), None, &limits, 1_000, 52_428_800),
            Err(FormatError::LimitExceeded)
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    #[test]
    fn ordinary_wide_sheets_fit_the_default_output_budget() {
        let mut sheet = String::from("<worksheet><sheetData><row>");
        for column in 0..12 {
            sheet.push_str(&format!(
                "<c t=\"inlineStr\"><is><t>header{column:04}</t></is></c>"
            ));
        }
        sheet.push_str("</row>");
        for _ in 0..10_000 {
            sheet.push_str("<row>");
            for _ in 0..12 {
                sheet.push_str("<c t=\"inlineStr\"><is><t>v</t></is></c>");
            }
            sheet.push_str("</row>");
        }
        sheet.push_str("</sheetData></worksheet>");
        let entries = vec![
            TestEntry::stored("xl/workbook.xml", WORKBOOK.as_bytes()),
            TestEntry::stored("xl/_rels/workbook.xml.rels", RELS.as_bytes()),
            TestEntry::stored("xl/worksheets/sheet1.xml", sheet.as_bytes()),
        ];
        let limits = ZipLimits {
            max_entries: 20,
            max_entry_uncompressed_bytes: 8_000_000,
            max_total_uncompressed_bytes: 16_000_000,
            max_ratio: 1_000,
        };
        let parsed =
            xlsx_parse(&build_zip(&entries), None, &limits, 20_000, 8 * 1024 * 1024).unwrap();
        assert_eq!(parsed["rowCount"], json!(10_000));
        assert_eq!(parsed["columns"].as_array().unwrap().len(), 12);
    }

    #[test]
    fn rejects_doctype_in_parts_and_unsafe_archives() {
        let entries = vec![
            TestEntry::stored(
                "xl/workbook.xml",
                b"<!DOCTYPE x [<!ENTITY a \"b\">]><workbook/>",
            ),
            TestEntry::stored("xl/_rels/workbook.xml.rels", RELS.as_bytes()),
        ];
        assert_eq!(
            xlsx_parse(&build_zip(&entries), None, &LIMITS, 10, OUT),
            Err(FormatError::Forbidden)
        );
        let traversal = workbook(vec![TestEntry::stored("../../evil.xml", b"x")]);
        assert_eq!(
            xlsx_parse(&traversal, None, &LIMITS, 10, OUT),
            Err(FormatError::Forbidden)
        );
        let mut bad_crc = TestEntry::stored("xl/workbook.xml", WORKBOOK.as_bytes());
        bad_crc.crc ^= 0xFFFF;
        assert_eq!(
            xlsx_parse(&build_zip(&[bad_crc]), None, &LIMITS, 10, OUT),
            Err(FormatError::Malformed)
        );
        assert_eq!(
            xlsx_parse(b"PK\x03\x04 not a zip", None, &LIMITS, 10, OUT),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn parses_cell_references_and_numbers() {
        assert_eq!(column_index("A1"), Ok(0));
        assert_eq!(column_index("Z9"), Ok(25));
        assert_eq!(column_index("AA10"), Ok(26));
        assert_eq!(column_index("XFD1"), Ok(16_383));
        assert_eq!(column_index("XFE1"), Err(FormatError::Malformed));
        assert_eq!(column_index("1A"), Err(FormatError::Malformed));
        assert_eq!(column_index("A"), Err(FormatError::Malformed));
        assert_eq!(number_value("42"), Ok(json!(42)));
        assert_eq!(number_value("3.0"), Ok(json!(3)));
        assert_eq!(number_value("0.25"), Ok(json!(0.25)));
        assert_eq!(number_value("1e400"), Err(FormatError::Malformed));
        assert_eq!(number_value("NaN"), Err(FormatError::Malformed));
    }

    #[test]
    fn falls_back_to_arrays_without_unique_headers() {
        let sheet = r#"<worksheet><sheetData><row><c t="inlineStr"><is><t>a</t></is></c><c t="inlineStr"><is><t>a</t></is></c></row><row><c><v>1</v></c></row></sheetData></worksheet>"#;
        let entries = vec![
            TestEntry::stored("xl/workbook.xml", WORKBOOK.as_bytes()),
            TestEntry::stored("xl/_rels/workbook.xml.rels", RELS.as_bytes()),
            TestEntry::stored("xl/worksheets/sheet1.xml", sheet.as_bytes()),
        ];
        let out = xlsx_parse(&build_zip(&entries), None, &LIMITS, 10, OUT).unwrap();
        assert_eq!(out["columns"], json!([]));
        assert_eq!(out["rows"], json!([["a", "a"], [1]]));
    }
}
