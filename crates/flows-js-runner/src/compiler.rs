use flows_sandbox::{
    JsLanguage, SandboxError,
    js_protocol::{SandboxFailure, sanitize_diagnostic, trim_ascii_ws},
};
use oxc_allocator::Allocator;
use oxc_ast::ast::{ImportExpression, Statement, TSImportEqualsDeclaration};
use oxc_ast_visit::{Visit, walk};
use oxc_codegen::Codegen;
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use oxc_transformer::{TransformOptions, Transformer};
use std::path::Path;

const MAX_LEXICAL_NESTING: usize = 128;
const MAX_CONSECUTIVE_UNARY: usize = 64;
const MAX_OPERATORS_PER_STATEMENT: usize = 4_096;

#[derive(Default)]
struct ImportExportGuard {
    disallowed: bool,
}

impl<'a> Visit<'a> for ImportExportGuard {
    fn visit_statement(&mut self, it: &Statement<'a>) {
        if it.is_module_declaration() && !matches!(it, Statement::ExportDefaultDeclaration(_)) {
            self.disallowed = true;
            return;
        }
        walk::walk_statement(self, it);
    }

    fn visit_import_expression(&mut self, _it: &ImportExpression<'a>) {
        self.disallowed = true;
    }

    fn visit_ts_import_equals_declaration(&mut self, _it: &TSImportEqualsDeclaration<'a>) {
        self.disallowed = true;
    }
}

fn source_type(language: JsLanguage) -> SourceType {
    match language {
        JsLanguage::JavaScript => SourceType::mjs(),
        JsLanguage::TypeScript => SourceType::ts(),
    }
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || matches!(b, b'_' | b'$') || b >= 0x80
}

fn is_ident_continue(b: u8) -> bool {
    is_ident_start(b) || b.is_ascii_digit()
}

fn is_regex_preceding_keyword(word: &[u8]) -> bool {
    matches!(
        word,
        b"return"
            | b"case"
            | b"throw"
            | b"in"
            | b"of"
            | b"typeof"
            | b"void"
            | b"delete"
            | b"new"
            | b"else"
            | b"do"
            | b"yield"
            | b"await"
            | b"export"
            | b"default"
    )
}

