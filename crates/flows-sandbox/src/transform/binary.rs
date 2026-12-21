use crate::{ABI_ALLOC_EXPORT, ABI_MEMORY_EXPORT, ABI_RUN_EXPORT};

const PAGE: usize = 65536;
const TYPE_FUNC: u8 = 0x60;
const I32: u8 = 0x7f;
const I64: u8 = 0x7e;
const VOID_BLOCK: u8 = 0x40;
const SECTION_TYPE: u8 = 1;
const SECTION_FUNCTION: u8 = 3;
const SECTION_MEMORY: u8 = 5;
const SECTION_EXPORT: u8 = 7;
const SECTION_CODE: u8 = 10;
const SECTION_DATA: u8 = 11;
const EXPORT_FUNC: u8 = 0;
const EXPORT_MEMORY: u8 = 2;
const OP_UNREACHABLE: u8 = 0x00;
const OP_IF: u8 = 0x04;
const END: u8 = 0x0b;
const OP_LOCAL_GET: u8 = 0x20;
const OP_LOCAL_SET: u8 = 0x21;
const OP_LOCAL_TEE: u8 = 0x22;
const OP_MEMORY_SIZE: u8 = 0x3f;
const OP_MEMORY_GROW: u8 = 0x40;
const OP_I32_CONST: u8 = 0x41;
const OP_I64_CONST: u8 = 0x42;
const OP_I32_EQ: u8 = 0x46;
const OP_I32_GT_S: u8 = 0x4a;
const OP_I32_ADD: u8 = 0x6a;
const OP_I32_SUB: u8 = 0x6b;
const OP_I32_SHR_U: u8 = 0x76;
const LEB128_VALUE_MASK: u8 = 0x7f;
const LEB128_SIGN_BIT: u8 = 0x40;
const LEB128_CONTINUATION_BIT: u8 = 0x80;

fn unsigned(bytes: &mut Vec<u8>, mut n: usize) {
    while n >= 128 {
        bytes.push(n as u8 | LEB128_CONTINUATION_BIT);
        n >>= 7;
    }
    bytes.push(n as u8);
}

fn vector(bytes: &mut Vec<u8>, data: &[u8]) {
    unsigned(bytes, data.len());
    bytes.extend_from_slice(data);
}

fn section(bytes: &mut Vec<u8>, id: u8, contents: &[u8]) {
    bytes.push(id);
    vector(bytes, contents);
}

#[derive(Default)]
pub(super) struct Code {
    locals: Vec<(u8, u8)>,
    instructions: Vec<u8>,
}

impl Code {
    pub(super) fn locals(&mut self, i32_count: u8, i64_count: u8) {
        self.locals = vec![(i32_count, I32), (i64_count, I64)];
    }

    pub(super) fn emit(&mut self, bytes: &[u8]) {
        self.instructions.extend_from_slice(bytes);
    }

    fn emit_sleb128(&mut self, mut n: i64) {
        loop {
            let byte = n as u8 & LEB128_VALUE_MASK;
            n >>= 7;
            let sign_clear = n == 0 && byte & LEB128_SIGN_BIT == 0;
            let sign_set = n == -1 && byte & LEB128_SIGN_BIT != 0;
            if sign_clear || sign_set {
                self.instructions.push(byte);
                return;
            }
            self.instructions.push(byte | LEB128_CONTINUATION_BIT);
        }
    }

    pub(super) fn i32(&mut self, n: i32) {
        self.instructions.push(OP_I32_CONST);
        self.emit_sleb128(i64::from(n));
    }

    pub(super) fn i64(&mut self, n: i64) {
        self.instructions.push(OP_I64_CONST);
        self.emit_sleb128(n);
    }

    pub(super) fn get(&mut self, local: u8) {
        self.instructions.push(OP_LOCAL_GET);
        unsigned(&mut self.instructions, usize::from(local));
    }
    pub(super) fn set(&mut self, local: u8) {
        self.instructions.push(OP_LOCAL_SET);
        unsigned(&mut self.instructions, usize::from(local));
    }
    pub(super) fn tee(&mut self, local: u8) {
        self.instructions.push(OP_LOCAL_TEE);
        unsigned(&mut self.instructions, usize::from(local));
    }

    pub(super) fn trap_if(&mut self) {
        self.emit(&[OP_IF, VOID_BLOCK, OP_UNREACHABLE, END]);
    }

    fn write_body(self, code: &mut Vec<u8>) {
        let mut body = Vec::new();
        unsigned(&mut body, self.locals.len());
        for (count, ty) in self.locals {
            body.extend([count, ty]);
        }
        body.extend(self.instructions);
        body.push(END);
        vector(code, &body);
    }
}

fn allocator(offset: usize) -> Code {
    let mut alloc = Code::default();
    alloc.get(0);
    alloc.i32((offset + PAGE - 1) as i32);
    alloc.emit(&[OP_I32_ADD]);
    alloc.i32(16);
    alloc.emit(&[OP_I32_SHR_U, OP_MEMORY_SIZE, 0, OP_I32_SUB]);
    alloc.tee(0);
    alloc.i32(0);
    alloc.emit(&[OP_I32_GT_S, OP_IF, VOID_BLOCK]);
    alloc.get(0);
    alloc.emit(&[OP_MEMORY_GROW, 0]);
    alloc.i32(-1);
    alloc.emit(&[OP_I32_EQ]);
    alloc.trap_if();
    alloc.emit(&[END]);
    alloc.i32(offset as i32);
    alloc
}

pub(super) fn module(data: &[u8], offset: usize, run: Code) -> Vec<u8> {
    let mut wasm = b"\0asm\x01\0\0\0".to_vec();
    section(
        &mut wasm,
        SECTION_TYPE,
        &[2, TYPE_FUNC, 1, I32, 1, I32, TYPE_FUNC, 2, I32, I32, 1, I64],
    );
    section(&mut wasm, SECTION_FUNCTION, &[2, 0, 1]);
    let mut memory = vec![1, 0];
    unsigned(&mut memory, data.len().div_ceil(PAGE).max(1));
    section(&mut wasm, SECTION_MEMORY, &memory);

    let mut exports = vec![3];
    for (name, kind, index) in [
        (ABI_MEMORY_EXPORT, EXPORT_MEMORY, 0),
        (ABI_ALLOC_EXPORT, EXPORT_FUNC, 0),
        (ABI_RUN_EXPORT, EXPORT_FUNC, 1),
    ] {
        vector(&mut exports, name.as_bytes());
        exports.extend([kind, index]);
    }
    section(&mut wasm, SECTION_EXPORT, &exports);
    let mut code = vec![2];
    allocator(offset).write_body(&mut code);
    run.write_body(&mut code);
    section(&mut wasm, SECTION_CODE, &code);
    if !data.is_empty() {
        let mut segment = vec![1, 0, OP_I32_CONST, 0, END];
        vector(&mut segment, data);
        section(&mut wasm, SECTION_DATA, &segment);
    }
    wasm
}
