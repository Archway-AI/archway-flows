//! Pinned Unicode 16.0.0 ECMAScript `'u'`-flag regex allowlist and normalizer.
//!
//! Keeps Rust/WASM (`regex-syntax 0.8.12`, Unicode 16.0.0) and TypeScript
//! (`packages/config/src/form-schema.ts` + `unicode16-properties.ts`) 100% aligned
//! on escapes, character classes, groups, and Unicode property names/values.

use std::collections::BTreeSet;

/// Exact 25-code-point ECMAScript WhiteSpace | LineTerminator set (excludes U+0085 NEL).
const JS_WHITESPACE_CLASS: &str = r"[\t\n\x0B\x0C\r \u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]";
const JS_NON_WHITESPACE_CLASS: &str = r"[^\t\n\x0B\x0C\r \u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]";

/// Exact ECMAScript `String.prototype.trim()` whitespace predicate (25 code points:
/// includes U+FEFF BOM, excludes U+0085 NEL).
pub fn is_ecma_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{000B}' | '\u{000C}' | '\r' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// Trims leading and trailing ECMAScript WhiteSpace | LineTerminator code points.
pub fn trim_ecma_whitespace(s: &str) -> &str {
    s.trim_matches(is_ecma_whitespace)
}

fn is_ecma_general_category(name: &str) -> bool {
    matches!(
        name,
        "L" | "Letter"
            | "LC"
            | "Cased_Letter"
            | "Lu"
            | "Uppercase_Letter"
            | "Ll"
            | "Lowercase_Letter"
            | "Lt"
            | "Titlecase_Letter"
            | "Lm"
            | "Modifier_Letter"
            | "Lo"
            | "Other_Letter"
            | "M"
            | "Mark"
            | "Combining_Mark"
            | "Mn"
            | "Nonspacing_Mark"
            | "Mc"
            | "Spacing_Mark"
            | "Me"
            | "Enclosing_Mark"
            | "N"
            | "Number"
            | "Nd"
            | "Decimal_Number"
            | "digit"
            | "Nl"
            | "Letter_Number"
            | "No"
            | "Other_Number"
            | "P"
            | "Punctuation"
            | "punct"
            | "Pc"
            | "Connector_Punctuation"
            | "Pd"
            | "Dash_Punctuation"
            | "Ps"
            | "Open_Punctuation"
            | "Pe"
            | "Close_Punctuation"
            | "Pi"
            | "Initial_Punctuation"
            | "Pf"
            | "Final_Punctuation"
            | "Po"
            | "Other_Punctuation"
            | "S"
            | "Symbol"
            | "Sm"
            | "Math_Symbol"
            | "Sc"
            | "Currency_Symbol"
            | "Sk"
            | "Modifier_Symbol"
            | "So"
            | "Other_Symbol"
            | "Z"
            | "Separator"
            | "Zs"
            | "Space_Separator"
            | "Zl"
            | "Line_Separator"
            | "Zp"
            | "Paragraph_Separator"
            | "C"
            | "Other"
            | "Cc"
            | "Control"
            | "cntrl"
            | "Cf"
            | "Format"
            | "Co"
            | "Private_Use"
            | "Cn"
            | "Unassigned"
    )
}

