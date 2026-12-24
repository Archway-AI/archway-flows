use super::FormatError;

const MAX_BITS: usize = 15;
const MAX_LIT_CODES: usize = 286;
const MAX_DIST_CODES: usize = 30;
const FIXED_LIT_CODES: usize = 288;
const CODE_LENGTH_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];
const LENGTH_BASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];
const LENGTH_EXTRA: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];

fn adler32(bytes: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for chunk in bytes.chunks(5552) {
        for &x in chunk {
            a += u32::from(x);
            b += a;
        }
        a %= 65521;
        b %= 65521;
    }
    (b << 16) | a
}

struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
    buf: u64,
    count: u32,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            buf: 0,
            count: 0,
        }
    }

    fn bits(&mut self, n: u32) -> Result<u32, FormatError> {
        while self.count < n {
            let byte = *self.data.get(self.pos).ok_or(FormatError::Malformed)?;
            self.pos += 1;
            self.buf |= u64::from(byte) << self.count;
            self.count += 8;
        }
        let value = (self.buf & ((1u64 << n) - 1)) as u32;
        self.buf >>= n;
        self.count -= n;
        Ok(value)
    }

    fn align_to_byte(&mut self) {
        self.buf = 0;
        self.count = 0;
    }

    fn take_bytes(&mut self, n: usize) -> Result<&'a [u8], FormatError> {
        let end = self.pos.checked_add(n).ok_or(FormatError::Malformed)?;
        let slice = self.data.get(self.pos..end).ok_or(FormatError::Malformed)?;
        self.pos = end;
        Ok(slice)
    }
}

struct Huffman {
    counts: [u16; MAX_BITS + 1],
    symbols: Vec<u16>,
}

enum Completeness {
    Complete,
    Incomplete,
}

impl Huffman {
    fn build(lengths: &[u8]) -> Result<(Self, Completeness), FormatError> {
        let mut counts = [0u16; MAX_BITS + 1];
        for &len in lengths {
            let slot = counts
                .get_mut(usize::from(len))
                .ok_or(FormatError::Malformed)?;
            *slot += 1;
        }
        let mut left: i32 = 1;
        for &count in counts.iter().skip(1) {
            left <<= 1;
            left -= i32::from(count);
            if left < 0 {
                return Err(FormatError::Malformed);
            }
        }
        let mut offsets = [0u16; MAX_BITS + 2];
        for len in 1..=MAX_BITS {
            offsets[len + 1] = offsets[len] + counts[len];
        }
        let mut symbols = vec![0u16; lengths.len()];
        for (symbol, &len) in lengths.iter().enumerate() {
            if len != 0 {
                let slot = &mut offsets[usize::from(len)];
                let target = symbols
                    .get_mut(usize::from(*slot))
                    .ok_or(FormatError::Malformed)?;
                *target = u16::try_from(symbol).map_err(|_| FormatError::Malformed)?;
                *slot += 1;
            }
        }
        let completeness = if left == 0 {
            Completeness::Complete
        } else {
            Completeness::Incomplete
        };
        Ok((Self { counts, symbols }, completeness))
    }

    fn decode(&self, reader: &mut BitReader<'_>) -> Result<u16, FormatError> {
        let (mut code, mut first, mut index) = (0i32, 0i32, 0i32);
        for &count in self.counts.iter().skip(1) {
            code |= i32::try_from(reader.bits(1)?).map_err(|_| FormatError::Malformed)?;
            let count = i32::from(count);
            if code - count < first {
                let at =
                    usize::try_from(index + (code - first)).map_err(|_| FormatError::Malformed)?;
                return self.symbols.get(at).copied().ok_or(FormatError::Malformed);
            }
            index += count;
            first += count;
            first <<= 1;
            code <<= 1;
        }
        Err(FormatError::Malformed)
    }
}

fn single_code_or_complete(lengths: &[u8], completeness: &Completeness) -> Result<(), FormatError> {
    match completeness {
        Completeness::Complete => Ok(()),
        Completeness::Incomplete => {
            let used: Vec<u8> = lengths.iter().copied().filter(|&l| l != 0).collect();
            if used.len() == 1 && used.first() == Some(&1) {
                Ok(())
            } else {
                Err(FormatError::Malformed)
            }
        }
    }
}

fn push_checked(out: &mut Vec<u8>, byte: u8, max_out: usize) -> Result<(), FormatError> {
    if out.len() >= max_out {
        return Err(FormatError::LimitExceeded);
    }
    out.push(byte);
    Ok(())
}

