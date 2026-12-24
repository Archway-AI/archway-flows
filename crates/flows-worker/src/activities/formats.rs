mod csv;
pub(crate) mod inflate;
mod pdf;
mod xlsx;
mod xml;
mod zip;

pub(crate) use csv::{CsvGenerateOptions, CsvHeaders, CsvParseOptions, csv_generate, csv_parse};
pub(crate) use pdf::{PdfLimits, pdf_extract_text};
pub(crate) use xlsx::xlsx_parse;
pub(crate) use xml::{XmlLimits, xml_parse};
pub(crate) use zip::ZipLimits;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FormatError {
    Malformed,
    LimitExceeded,
    Forbidden,
    BudgetExceeded,
}

impl FormatError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Malformed => "FILE_MALFORMED",
            Self::LimitExceeded => "FILE_LIMIT_EXCEEDED",
            Self::Forbidden => "FILE_FORBIDDEN_CONSTRUCT",
            Self::BudgetExceeded => "FILE_PARSE_BUDGET_EXCEEDED",
        }
    }
}

const CRC_TABLE: [u32; 256] = crc_table();

const fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        table[i] = c;
        i += 1;
    }
    table
}

pub(crate) fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in bytes {
        crc = CRC_TABLE[((crc ^ u32::from(b)) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::{FormatError, crc32};

    #[test]
    fn crc32_matches_check_value() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(crc32(b""), 0);
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(FormatError::Malformed.code(), "FILE_MALFORMED");
        assert_eq!(FormatError::LimitExceeded.code(), "FILE_LIMIT_EXCEEDED");
        assert_eq!(FormatError::Forbidden.code(), "FILE_FORBIDDEN_CONSTRUCT");
        assert_eq!(
            FormatError::BudgetExceeded.code(),
            "FILE_PARSE_BUDGET_EXCEEDED"
        );
    }
}
