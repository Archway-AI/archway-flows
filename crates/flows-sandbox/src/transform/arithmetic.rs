use super::{ArithmeticOp, binary::Code};
use flows_kernel::canonical::MAX_SAFE_INTEGER;

const CURSOR: u8 = 0;
const END_PTR: u8 = 1;
const NEGATIVE: u8 = 2;
const DIGIT: u8 = 3;
const VALUE: u8 = 4;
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
    code.emit(&[0x53]);
    code.set(NEGATIVE);
    negate_if_negative(code);
    check_magnitude(code, MAX_SAFE_INTEGER);
    write_decimal(code);
}

fn check_magnitude(code: &mut Code, max: i64) {
    code.get(VALUE);
    code.i64(max);
    code.emit(&[0x56]);
    code.trap_if();
}

fn negate_if_negative(code: &mut Code) {
    code.get(NEGATIVE);
    code.emit(&IF);
    code.i64(0);
    code.get(VALUE);
    code.emit(&[0x7d]);
    code.set(VALUE);
    code.emit(&[END]);
}

fn parse_magnitude(code: &mut Code) {
    code.get(CURSOR);
    code.get(END_PTR);
    code.emit(&[0x6a]);
    code.set(END_PTR);

    code.get(CURSOR);
    code.get(CURSOR);
    code.emit(&LOAD8_U);
    code.i32(i32::from(b'-'));
    code.emit(&[0x46]);
    code.tee(NEGATIVE);
    code.emit(&[0x6a]);
    code.tee(CURSOR);
    code.get(END_PTR);
    code.emit(&[0x4f]);
    code.trap_if();

    code.get(CURSOR);
    code.emit(&LOAD8_U);
    code.i32(i32::from(b'0'));
    code.emit(&[0x46]);
    code.emit(&IF);
    code.get(CURSOR);
    code.i32(1);
    code.emit(&[0x6a]);
    code.get(END_PTR);
    code.emit(&[0x47]);
    code.get(NEGATIVE);
    code.emit(&[0x72]);
    code.trap_if();
    code.emit(&[END]);

    code.emit(&LOOP);
    code.get(CURSOR);
    code.emit(&LOAD8_U);
    code.i32(i32::from(b'0'));
    code.emit(&[0x6b]);
    code.tee(DIGIT);
    code.i32(9);
    code.emit(&[0x4b]);
    code.trap_if();

    code.get(VALUE);
    code.i64(10);
    code.emit(&[0x7e]);
    code.get(DIGIT);
    code.emit(&[0xad, 0x7c]);
    code.set(VALUE);
    check_magnitude(code, MAX_SAFE_INTEGER);

    code.get(CURSOR);
    code.i32(1);
    code.emit(&[0x6a]);
    code.tee(CURSOR);
    code.get(END_PTR);
    code.emit(&[0x49]);
    code.emit(&BR_IF_LOOP);
    code.emit(&[END]);
}

fn previous_byte(code: &mut Code) {
    code.get(CURSOR);
    code.i32(1);
    code.emit(&[0x6b]);
    code.tee(CURSOR);
}

fn write_decimal(code: &mut Code) {
    code.i32(OUTPUT_END);
    code.set(CURSOR);
    code.emit(&LOOP);
    previous_byte(code);
    code.get(VALUE);
    code.i64(10);
    code.emit(&[0x82, 0xa7]);
    code.i32(i32::from(b'0'));
    code.emit(&[0x6a]);
    code.emit(&STORE8);
    code.get(VALUE);
    code.i64(10);
    code.emit(&[0x80]);
    code.tee(VALUE);
    code.emit(&[0x50, 0x45]);
    code.emit(&BR_IF_LOOP);
    code.emit(&[END]);

    code.get(NEGATIVE);
    code.emit(&IF);
    previous_byte(code);
    code.i32(i32::from(b'-'));
    code.emit(&STORE8);
    code.emit(&[END]);

    code.get(CURSOR);
    code.emit(&[0xad]);
    code.i64(32);
    code.emit(&[0x86]);
    code.i32(OUTPUT_END);
    code.get(CURSOR);
    code.emit(&[0x6b, 0xad, 0x84]);
}