fn inflate_codes(
    reader: &mut BitReader<'_>,
    out: &mut Vec<u8>,
    max_out: usize,
    lit: &Huffman,
    dist: &Huffman,
) -> Result<(), FormatError> {
    loop {
        let symbol = usize::from(lit.decode(reader)?);
        match symbol {
            0..=255 => push_checked(out, symbol as u8, max_out)?,
            256 => return Ok(()),
            _ => {
                let idx = symbol - 257;
                let base = *LENGTH_BASE.get(idx).ok_or(FormatError::Malformed)?;
                let extra = *LENGTH_EXTRA.get(idx).ok_or(FormatError::Malformed)?;
                let length = usize::from(base) + reader.bits(u32::from(extra))? as usize;
                let dsym = usize::from(dist.decode(reader)?);
                let dbase = *DIST_BASE.get(dsym).ok_or(FormatError::Malformed)?;
                let dextra = *DIST_EXTRA.get(dsym).ok_or(FormatError::Malformed)?;
                let distance = usize::from(dbase) + reader.bits(u32::from(dextra))? as usize;
                if distance > out.len() {
                    return Err(FormatError::Malformed);
                }
                if out.len().saturating_add(length) > max_out {
                    return Err(FormatError::LimitExceeded);
                }
                let start = out.len() - distance;
                for i in 0..length {
                    let byte = *out.get(start + i).ok_or(FormatError::Malformed)?;
                    out.push(byte);
                }
            }
        }
    }
}

fn fixed_tables() -> Result<(Huffman, Huffman), FormatError> {
    let mut lengths = [0u8; FIXED_LIT_CODES];
    for (i, len) in lengths.iter_mut().enumerate() {
        *len = match i {
            0..=143 => 8,
            144..=255 => 9,
            256..=279 => 7,
            _ => 8,
        };
    }
    let (lit, _) = Huffman::build(&lengths)?;
    let (dist, _) = Huffman::build(&[5u8; MAX_DIST_CODES])?;
    Ok((lit, dist))
}

fn dynamic_tables(reader: &mut BitReader<'_>) -> Result<(Huffman, Huffman), FormatError> {
    let nlen = reader.bits(5)? as usize + 257;
    let ndist = reader.bits(5)? as usize + 1;
    let ncode = reader.bits(4)? as usize + 4;
    if nlen > MAX_LIT_CODES || ndist > MAX_DIST_CODES {
        return Err(FormatError::Malformed);
    }
    let mut code_lengths = [0u8; 19];
    for &slot in CODE_LENGTH_ORDER.iter().take(ncode) {
        code_lengths[slot] = reader.bits(3)? as u8;
    }
    let (code_table, completeness) = Huffman::build(&code_lengths)?;
    if !matches!(completeness, Completeness::Complete) {
        return Err(FormatError::Malformed);
    }
    let total = nlen + ndist;
    let mut lengths: Vec<u8> = Vec::with_capacity(total);
    while lengths.len() < total {
        let symbol = code_table.decode(reader)?;
        let (value, repeat) = match symbol {
            0..=15 => (symbol as u8, 1),
            16 => {
                let prev = *lengths.last().ok_or(FormatError::Malformed)?;
                (prev, 3 + reader.bits(2)? as usize)
            }
            17 => (0, 3 + reader.bits(3)? as usize),
            18 => (0, 11 + reader.bits(7)? as usize),
            _ => return Err(FormatError::Malformed),
        };
        if lengths.len() + repeat > total {
            return Err(FormatError::Malformed);
        }
        lengths.extend(std::iter::repeat_n(value, repeat));
    }
    let (lit_lengths, dist_lengths) = lengths.split_at(nlen);
    if lit_lengths.get(256).copied().unwrap_or(0) == 0 {
        return Err(FormatError::Malformed);
    }
    let (lit, lit_complete) = Huffman::build(lit_lengths)?;
    single_code_or_complete(lit_lengths, &lit_complete)?;
    let (dist, dist_complete) = Huffman::build(dist_lengths)?;
    single_code_or_complete(dist_lengths, &dist_complete)?;
    Ok((lit, dist))
}

fn inflate_into(input: &[u8], max_out: usize, out: &mut Vec<u8>) -> Result<usize, FormatError> {
    let mut reader = BitReader::new(input);
    loop {
        let last = reader.bits(1)? == 1;
        match reader.bits(2)? {
            0 => {
                reader.align_to_byte();
                let header = reader.take_bytes(4)?;
                let len = u16::from_le_bytes([header[0], header[1]]);
                let nlen = u16::from_le_bytes([header[2], header[3]]);
                if len != !nlen {
                    return Err(FormatError::Malformed);
                }
                let block = reader.take_bytes(usize::from(len))?;
                if out.len().saturating_add(block.len()) > max_out {
                    return Err(FormatError::LimitExceeded);
                }
                out.extend_from_slice(block);
            }
            1 => {
                let (lit, dist) = fixed_tables()?;
                inflate_codes(&mut reader, out, max_out, &lit, &dist)?;
            }
            2 => {
                let (lit, dist) = dynamic_tables(&mut reader)?;
                inflate_codes(&mut reader, out, max_out, &lit, &dist)?;
            }
            _ => return Err(FormatError::Malformed),
        }
        if last {
            reader.align_to_byte();
            return Ok(reader.pos);
        }
    }
}