fn is_ecma_binary_property(name: &str) -> bool {
    matches!(
        name,
        "ASCII"
            | "ASCII_Hex_Digit"
            | "AHex"
            | "Alphabetic"
            | "Alpha"
            | "Any"
            | "Assigned"
            | "Bidi_Control"
            | "Bidi_C"
            | "Bidi_Mirrored"
            | "Bidi_M"
            | "Case_Ignorable"
            | "CI"
            | "Cased"
            | "Changes_When_Casefolded"
            | "CWCF"
            | "Changes_When_Casemapped"
            | "CWCM"
            | "Changes_When_Lowercased"
            | "CWL"
            | "Changes_When_Titlecased"
            | "CWT"
            | "Changes_When_Uppercased"
            | "CWU"
            | "Dash"
            | "Default_Ignorable_Code_Point"
            | "DI"
            | "Deprecated"
            | "Dep"
            | "Diacritic"
            | "Dia"
            | "Emoji"
            | "Emoji_Component"
            | "EComp"
            | "Emoji_Modifier"
            | "EMod"
            | "Emoji_Modifier_Base"
            | "EBase"
            | "Emoji_Presentation"
            | "EPres"
            | "Extended_Pictographic"
            | "ExtPict"
            | "Extender"
            | "Ext"
            | "Grapheme_Base"
            | "Gr_Base"
            | "Grapheme_Extend"
            | "Gr_Ext"
            | "Hex_Digit"
            | "Hex"
            | "IDS_Binary_Operator"
            | "IDSB"
            | "IDS_Trinary_Operator"
            | "IDST"
            | "ID_Continue"
            | "IDC"
            | "ID_Start"
            | "IDS"
            | "Ideographic"
            | "Ideo"
            | "Join_Control"
            | "Join_C"
            | "Logical_Order_Exception"
            | "LOE"
            | "Lowercase"
            | "Lower"
            | "Math"
            | "Noncharacter_Code_Point"
            | "NChar"
            | "Pattern_Syntax"
            | "Pat_Syn"
            | "Pattern_White_Space"
            | "Pat_WS"
            | "Quotation_Mark"
            | "QMark"
            | "Radical"
            | "Regional_Indicator"
            | "RI"
            | "Sentence_Terminal"
            | "STerm"
            | "Soft_Dotted"
            | "SD"
            | "Terminal_Punctuation"
            | "Term"
            | "Unified_Ideograph"
            | "UIdeo"
            | "Uppercase"
            | "Upper"
            | "Variation_Selector"
            | "VS"
            | "White_Space"
            | "WSpace"
            | "space"
            | "XID_Continue"
            | "XIDC"
            | "XID_Start"
            | "XIDS"
    )
}