/// Fast O(n) pre-parse lexical guard that rejects extreme nesting, unary chains,
/// and skewed binary expression chains before invoking the recursive OXC parser.
/// Skips comments, quoted strings, regex literals, and template literal text
/// segments while still scanning nested `${ ... }` template expressions.
fn check_source_complexity(source: &str) -> Result<(), SandboxFailure> {
    let bytes = source.as_bytes();
    let mut i = 0;
    let mut nesting: usize = 0;
    let mut unary_run: usize = 0;
    let mut stmt_ops: usize = 0;
    let mut template_expr_depths: Vec<usize> = Vec::new();
    let mut in_template_text = false;
    let mut expect_expr = true;

    while i < bytes.len() {
        if in_template_text {
            let b = bytes[i];
            if b == b'\\' {
                i = (i + 2).min(bytes.len());
            } else if b == b'`' {
                in_template_text = false;
                unary_run = 0;
                expect_expr = false;
                i += 1;
            } else if b == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                nesting += 1;
                if nesting > MAX_LEXICAL_NESTING {
                    return Err(SandboxFailure::with_detail(
                        SandboxError::CompilationFailed,
                        Some("Source nesting exceeds limit".into()),
                    ));
                }
                template_expr_depths.push(nesting);
                in_template_text = false;
                unary_run = 0;
                expect_expr = true;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }

        let b = bytes[i];
        match b {
            b'/' if i + 1 < bytes.len() && bytes[i + 1] == b'/' => {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < bytes.len() && bytes[i + 1] == b'*' => {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(bytes.len());
            }
            b'/' if expect_expr => {
                // Scan JS regex literal `/pattern/flags` without letting quotes or brackets
                // inside the pattern or character class corrupt lexical state.
                let mut j = i + 1;
                let mut in_class = false;
                let mut closed = false;
                while j < bytes.len() {
                    let c = bytes[j];
                    if c == b'\\' {
                        j = (j + 2).min(bytes.len());
                    } else if c == b'\n' || c == b'\r' {
                        break;
                    } else if c == b'[' {
                        in_class = true;
                        j += 1;
                    } else if c == b']' && in_class {
                        in_class = false;
                        j += 1;
                    } else if c == b'/' && !in_class {
                        j += 1;
                        while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                            j += 1;
                        }
                        closed = true;
                        break;
                    } else {
                        j += 1;
                    }
                }
                if closed {
                    i = j;
                    unary_run = 0;
                    expect_expr = false;
                } else {
                    stmt_ops += 1;
                    if stmt_ops > MAX_OPERATORS_PER_STATEMENT {
                        return Err(SandboxFailure::with_detail(
                            SandboxError::CompilationFailed,
                            Some("Statement operator count exceeds limit".into()),
                        ));
                    }
                    unary_run = 0;
                    i += 1;
                }
            }
            b'\'' | b'"' => {
                let quote = b;
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i = (i + 2).min(bytes.len());
                    } else if bytes[i] == quote {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
                unary_run = 0;
                expect_expr = false;
            }
            b'`' => {
                in_template_text = true;
                unary_run = 0;
                expect_expr = false;
                i += 1;
            }
            b'(' | b'[' | b'{' => {
                nesting += 1;
                if nesting > MAX_LEXICAL_NESTING {
                    return Err(SandboxFailure::with_detail(
                        SandboxError::CompilationFailed,
                        Some("Source nesting exceeds limit".into()),
                    ));
                }
                if b == b'{' {
                    stmt_ops = 0;
                }
                unary_run = 0;
                expect_expr = true;
                i += 1;
            }
            b')' | b']' | b'}' => {
                if b == b'}' && template_expr_depths.last().copied() == Some(nesting) {
                    template_expr_depths.pop();
                    nesting = nesting.saturating_sub(1);
                    in_template_text = true;
                    unary_run = 0;
                    expect_expr = false;
                    i += 1;
                    continue;
                }
                nesting = nesting.saturating_sub(1);
                if b == b'}' {
                    stmt_ops = 0;
                    expect_expr = true;
                } else {
                    expect_expr = false;
                }
                unary_run = 0;
                i += 1;
            }
            b';' => {
                stmt_ops = 0;
                unary_run = 0;
                expect_expr = true;
                i += 1;
            }
            b'!' | b'~' | b'+' | b'-' => {
                unary_run += 1;
                stmt_ops += 1;
                if unary_run > MAX_CONSECUTIVE_UNARY || stmt_ops > MAX_OPERATORS_PER_STATEMENT {
                    return Err(SandboxFailure::with_detail(
                        SandboxError::CompilationFailed,
                        Some("Expression complexity exceeds limit".into()),
                    ));
                }
                expect_expr = true;
                i += 1;
            }
            b'*' | b'/' | b'%' | b'&' | b'|' | b'^' | b'<' | b'>' | b'=' | b'?' | b':' | b',' => {
                stmt_ops += 1;
                if stmt_ops > MAX_OPERATORS_PER_STATEMENT {
                    return Err(SandboxFailure::with_detail(
                        SandboxError::CompilationFailed,
                        Some("Statement operator count exceeds limit".into()),
                    ));
                }
                unary_run = 0;
                expect_expr = true;
                i += 1;
            }
            b'.' => {
                stmt_ops += 1;
                if stmt_ops > MAX_OPERATORS_PER_STATEMENT {
                    return Err(SandboxFailure::with_detail(
                        SandboxError::CompilationFailed,
                        Some("Statement operator count exceeds limit".into()),
                    ));
                }
                unary_run = 0;
                expect_expr = false;
                i += 1;
            }
            b' ' | b'\t' | b'\r' | b'\n' => {
                i += 1;
            }
            _ if is_ident_start(b) => {
                let start = i;
                i += 1;
                while i < bytes.len() && is_ident_continue(bytes[i]) {
                    i += 1;
                }
                unary_run = 0;
                expect_expr = is_regex_preceding_keyword(&bytes[start..i]);
            }
            _ => {
                unary_run = 0;
                expect_expr = false;
                i += 1;
            }
        }
    }
    Ok(())
}

fn first_diagnostic_message<T: std::fmt::Display>(diagnostics: &[T]) -> Option<String> {
    diagnostics
        .first()
        .and_then(|diag| sanitize_diagnostic(&diag.to_string()))
}