fn inflate_with_consumed(input: &[u8], max_out: usize) -> Result<(Vec<u8>, usize), FormatError> {
    let mut out = Vec::with_capacity(max_out.min(input.len().saturating_mul(4)).min(1 << 20));
    let consumed = inflate_into(input, max_out, &mut out)?;
    Ok((out, consumed))
}

pub(crate) fn inflate(input: &[u8], max_out: usize) -> Result<Vec<u8>, FormatError> {
    inflate_with_consumed(input, max_out).map(|(out, _)| out)
}

fn zlib_body(input: &[u8]) -> Result<&[u8], FormatError> {
    let (&cmf, rest) = input.split_first().ok_or(FormatError::Malformed)?;
    let (&flg, body) = rest.split_first().ok_or(FormatError::Malformed)?;
    if cmf & 0x0F != 8 || cmf >> 4 > 7 || (u16::from(cmf) * 256 + u16::from(flg)) % 31 != 0 {
        return Err(FormatError::Malformed);
    }
    if flg & 0x20 != 0 {
        return Err(FormatError::Malformed);
    }
    Ok(body)
}

fn verify_adler(body: &[u8], consumed: usize, out: &[u8]) -> Result<(), FormatError> {
    if let Some(trailer) = body.get(consumed..consumed + 4) {
        let expected = u32::from_be_bytes([trailer[0], trailer[1], trailer[2], trailer[3]]);
        if expected != adler32(out) {
            return Err(FormatError::Malformed);
        }
    }
    Ok(())
}