fn is_ecma_script_value(name: &str) -> bool {
    matches!(
        name,
        "Adlam"
            | "Adlm"
            | "Aghb"
            | "Ahom"
            | "Anatolian_Hieroglyphs"
            | "Arab"
            | "Arabic"
            | "Armenian"
            | "Armi"
            | "Armn"
            | "Avestan"
            | "Avst"
            | "Bali"
            | "Balinese"
            | "Bamu"
            | "Bamum"
            | "Bass"
            | "Bassa_Vah"
            | "Batak"
            | "Batk"
            | "Beng"
            | "Bengali"
            | "Bhaiksuki"
            | "Bhks"
            | "Bopo"
            | "Bopomofo"
            | "Brah"
            | "Brahmi"
            | "Brai"
            | "Braille"
            | "Bugi"
            | "Buginese"
            | "Buhd"
            | "Buhid"
            | "Cakm"
            | "Canadian_Aboriginal"
            | "Cans"
            | "Cari"
            | "Carian"
            | "Caucasian_Albanian"
            | "Chakma"
            | "Cham"
            | "Cher"
            | "Cherokee"
            | "Chorasmian"
            | "Chrs"
            | "Common"
            | "Copt"
            | "Coptic"
            | "Cpmn"
            | "Cprt"
            | "Cuneiform"
            | "Cypriot"
            | "Cypro_Minoan"
            | "Cyrillic"
            | "Cyrl"
            | "Deseret"
            | "Deva"
            | "Devanagari"
            | "Diak"
            | "Dives_Akuru"
            | "Dogr"
            | "Dogra"
            | "Dsrt"
            | "Dupl"
            | "Duployan"
            | "Egyp"
            | "Egyptian_Hieroglyphs"
            | "Elba"
            | "Elbasan"
            | "Elym"
            | "Elymaic"
            | "Ethi"
            | "Ethiopic"
            | "Gara"
            | "Garay"
            | "Geor"
            | "Georgian"
            | "Glag"
            | "Glagolitic"
            | "Gong"
            | "Gonm"
            | "Goth"
            | "Gothic"
            | "Gran"
            | "Grantha"
            | "Greek"
            | "Grek"
            | "Gujarati"
            | "Gujr"
            | "Gukh"
            | "Gunjala_Gondi"
            | "Gurmukhi"
            | "Guru"
            | "Gurung_Khema"
            | "Han"
            | "Hang"
            | "Hangul"
            | "Hani"
            | "Hanifi_Rohingya"
            | "Hano"
            | "Hanunoo"
            | "Hatr"
            | "Hatran"
            | "Hebr"
            | "Hebrew"
            | "Hira"
            | "Hiragana"
            | "Hluw"
            | "Hmng"
            | "Hmnp"
            | "Hung"
            | "Imperial_Aramaic"
            | "Inherited"
            | "Inscriptional_Pahlavi"
            | "Inscriptional_Parthian"
            | "Ital"
            | "Java"
            | "Javanese"
            | "Kaithi"
            | "Kali"
            | "Kana"
            | "Kannada"
            | "Katakana"
            | "Kawi"
            | "Kayah_Li"
            | "Khar"
            | "Kharoshthi"
            | "Khitan_Small_Script"
            | "Khmer"
            | "Khmr"
            | "Khoj"
            | "Khojki"
            | "Khudawadi"
            | "Kirat_Rai"
            | "Kits"
            | "Knda"
            | "Krai"
            | "Kthi"
            | "Lana"
            | "Lao"
            | "Laoo"
            | "Latin"
            | "Latn"
            | "Lepc"
            | "Lepcha"
            | "Limb"
            | "Limbu"
            | "Lina"
            | "Linb"
            | "Linear_A"
            | "Linear_B"
            | "Lisu"
            | "Lyci"
            | "Lycian"
            | "Lydi"
            | "Lydian"
            | "Mahajani"
            | "Mahj"
            | "Maka"
            | "Makasar"
            | "Malayalam"
            | "Mand"
            | "Mandaic"
            | "Mani"
            | "Manichaean"
            | "Marc"
            | "Marchen"
            | "Masaram_Gondi"
            | "Medefaidrin"
            | "Medf"
            | "Meetei_Mayek"
            | "Mend"
            | "Mende_Kikakui"
            | "Merc"
            | "Mero"
            | "Meroitic_Cursive"
            | "Meroitic_Hieroglyphs"
            | "Miao"
            | "Mlym"
            | "Modi"
            | "Mong"
            | "Mongolian"
            | "Mro"
            | "Mroo"
            | "Mtei"
            | "Mult"
            | "Multani"
            | "Myanmar"
            | "Mymr"
            | "Nabataean"
            | "Nag_Mundari"
            | "Nagm"
            | "Nand"
            | "Nandinagari"
            | "Narb"
            | "Nbat"
            | "New_Tai_Lue"
            | "Newa"
            | "Nko"
            | "Nkoo"
            | "Nshu"
            | "Nushu"
            | "Nyiakeng_Puachue_Hmong"
            | "Ogam"
            | "Ogham"
            | "Ol_Chiki"
            | "Ol_Onal"
            | "Olck"
            | "Old_Hungarian"
            | "Old_Italic"
            | "Old_North_Arabian"
            | "Old_Permic"
            | "Old_Persian"
            | "Old_Sogdian"
            | "Old_South_Arabian"
            | "Old_Turkic"
            | "Old_Uyghur"
            | "Onao"
            | "Oriya"
            | "Orkh"
            | "Orya"
            | "Osage"
            | "Osge"
            | "Osma"
            | "Osmanya"
            | "Ougr"
            | "Pahawh_Hmong"
            | "Palm"
            | "Palmyrene"
            | "Pau_Cin_Hau"
            | "Pauc"
            | "Perm"
            | "Phag"
            | "Phags_Pa"
            | "Phli"
            | "Phlp"
            | "Phnx"
            | "Phoenician"
            | "Plrd"
            | "Prti"
            | "Psalter_Pahlavi"
            | "Qaac"
            | "Qaai"
            | "Rejang"
            | "Rjng"
            | "Rohg"
            | "Runic"
            | "Runr"
            | "Samaritan"
            | "Samr"
            | "Sarb"
            | "Saur"
            | "Saurashtra"
            | "Sgnw"
            | "Sharada"
            | "Shavian"
            | "Shaw"
            | "Shrd"
            | "Sidd"
            | "Siddham"
            | "SignWriting"
            | "Sind"
            | "Sinh"
            | "Sinhala"
            | "Sogd"
            | "Sogdian"
            | "Sogo"
            | "Sora"
            | "Sora_Sompeng"
            | "Soyo"
            | "Soyombo"
            | "Sund"
            | "Sundanese"
            | "Sunu"
            | "Sunuwar"
            | "Sylo"
            | "Syloti_Nagri"
            | "Syrc"
            | "Syriac"
            | "Tagalog"
            | "Tagb"
            | "Tagbanwa"
            | "Tai_Le"
            | "Tai_Tham"
            | "Tai_Viet"
            | "Takr"
            | "Takri"
            | "Tale"
            | "Talu"
            | "Tamil"
            | "Taml"
            | "Tang"
            | "Tangsa"
            | "Tangut"
            | "Tavt"
            | "Telu"
            | "Telugu"
            | "Tfng"
            | "Tglg"
            | "Thaa"
            | "Thaana"
            | "Thai"
            | "Tibetan"
            | "Tibt"
            | "Tifinagh"
            | "Tirh"
            | "Tirhuta"
            | "Tnsa"
            | "Todhri"
            | "Todr"
            | "Toto"
            | "Tulu_Tigalari"
            | "Tutg"
            | "Ugar"
            | "Ugaritic"
            | "Vai"
            | "Vaii"
            | "Vith"
            | "Vithkuqi"
            | "Wancho"
            | "Wara"
            | "Warang_Citi"
            | "Wcho"
            | "Xpeo"
            | "Xsux"
            | "Yezi"
            | "Yezidi"
            | "Yi"
            | "Yiii"
            | "Zanabazar_Square"
            | "Zanb"
            | "Zinh"
            | "Zyyy"
    )
}

