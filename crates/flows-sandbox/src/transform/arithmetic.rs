use super::{ArithmeticOp, binary::Code};
use flows_kernel::canonical::MAX_SAFE_INTEGER;

// Parameter 0 advances through the input. Once parsed we reuse it as the
// output cursor, writing digits backwards into the first 32 bytes.
const CURSOR: u8 = 0;
const END_PTR: u8 = 1;
const NEGATIVE: u8 = 2;
const DIGIT: u8 = 3;
const VALUE: u8 = 4; // i64
const OUTPUT_END: i32 = 32;

const IF: [u8; 2] = [0x04, 0x40];
const LOOP: [u8; 2] = [0x03, 0x40];
const END: u8 = 0x0b;
const BR_IF_LOOP: [u8; 2] = [0x0d, 0];
const LOAD8_U: [u8; 3] = [0x2d, 0, 0];
const STORE8: [u8; 3] = [0x3a, 0, 0];

pub(super) fn emit(code: &mut Code, op: ArithmeticOp, operand: i64) {
    code.locals(2, 1);
    parse_magnitude(code);
    // Both inputs are safe integers. Sums and differences fit in i64, but
    // a product may wrap even before we check its final magnitude.
    if op == ArithmeticOp::Mul && operand != 0 {
        check_magnitude(code, MAX_SAFE_INTEGER / operand.abs());
    }
    negate_if_negative(code);
    code.get(VALUE);
    code.i64(operand);
    code.emit(&[match op {
        ArithmeticOp::Add => 0x7c,
        ArithmeticOp::Sub => 0x7d,
        ArithmeticOp::Mul => 0x7e,
    }]);
    code.tee(VALUE);
    code.i64(0);
    code.emit(&[0x53]); // i64.lt_s
    code.set(NEGATIVE);
    negate_if_negative(code);
    check_magnitude(code, MAX_SAFE_INTEGER);
    write_decimal(code);
}

fn check_magnitude(code: &mut Code, max: i64) {
    code.get(VALUE);
    code.i64(max);
    code.emit(&[0x56]); // i64.gt_u
    code.trap_if();
}

fn negate_if_negative(code: &mut Code) {
    code.get(NEGATIVE);
    code.emit(&IF);
    code.i64(0);
    code.get(VALUE);
    code.emit(&[0x7d]); // i64.sub
    code.set(VALUE);
    code.emit(&[END]);
}

fn parse_magnitude(code: &mut Code) {
    code.get(CURSOR);
    code.get(END_PTR); // initially the byte length
    code.emit(&[0x6a]); // i32.add
    code.set(END_PTR);

    code.get(CURSOR);
    code.get(CURSOR);
    code.emit(&LOAD8_U);
    code.i32(i32::from(b'-'));
    code.emit(&[0x46]); // i32.eq
    code.tee(NEGATIVE);
    code.emit(&[0x6a]); // skip an optional minus sign
    code.tee(CURSOR);
    code.get(END_PTR);
    code.emit(&[0x4f]); // i32.ge_u, no digits
    code.trap_if();

    // Zero must be the entire input, with no sign or leading zeros.
    code.get(CURSOR);
    code.emit(&LOAD8_U);
    code.i32(i32::from(b'0'));
    code.emit(&[0x46]);
    code.emit(&IF);
    code.get(CURSOR);
    code.i32(1);
    code.emit(&[0x6a]);
    code.get(END_PTR);
    code.emit(&[0x47]); // i32.ne
    code.get(NEGATIVE);
    code.emit(&[0x72]); // i32.or
    code.trap_if();
    code.emit(&[END]);

    code.emit(&LOOP);
    code.get(CURSOR);
    code.emit(&LOAD8_U);
    code.i32(i32::from(b'0'));
    code.emit(&[0x6b]); // i32.sub
    code.tee(DIGIT);
    code.i32(9);
    code.emit(&[0x4b]); // i32.gt_u also rejects bytes below '0'
    code.trap_if();

    code.get(VALUE);
    code.i64(10);
    code.emit(&[0x7e]); // i64.mul
    code.get(DIGIT);
    code.emit(&[0xad, 0x7c]); // i64.extend_i32_u, i64.add
    code.set(VALUE);
    check_magnitude(code, MAX_SAFE_INTEGER);

    code.get(CURSOR);
    code.i32(1);
    code.emit(&[0x6a]);
    code.tee(CURSOR);
    code.get(END_PTR);
    code.emit(&[0x49]); // i32.lt_u
    code.emit(&BR_IF_LOOP);
    code.emit(&[END]);
}

fn previous_byte(code: &mut Code) {
    code.get(CURSOR);
    code.i32(1);
    code.emit(&[0x6b]); // i32.sub
    code.tee(CURSOR);
}

fn write_decimal(code: &mut Code) {
    code.i32(OUTPUT_END);
    code.set(CURSOR);
    code.emit(&LOOP);
    previous_byte(code);
    code.get(VALUE);
    code.i64(10);
    code.emit(&[0x82, 0xa7]); // i64.rem_u, i32.wrap_i64
    code.i32(i32::from(b'0'));
    code.emit(&[0x6a]);
    code.emit(&STORE8);
    code.get(VALUE);
    code.i64(10);
    code.emit(&[0x80]); // i64.div_u
    code.tee(VALUE);
    code.emit(&[0x50, 0x45]); // i64.eqz, i32.eqz
    code.emit(&BR_IF_LOOP);
    code.emit(&[END]);

    code.get(NEGATIVE);
    code.emit(&IF);
    previous_byte(code);
    code.i32(i32::from(b'-'));
    code.emit(&STORE8);
    code.emit(&[END]);

    code.get(CURSOR);
    code.emit(&[0xad]); // i64.extend_i32_u
    code.i64(32);
    code.emit(&[0x86]); // i64.shl
    code.i32(OUTPUT_END);
    code.get(CURSOR);
    code.emit(&[0x6b, 0xad, 0x84]); // i32.sub, i64.extend_i32_u, i64.or
}