pub(crate) fn zlib_inflate_charged(
    input: &[u8],
    max_out: usize,
    budget: &mut usize,
) -> Result<Vec<u8>, FormatError> {
    let body = zlib_body(input)?;
    let available = *budget;
    let allowed = max_out.min(available);
    let mut out = Vec::with_capacity(allowed.min(body.len().saturating_mul(4)).min(1 << 20));
    let result = inflate_into(body, allowed, &mut out);
    *budget = available.saturating_sub(out.len());
    match result {
        Ok(consumed) => {
            verify_adler(body, consumed, &out)?;
            Ok(out)
        }
        Err(FormatError::LimitExceeded) if available < max_out => Err(FormatError::BudgetExceeded),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
pub(super) mod test_support {
    use super::adler32;

    pub(crate) fn raw_zero_bomb() -> Vec<u8> {
        let mut out = hex("edc13101000000c2a0f54f6d067fa0");
        out.resize(208, 0);
        out.extend_from_slice(&hex("80d700"));
        out
    }

    pub(crate) fn zlib_zero_bomb() -> Vec<u8> {
        let mut out = vec![0x78, 0xDA];
        out.extend(raw_zero_bomb());
        out.extend_from_slice(&adler32(&vec![0u8; 200_000]).to_be_bytes());
        out
    }

    pub(crate) fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    pub(crate) fn stored_deflate(data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let chunks: Vec<&[u8]> = if data.is_empty() {
            vec![&[]]
        } else {
            data.chunks(65535).collect()
        };
        let last_index = chunks.len() - 1;
        for (i, chunk) in chunks.iter().enumerate() {
            out.push(u8::from(i == last_index));
            let len = chunk.len() as u16;
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&(!len).to_le_bytes());
            out.extend_from_slice(chunk);
        }
        out
    }

    pub(crate) fn stored_zlib(data: &[u8]) -> Vec<u8> {
        let mut out = vec![0x78, 0x01];
        out.extend(stored_deflate(data));
        out.extend_from_slice(&adler32(data).to_be_bytes());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{hex, raw_zero_bomb, stored_deflate, stored_zlib, zlib_zero_bomb};
    use super::*;

    fn zlib_inflate(input: &[u8], max_out: usize) -> Result<Vec<u8>, FormatError> {
        let mut budget = usize::MAX;
        zlib_inflate_charged(input, max_out, &mut budget)
    }

    const FIXED_HELLO: &str = "cb48cdc9c957c8402701";
    const DYNAMIC_FOX: &str = "95d4c90dc2501004d1542602c474b3e6e104586c763e18cce2e821008454f7ba3d7557db3aaedd6e7588655b9ee768ca2b86b1ef4e975b9447ddc6fd1b1c17fd3bd6653388ea479e2c17cbcdf211cbc72c9fb07ccaf219cbe79089b242d784b0096513d226b44d889b5037216f425f415fd1dd425f415f415f415f415f415f415f415f435f435fd36386be86be86be86be86be86befee3fb01";

    fn fox_text() -> Vec<u8> {
        (0..40)
            .map(|i| format!("The quick brown fox {i} jumps over the lazy dog. "))
            .collect::<String>()
            .into_bytes()
    }

    #[test]
    fn adler32_matches_check_value() {
        assert_eq!(adler32(b"Wikipedia"), 0x11E6_0398);
    }

    #[test]
    fn inflates_stored_blocks() {
        let data: Vec<u8> = (0..70_000u32).map(|i| (i % 251) as u8).collect();
        assert_eq!(inflate(&stored_deflate(&data), 70_000).unwrap(), data);
        assert_eq!(inflate(&stored_deflate(b""), 0).unwrap(), b"");
    }

    #[test]
    fn inflates_fixed_huffman_vector() {
        let stream = hex(FIXED_HELLO);
        assert_eq!((stream[0] >> 1) & 3, 1);
        assert_eq!(inflate(&stream, 100).unwrap(), b"hello hello hello hello");
    }

    #[test]
    fn inflates_dynamic_huffman_vector() {
        let stream = hex(DYNAMIC_FOX);
        assert_eq!((stream[0] >> 1) & 3, 2);
        assert_eq!(inflate(&stream, 10_000).unwrap(), fox_text());
    }

    #[test]
    fn output_cap_stops_inflate() {
        assert_eq!(
            inflate(&hex(DYNAMIC_FOX), 100),
            Err(FormatError::LimitExceeded)
        );
        assert_eq!(
            inflate(&hex(FIXED_HELLO), 22),
            Err(FormatError::LimitExceeded)
        );
        assert_eq!(
            inflate(&stored_deflate(b"abcdef"), 5),
            Err(FormatError::LimitExceeded)
        );
    }

    #[test]
    fn bomb_vectors_stop_at_cap() {
        assert_eq!(
            inflate(&raw_zero_bomb(), 200_000).unwrap(),
            vec![0u8; 200_000]
        );
        assert_eq!(
            inflate(&raw_zero_bomb(), 199_999),
            Err(FormatError::LimitExceeded)
        );
        assert_eq!(
            zlib_inflate(&zlib_zero_bomb(), 200_000).unwrap().len(),
            200_000
        );
    }

    #[test]
    fn truncated_input_is_malformed() {
        let stream = hex(DYNAMIC_FOX);
        for cut in [0, 1, 5, stream.len() / 2, stream.len() - 1] {
            assert_eq!(
                inflate(&stream[..cut], 10_000),
                Err(FormatError::Malformed),
                "cut {cut}"
            );
        }
        let stored = stored_deflate(b"abcdef");
        assert_eq!(
            inflate(&stored[..stored.len() - 1], 100),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn distance_beyond_output_is_malformed() {
        let mut bits: Vec<u8> = vec![1, 1, 0];
        bits.extend([0, 0, 0, 0, 0, 0, 1]);
        bits.extend([0, 0, 0, 0, 0]);
        let mut bytes = vec![0u8; bits.len().div_ceil(8)];
        for (i, bit) in bits.iter().enumerate() {
            bytes[i / 8] |= bit << (i % 8);
        }
        assert_eq!(inflate(&bytes, 100), Err(FormatError::Malformed));
    }

    #[test]
    fn invalid_block_type_and_bad_stored_length_are_malformed() {
        assert_eq!(inflate(&[0x07], 100), Err(FormatError::Malformed));
        assert_eq!(
            inflate(&[0x01, 0x03, 0x00, 0x00, 0x00, b'a', b'b', b'c'], 100),
            Err(FormatError::Malformed)
        );
    }

    #[test]
    fn zlib_wrapper_checks_header_and_adler() {
        assert_eq!(
            zlib_inflate(&stored_zlib(b"payload"), 100).unwrap(),
            b"payload"
        );
        let mut bad = stored_zlib(b"payload");
        let last = bad.len() - 1;
        bad[last] ^= 0xFF;
        assert_eq!(zlib_inflate(&bad, 100), Err(FormatError::Malformed));
        assert_eq!(
            zlib_inflate(&[0x78, 0x02], 100),
            Err(FormatError::Malformed)
        );
        assert_eq!(zlib_inflate(&[0x78], 100), Err(FormatError::Malformed));
    }
}