fn push_ecma_unicode_property(
    kind: char,
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    out: &mut String,
) -> Result<(), ()> {
    if chars.next() != Some('{') {
        return Err(());
    }
    let mut spec = String::new();
    let mut closed = false;
    for ch in chars.by_ref() {
        if ch == '}' {
            closed = true;
            break;
        }
        if !ch.is_ascii_alphanumeric() && ch != '_' && ch != '=' {
            return Err(());
        }
        spec.push(ch);
    }
    if !closed || spec.is_empty() {
        return Err(());
    }
    if let Some((prop, value)) = spec.split_once('=') {
        if value.is_empty() || value.contains('=') {
            return Err(());
        }
        match prop {
            "General_Category" | "gc" => {
                if !is_ecma_general_category(value) {
                    return Err(());
                }
            }
            "Script" | "sc" | "Script_Extensions" | "scx" => {
                if !is_ecma_script_value(value) {
                    return Err(());
                }
            }
            _ => return Err(()),
        }
    } else if !is_ecma_general_category(&spec) && !is_ecma_binary_property(&spec) {
        return Err(());
    }
    out.push('\\');
    out.push(kind);
    out.push('{');
    out.push_str(&spec);
    out.push('}');
    Ok(())
}

fn parse_fixed_hex(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    count: usize,
) -> Result<u32, ()> {
    let mut value = 0u32;
    for _ in 0..count {
        let Some(ch) = chars.next() else {
            return Err(());
        };
        let digit = ch.to_digit(16).ok_or(())?;
        value = (value << 4) | digit;
    }
    Ok(value)
}

