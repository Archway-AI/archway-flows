use crate::{ABI_ALLOC_EXPORT, ABI_MEMORY_EXPORT, ABI_RUN_EXPORT};

const PAGE: usize = 65536;
const I32: u8 = 0x7f;
const I64: u8 = 0x7e;
const END: u8 = 0x0b;

fn unsigned(bytes: &mut Vec<u8>, mut n: usize) {
    while n >= 128 {
        bytes.push(n as u8 | 0x80);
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

    // Minimal signed LEB128. The top payload bit of the final byte must
    // match the sign even for positive constants in the range 64..=127.
    fn signed(&mut self, mut n: i64) {
        loop {
            let byte = n as u8 & 0x7f;
            n >>= 7;
            if (n == 0 && byte & 0x40 == 0) || (n == -1 && byte & 0x40 != 0) {
                self.instructions.push(byte);
                return;
            }
            self.instructions.push(byte | 0x80);
        }
    }

    pub(super) fn i32(&mut self, n: i32) {
        self.instructions.push(0x41);
        self.signed(i64::from(n));
    }

    pub(super) fn i64(&mut self, n: i64) {
        self.instructions.push(0x42);
        self.signed(n);
    }

    // All generated local indices fit in one unsigned LEB128 byte.
    pub(super) fn get(&mut self, local: u8) {
        self.emit(&[0x20, local]);
    }
    pub(super) fn set(&mut self, local: u8) {
        self.emit(&[0x21, local]);
    }
    pub(super) fn tee(&mut self, local: u8) {
        self.emit(&[0x22, local]);
    }

    pub(super) fn trap_if(&mut self) {
        self.emit(&[0x04, 0x40, 0x00, END]); // if, unreachable, end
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
    // The host bounds len and the compiler bounds offset. Grow just enough
    // pages for the static prefix and this invocation's single allocation.
    let mut alloc = Code::default();
    alloc.get(0);
    alloc.i32((offset + PAGE - 1) as i32);
    alloc.emit(&[0x6a]); // i32.add
    alloc.i32(16);
    alloc.emit(&[0x76, 0x3f, 0, 0x6b]); // i32.shr_u, memory.size, i32.sub
    alloc.tee(0);
    alloc.i32(0);
    alloc.emit(&[0x4a, 0x04, 0x40]); // i32.gt_s, if
    alloc.get(0);
    alloc.emit(&[0x40, 0]); // memory.grow
    alloc.i32(-1);
    alloc.emit(&[0x46]); // i32.eq
    alloc.trap_if();
    alloc.emit(&[END]);
    alloc.i32(offset as i32);
    alloc
}

pub(super) fn module(data: &[u8], offset: usize, run: Code) -> Vec<u8> {
    let mut wasm = b"\0asm\x01\0\0\0".to_vec();
    section(
        &mut wasm,
        1,
        &[
            2, 0x60, 1, I32, 1, I32, // alloc
            0x60, 2, I32, I32, 1, I64, // run
        ],
    );
    section(&mut wasm, 3, &[2, 0, 1]); // two functions, type indices 0 and 1
    let mut memory = vec![1, 0];
    unsigned(&mut memory, data.len().div_ceil(PAGE).max(1));
    section(&mut wasm, 5, &memory);

    let mut exports = vec![3];
    for (name, kind, index) in [
        (ABI_MEMORY_EXPORT, 2, 0),
        (ABI_ALLOC_EXPORT, 0, 0),
        (ABI_RUN_EXPORT, 0, 1),
    ] {
        vector(&mut exports, name.as_bytes());
        exports.extend([kind, index]);
    }
    section(&mut wasm, 7, &exports);
    let mut code = vec![2];
    allocator(offset).write_body(&mut code);
    run.write_body(&mut code);
    section(&mut wasm, 10, &code);
    if !data.is_empty() {
        let mut segment = vec![1, 0, 0x41, 0, END]; // active, at i32.const 0
        vector(&mut segment, data);
        section(&mut wasm, 11, &segment);
    }
    wasm
}