fn compile_module_ast(
    language: JsLanguage,
    source: &str,
    expect_single_default_export: bool,
) -> Result<String, SandboxFailure> {
    check_source_complexity(source)?;
    let allocator = Allocator::default();
    let ty = source_type(language);
    let parsed = Parser::new(&allocator, source, ty).parse();
    if parsed.panicked || !parsed.diagnostics.is_empty() {
        return Err(SandboxFailure::with_detail(
            SandboxError::CompilationFailed,
            first_diagnostic_message(&parsed.diagnostics),
        ));
    }
    let mut program = parsed.program;

    let mut guard = ImportExportGuard::default();
    walk::walk_program(&mut guard, &program);
    if guard.disallowed {
        return Err(SandboxError::DisallowedImport.into());
    }

    if expect_single_default_export {
        if program.body.len() != 1
            || !matches!(
                program.body.first(),
                Some(Statement::ExportDefaultDeclaration(_))
            )
        {
            return Err(SandboxFailure::with_detail(
                SandboxError::CompilationFailed,
                Some("Code snippet must be valid inside function body".into()),
            ));
        }
    } else if !program
        .body
        .iter()
        .any(|stmt| matches!(stmt, Statement::ExportDefaultDeclaration(_)))
    {
        return Err(SandboxError::MissingExport.into());
    }

    let semantic = SemanticBuilder::new_compiler().build(&program);
    if !semantic.diagnostics.is_empty() {
        return Err(SandboxFailure::with_detail(
            SandboxError::CompilationFailed,
            first_diagnostic_message(&semantic.diagnostics),
        ));
    }

    if language == JsLanguage::TypeScript {
        let scoping = semantic.semantic.into_scoping();
        let transformed = Transformer::new(
            &allocator,
            Path::new("flow_code.ts"),
            &TransformOptions::default(),
        )
        .build_with_scoping(scoping, &mut program);
        if !transformed.diagnostics.is_empty() {
            return Err(SandboxFailure::with_detail(
                SandboxError::CompilationFailed,
                first_diagnostic_message(&transformed.diagnostics),
            ));
        }

        if expect_single_default_export {
            if program.body.len() != 1
                || !matches!(
                    program.body.first(),
                    Some(Statement::ExportDefaultDeclaration(_))
                )
            {
                return Err(SandboxFailure::with_detail(
                    SandboxError::CompilationFailed,
                    Some("Code snippet must be valid inside function body".into()),
                ));
            }
        } else if !program
            .body
            .iter()
            .any(|stmt| matches!(stmt, Statement::ExportDefaultDeclaration(_)))
        {
            return Err(SandboxError::MissingExport.into());
        }
    }

    Ok(Codegen::new().build(&program).code)
}

pub fn compile_js_source(language: JsLanguage, source: &str) -> Result<String, SandboxFailure> {
    if trim_ascii_ws(source).is_empty() {
        return Err(SandboxFailure::with_detail(
            SandboxError::CompilationFailed,
            Some("Code source is empty".into()),
        ));
    }
    check_source_complexity(source)?;

    {
        let allocator = Allocator::default();
        let parsed = Parser::new(&allocator, source, source_type(language)).parse();
        if !parsed.panicked && parsed.diagnostics.is_empty() {
            let mut guard = ImportExportGuard::default();
            walk::walk_program(&mut guard, &parsed.program);
            if guard.disallowed {
                return Err(SandboxError::DisallowedImport.into());
            }
            if parsed
                .program
                .body
                .iter()
                .any(|stmt| matches!(stmt, Statement::ExportDefaultDeclaration(_)))
            {
                return compile_module_ast(language, source, false);
            }
        }
    }

    let wrapped = match language {
        JsLanguage::JavaScript => format!(
            "export default function __archway_entry__(input) {{\n{source}\n; if (typeof run === \"function\") {{ return run(input); }}\n}}"
        ),
        JsLanguage::TypeScript => format!(
            "export default function __archway_entry__(input: any) {{\n{source}\n; if (typeof run === \"function\") {{ return run(input); }}\n}}"
        ),
    };
    compile_module_ast(language, &wrapped, true)
}