fn parse_braced_hex(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Result<u32, ()> {
    if chars.next() != Some('{') {
        return Err(());
    }
    let mut saw_digit = false;
    let mut value = 0u32;
    let mut overflow = false;
    for ch in chars.by_ref() {
        if ch == '}' {
            if !saw_digit || overflow || value > 0x10_FFFF {
                return Err(());
            }
            return Ok(value);
        }
        let digit = ch.to_digit(16).ok_or(())?;
        saw_digit = true;
        if value > 0x10_FFFF {
            overflow = true;
        } else {
            value = (value << 4) | digit;
        }
    }
    Err(())
}

fn push_unicode_escape(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    out: &mut String,
) -> Result<(), ()> {
    if chars.peek() == Some(&'{') {
        let cp = parse_braced_hex(chars)?;
        if (0xD800..=0xDFFF).contains(&cp) {
            return Err(());
        }
        out.push_str(&format!("\\u{{{cp:X}}}"));
        return Ok(());
    }
    let first = parse_fixed_hex(chars, 4)?;
    if (0xD800..=0xDBFF).contains(&first) {
        if chars.next() != Some('\\') || chars.next() != Some('u') {
            return Err(());
        }
        let second = parse_fixed_hex(chars, 4)?;
        if !(0xDC00..=0xDFFF).contains(&second) {
            return Err(());
        }
        let cp = 0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00);
        out.push_str(&format!("\\u{{{cp:X}}}"));
        return Ok(());
    }
    if (0xDC00..=0xDFFF).contains(&first) {
        return Err(());
    }
    out.push_str(&format!("\\u{{{first:X}}}"));
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ClassRangeState {
    Start,
    SingleChar,
    ClassEscape,
    RangeHyphen,
}

fn is_syntax_char(c: char) -> bool {
    matches!(
        c,
        '^' | '$' | '\\' | '.' | '*' | '+' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '|' | '/'
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EscapeKind {
    SingleChar,
    ClassEscape,
    Assertion,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PatternTokenState {
    None,
    QuantifiableAtom,
    Assertion,
    QuantifiedAtom,
    LazyQuantifiedAtom,
}

fn push_ecma_escape(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    in_class: bool,
    out: &mut String,
) -> Result<EscapeKind, ()> {
    let Some(next) = chars.next() else {
        return Err(());
    };
    match next {
        'd' => {
            out.push_str("[0-9]");
            Ok(EscapeKind::ClassEscape)
        }
        'D' => {
            out.push_str("[^0-9]");
            Ok(EscapeKind::ClassEscape)
        }
        'w' => {
            out.push_str("[A-Za-z0-9_]");
            Ok(EscapeKind::ClassEscape)
        }
        'W' => {
            out.push_str("[^A-Za-z0-9_]");
            Ok(EscapeKind::ClassEscape)
        }
        's' => {
            out.push_str(JS_WHITESPACE_CLASS);
            Ok(EscapeKind::ClassEscape)
        }
        'S' => {
            out.push_str(JS_NON_WHITESPACE_CLASS);
            Ok(EscapeKind::ClassEscape)
        }
        'p' | 'P' => {
            push_ecma_unicode_property(next, chars, out)?;
            Ok(EscapeKind::ClassEscape)
        }
        '0' => {
            if chars.peek().is_some_and(char::is_ascii_digit) {
                return Err(());
            }
            out.push_str(r"\x00");
            Ok(EscapeKind::SingleChar)
        }
        'c' => {
            let Some(ctrl) = chars.next() else {
                return Err(());
            };
            if !ctrl.is_ascii_alphabetic() {
                return Err(());
            }
            let byte = (ctrl as u8) & 0x1F;
            out.push_str(&format!("\\x{byte:02X}"));
            Ok(EscapeKind::SingleChar)
        }
        'x' => {
            let byte = parse_fixed_hex(chars, 2)?;
            out.push_str(&format!("\\x{byte:02X}"));
            Ok(EscapeKind::SingleChar)
        }
        'u' => {
            push_unicode_escape(chars, out)?;
            Ok(EscapeKind::SingleChar)
        }
        'f' | 'n' | 'r' | 't' | 'v' => {
            out.push('\\');
            out.push(next);
            Ok(EscapeKind::SingleChar)
        }
        'b' => {
            if in_class {
                out.push_str(r"\x08");
                Ok(EscapeKind::SingleChar)
            } else {
                out.push_str(r"(?-u:\b)");
                Ok(EscapeKind::Assertion)
            }
        }
        'B' => {
            if in_class {
                return Err(());
            }
            out.push_str(r"(?-u:\B)");
            Ok(EscapeKind::Assertion)
        }
        '-' if in_class => {
            out.push_str(r"\-");
            Ok(EscapeKind::SingleChar)
        }
        c if is_syntax_char(c) => {
            out.push('\\');
            out.push(c);
            Ok(EscapeKind::SingleChar)
        }
        _ => Err(()),
    }
}

/// Normalizes a safe ECMAScript `'u'`-flag schema regex to equivalent Rust `regex` syntax:
/// - Exact ECMAScript `'u'` escape whitelist (supports `\cA`-`\cZ`/`\ca`-`\cz`, `\xHH`, `\uHHHH`,
///   `\u{H+}`, `[\b]` = `\x08`; rejects Rust-only escapes such as `\A`, `\z`, `\Z`, `\G`, `\Q`,
///   `\E`, `\x{...}`, and non-syntax escapes like `\-` outside `[...]`)
/// - `\d`/`\D`/`\w`/`\W` stay ASCII (`[0-9]`, `[A-Za-z0-9_]`), matching JS RegExp `'u'` mode
/// - `\s`/`\S` expand to the exact 25-code-point ECMAScript WhiteSpace | LineTerminator class
/// - `\p{...}`/`\P{...}` enforce exact pinned Unicode 16.0.0 ECMAScript property & script names
/// - `.` excludes `\r`, `\u2028`, and `\u2029` in addition to `\n`
/// - `\b`/`\B` outside classes use ASCII word boundaries
/// - Character classes escape Rust set-operator tokens (`[`, `&`, `~`, leading/trailing/repeated `-`)
///   and reject invalid JS `'u'` ranges (`[\d-a]`, `[a-\d]`) and empty classes (`[]`, `[^]`)
/// - Only `(?:...)` and `(?<name>...)` (ASCII identifier, unique) are allowed for `(?...)` groups
/// - Lone `]`, `}`, and non-quantifier `{` outside character classes are rejected
pub(super) fn normalize_js_unicode_pattern(pattern: &str) -> Result<String, ()> {
    let mut out = String::with_capacity(pattern.len().saturating_mul(2));
    let mut chars = pattern.chars().peekable();
    let mut in_class = false;
    let mut class_start = false;
    let mut saw_caret = false;
    let mut class_has_atom = false;
    let mut range_state = ClassRangeState::Start;
    let mut seen_group_names: BTreeSet<String> = BTreeSet::new();
    let mut token_state = PatternTokenState::None;
    let mut paren_depth: usize = 0;

    while let Some(c) = chars.next() {
        if in_class {
            if c == '\\' {
                let mut esc_buf = String::new();
                let esc_kind = push_ecma_escape(&mut chars, true, &mut esc_buf)?;
                let is_class_esc = esc_kind == EscapeKind::ClassEscape;
                if range_state == ClassRangeState::RangeHyphen {
                    if is_class_esc {
                        return Err(());
                    }
                    range_state = ClassRangeState::Start;
                } else {
                    range_state = if is_class_esc {
                        ClassRangeState::ClassEscape
                    } else {
                        ClassRangeState::SingleChar
                    };
                }
                out.push_str(&esc_buf);
                class_start = false;
                class_has_atom = true;
                continue;
            }
            if c == ']' {
                if !class_has_atom {
                    return Err(());
                }
                in_class = false;
                class_start = false;
                saw_caret = false;
                class_has_atom = false;
                range_state = ClassRangeState::Start;
                out.push(']');
                token_state = PatternTokenState::QuantifiableAtom;
                continue;
            }
            if c == '^' && class_start && !saw_caret {
                saw_caret = true;
                out.push('^');
                continue;
            }
            if c == '-' {
                match range_state {
                    ClassRangeState::Start => {
                        out.push_str(r"\-");
                        range_state = ClassRangeState::SingleChar;
                    }
                    ClassRangeState::SingleChar => {
                        if chars.peek() == Some(&']') {
                            out.push_str(r"\-");
                            range_state = ClassRangeState::Start;
                        } else {
                            out.push('-');
                            range_state = ClassRangeState::RangeHyphen;
                        }
                    }
                    ClassRangeState::ClassEscape => {
                        if chars.peek() == Some(&']') {
                            out.push_str(r"\-");
                            range_state = ClassRangeState::Start;
                        } else {
                            return Err(());
                        }
                    }
                    ClassRangeState::RangeHyphen => {
                        out.push_str(r"\-");
                        range_state = ClassRangeState::Start;
                    }
                }
                class_start = false;
                class_has_atom = true;
                continue;
            }
            match c {
                '[' => out.push_str(r"\["),
                '&' => out.push_str(r"\&"),
                '~' => out.push_str(r"\~"),
                _ => out.push(c),
            }
            range_state = if range_state == ClassRangeState::RangeHyphen {
                ClassRangeState::Start
            } else {
                ClassRangeState::SingleChar
            };
            class_start = false;
            class_has_atom = true;
            continue;
        }

        match c {
            '\\' => {
                let kind = push_ecma_escape(&mut chars, false, &mut out)?;
                token_state = if kind == EscapeKind::Assertion {
                    PatternTokenState::Assertion
                } else {
                    PatternTokenState::QuantifiableAtom
                };
            }
            '[' => {
                in_class = true;
                class_start = true;
                saw_caret = false;
                class_has_atom = false;
                range_state = ClassRangeState::Start;
                out.push('[');
            }
            ']' | '}' => return Err(()),
            '^' | '$' => {
                out.push(c);
                token_state = PatternTokenState::Assertion;
            }
            '|' => {
                out.push('|');
                token_state = PatternTokenState::None;
            }
            '*' | '+' => {
                if token_state != PatternTokenState::QuantifiableAtom {
                    return Err(());
                }
                out.push(c);
                token_state = PatternTokenState::QuantifiedAtom;
            }
            '?' => match token_state {
                PatternTokenState::QuantifiableAtom => {
                    out.push('?');
                    token_state = PatternTokenState::QuantifiedAtom;
                }
                PatternTokenState::QuantifiedAtom => {
                    out.push('?');
                    token_state = PatternTokenState::LazyQuantifiedAtom;
                }
                PatternTokenState::None
                | PatternTokenState::Assertion
                | PatternTokenState::LazyQuantifiedAtom => return Err(()),
            },
            '{' => {
                if token_state != PatternTokenState::QuantifiableAtom {
                    return Err(());
                }
                let mut inner = String::new();
                let mut closed = false;
                for ch in chars.by_ref() {
                    if ch == '}' {
                        closed = true;
                        break;
                    }
                    if !ch.is_ascii_digit() && ch != ',' {
                        return Err(());
                    }
                    inner.push(ch);
                }
                if !closed || inner.is_empty() {
                    return Err(());
                }
                if let Some((lo, hi)) = inner.split_once(',') {
                    if lo.is_empty() || hi.contains(',') {
                        return Err(());
                    }
                    if !hi.is_empty() && super::dec_gt(lo, hi) {
                        return Err(());
                    }
                }
                out.push('{');
                out.push_str(&inner);
                out.push('}');
                token_state = PatternTokenState::QuantifiedAtom;
            }
            '.' => {
                out.push_str(r"[^\n\r\u{2028}\u{2029}]");
                token_state = PatternTokenState::QuantifiableAtom;
            }
            '(' => {
                paren_depth += 1;
                out.push('(');
                if chars.peek() == Some(&'?') {
                    chars.next();
                    match chars.next() {
                        Some(':') => out.push_str("?:"),
                        Some('<') => {
                            let mut name = String::new();
                            let mut closed = false;
                            for ch in chars.by_ref() {
                                if ch == '>' {
                                    closed = true;
                                    break;
                                }
                                name.push(ch);
                            }
                            let valid_name = closed
                                && !name.is_empty()
                                && name.chars().next().is_some_and(|first| {
                                    first.is_ascii_alphabetic() || first == '_'
                                })
                                && name
                                    .chars()
                                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '_');
                            if !valid_name || !seen_group_names.insert(name.clone()) {
                                return Err(());
                            }
                            out.push_str("?<");
                            out.push_str(&name);
                            out.push('>');
                        }
                        _ => return Err(()),
                    }
                }
                token_state = PatternTokenState::None;
            }
            ')' => {
                if paren_depth == 0 {
                    return Err(());
                }
                paren_depth -= 1;
                out.push(')');
                token_state = PatternTokenState::QuantifiableAtom;
            }
            _ => {
                out.push(c);
                token_state = PatternTokenState::QuantifiableAtom;
            }
        }
    }
    if in_class || paren_depth != 0 {
        return Err(());
    }
    Ok(out)
}
