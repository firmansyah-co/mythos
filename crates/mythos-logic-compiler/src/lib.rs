//! The MythOS logic compiler (ADR-013): the one call that takes source to something a target
//! runs. It owns no language and no target; it joins the crates that do.
//!
//! ```text
//! mythos-logic-st ──────► mythos-logic-ir ──► target profile check ──► mythos-logic-backend-vm
//! mythos-logic-graphic ─┘   (the seam)         (this crate)             (a backend per
//!  (a front-end per language; LD and FBD                                  target kind)
//!   share one, as they share the TC6 document)
//! ```
//!
//! A program is compiled from one source ([`compile`], [`compile_in`]) or from several in
//! different languages ([`compile_sources`]): a Structured Text source with types, functions
//! and function blocks, and PLCopen TC6 documents whose POUs are Ladder Diagrams or Function
//! Block Diagrams, one POU of all of them the PROGRAM. Each POU may call those of the others
//! and the standard library (ADR-013 §2.15, §2.16).

pub mod profile;

pub use mythos_logic_backend_vm::{ArrayInfo, MemberLayout, Symbol, TypeLayout};
pub use mythos_logic_graphic::{At, Body, BodyOf, Holds, Probe};
pub use mythos_logic_ir::{Diagnostic, Element, Span, TextRange};
use mythos_logic_ir::{PouKind, Section, Ty};
pub use mythos_logic_st::DataBlock;
pub use profile::TargetProfile;

/// The languages a program may be written in. One front-end crate each.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Language {
    /// Structured Text.
    St,
    /// Ladder Diagram, as a PLCopen TC6 XML v2.01 document (ADR-013 §2.15).
    Ld,
    /// Function Block Diagram, as a PLCopen TC6 XML v2.01 document (ADR-013 §2.16).
    Fbd,
    /// Sequential Function Chart, as a PLCopen TC6 XML v2.01 document (ADR-013 §2.17).
    Sfc,
}

/// The sources of one program: at most one Structured Text source, and PLCopen TC6
/// documents; and of its project, the library sources and the data blocks (ADR-014, slice
/// D1). Each source is named for the diagnostics, which say which source a line is in when
/// there is more than one.
#[derive(Debug, Clone, Copy, Default)]
pub struct Sources<'a> {
    /// `(name, text)` of the Structured Text source.
    pub st: Option<(&'a str, &'a str)>,
    /// `(name, text)` of each TC6 document: its POUs' bodies are in LD, FBD or SFC, one
    /// document may hold all three, and a POU of any may call one of the others.
    pub tc6: &'a [(&'a str, &'a str)],
    /// `(name, text)` of TC6 documents that declare library FUNCTION or FUNCTION_BLOCK POUs.
    /// These are checked and compiled with every program, alongside [`Sources::library`].
    pub tc6_library: &'a [(&'a str, &'a str)],
    /// `(name, text)` of each Structured Text source of the project's types and library:
    /// TYPE blocks, functions and function block types, no PROGRAM. Every one is checked
    /// whole; what the program does not use of them adds nothing to what is compiled.
    pub library: &'a [(&'a str, &'a str)],
    /// The data blocks of the project.
    pub data: &'a [DataBlock<'a>],
}

impl<'a> Sources<'a> {
    fn project(&self) -> mythos_logic_st::Project<'a> {
        mythos_logic_st::Project {
            library: self.library,
            data: self.data,
        }
    }
}

/// One data block a program declares in `VAR_EXTERNAL`: where the program's own copy of it
/// is, how it is laid out, and which of its members the program writes.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DataUse {
    /// As the project declares it (not as the program spells it).
    pub name: String,
    /// Its type's name, as the project declares it.
    #[serde(rename = "type")]
    pub ty: String,
    /// The layout hash: 16 lowercase hex digits (`mythos_logic_backend_vm::layout_hash`).
    pub layout: String,
    /// Of the program's copy, in the program's memory.
    pub offset: u32,
    pub size: u32,
    /// Declared in `VAR_EXTERNAL CONSTANT`.
    pub constant: bool,
    /// The top-level members, in declaration order.
    pub members: Vec<DataMember>,
}

/// A top-level member of a data block.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DataMember {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    /// Inside the block.
    pub offset: u32,
    pub size: u32,
    /// The program stores into it or into a part of it: decided from the IR
    /// ([`mythos_logic_ir::Unit::stores`]), so alike for every language. A store that cannot
    /// be told to be within one member makes every member written.
    pub written: bool,
}

/// One data block of the project as laid out, with no program.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DataLayout {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    pub layout: String,
    pub size: u32,
    /// Each `written` is false.
    pub members: Vec<DataMember>,
}

/// A compiled program.
pub struct Compiled {
    pub name: String,
    /// The program in the VM's format (`mythos_logic_vm::Program::load` reads it).
    pub bytecode: Vec<u8>,
    /// Where each variable is, for binding, monitoring and forcing.
    pub symbols: Vec<Symbol>,
    /// How each structure and function block type is laid out, for reaching into the
    /// elements of an array of them.
    pub types: Vec<TypeLayout>,
    pub memory_size: u32,
    pub code_size: u32,
    pub stack_depth: u16,
    /// How deep the program's calls nest; the VM is given that many call frames.
    pub call_depth: u16,
    /// For each output, junction and network of a Ladder Diagram, the hidden variable that
    /// keeps its power, and for each output and network of a Function Block Diagram, the one
    /// that keeps its value, each assigned when it is evaluated in the scan (ADR-013 §2.15,
    /// §2.16), and for each step, transition and action of a Sequential Function Chart, the
    /// variable keeping its state (§2.17): what an editor shows power flow and values from.
    /// Empty for a program of Structured Text alone.
    pub probes: Vec<Probe>,
    /// Each data block the program declares in `VAR_EXTERNAL`, in the order of the project's
    /// declaration ([`Sources::data`]). Empty for a program that declares none.
    pub data: Vec<DataUse>,
    /// The name of every POU compiled in, as declared, in the order of the compiled unit: the
    /// program's own, each of the library's that it uses (directly or through another), and
    /// each of the standard library's it calls. A library POU the program does not use is not
    /// compiled in and is not named (ADR-015 §2.5: what a build was built with).
    pub pous: Vec<String>,
}

impl Compiled {
    pub fn symbol(&self, path: &str) -> Option<&Symbol> {
        self.symbols
            .iter()
            .find(|s| s.path.eq_ignore_ascii_case(path))
    }
}

/// Parse and check `source`, written in `language`, into the IR.
pub fn lower(source: &str, language: Language) -> Result<mythos_logic_ir::Unit, Vec<Diagnostic>> {
    match language {
        Language::St => mythos_logic_st::lower(source),
        Language::Ld | Language::Fbd | Language::Sfc => mythos_logic_graphic::lower(
            &[mythos_logic_graphic::Source {
                name: "",
                text: source,
            }],
            None,
        ),
    }
}

/// Parse and check `sources` into one unit of the IR.
pub fn lower_sources(sources: &Sources) -> Result<mythos_logic_ir::Unit, Vec<Diagnostic>> {
    lower_sources_with_probes(sources).map(|(unit, _)| unit)
}

/// [`lower_sources`], with the probes of the graphical POUs
/// ([`mythos_logic_graphic::lower_with_probes`]).
fn lower_sources_with_probes(
    sources: &Sources,
) -> Result<(mythos_logic_ir::Unit, Vec<Probe>), Vec<Diagnostic>> {
    let ld: Vec<mythos_logic_graphic::Source> = sources
        .tc6_library
        .iter()
        .chain(sources.tc6.iter())
        .map(|(name, text)| mythos_logic_graphic::Source { name, text })
        .collect();
    let st = sources
        .st
        .map(|(name, text)| mythos_logic_graphic::Source { name, text });
    let project = sources.project();
    if ld.is_empty() {
        if project.is_empty() {
            let (_, text) = sources.st.unwrap_or(("", ""));
            return mythos_logic_st::lower(text).map(|unit| (unit, Vec::new()));
        }
        return mythos_logic_st::lower_project(sources.st, &project).map(|unit| (unit, Vec::new()));
    }
    if !sources.tc6_library.is_empty() {
        // A standalone ST check cannot resolve an ST block's graphical dependencies.
        // Check the entire library without the program, then lower the combined tree.
        check_project(sources)?;
        return mythos_logic_graphic::lower_in_checked_project(&ld, st.as_ref(), &project);
    }
    if project.is_empty() {
        return mythos_logic_graphic::lower_with_probes(&ld, st.as_ref());
    }
    mythos_logic_graphic::lower_project_with_probes(&ld, st.as_ref(), &project)
}

/// Check the library sources and the data block declarations of `sources` alone (its `st`
/// and `tc6` are not looked at), and lay the blocks out, each as a program's copy of it is
/// laid out, in the order of [`Sources::data`].
///
/// Every type and POU of the library is checked and laid out whether a block uses it or not,
/// so one that no program could ever hold is refused here; each block is refused only for
/// what it is alone ([`mythos_logic_backend_vm::data_layouts`]). A program compiled in the
/// project is refused for whatever this refuses ([`compile_sources`]).
pub fn check_project(sources: &Sources) -> Result<Vec<DataLayout>, Vec<Diagnostic>> {
    let unit = check_project_unit(sources)?;
    let externals = mythos_logic_backend_vm::data_layouts(&unit).map_err(|d| vec![d])?;
    let data = data_uses(&unit, &externals, sources.data);
    Ok(data
        .into_iter()
        .map(|d| DataLayout {
            name: d.name,
            ty: d.ty,
            layout: d.layout,
            size: d.size,
            members: d
                .members
                .into_iter()
                .map(|m| DataMember {
                    written: false,
                    ..m
                })
                .collect(),
        })
        .collect())
}

/// A `VAR_INPUT CONSTANT` parameter of a library function block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LibraryParameter {
    /// As declared in the function block.
    pub name: String,
    /// Type name as a program writes it ([`mythos_logic_ir::Unit::ty_name`]).
    pub ty: String,
    /// Default IEC literal when declared on the function block, else `None`.
    pub default: Option<String>,
}

/// The interface of a FUNCTION or FUNCTION_BLOCK of the project's library, as the compiler
/// checked it ([`library_blocks`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LibraryBlock {
    /// As the library declares it.
    pub name: String,
    /// A FUNCTION_BLOCK; a FUNCTION when false.
    pub function_block: bool,
    /// `(name, type)` of each non-constant `VAR_INPUT` variable, in declaration order, the name as
    /// declared and the type as a program writes it ([`mythos_logic_ir::Unit::ty_name`]).
    pub inputs: Vec<(String, String)>,
    /// `VAR_INPUT CONSTANT` parameters of a function block, in declaration order. Empty for functions.
    pub parameters: Vec<LibraryParameter>,
    /// `(name, type)` of each `VAR_OUTPUT` variable, likewise. Empty for a function.
    pub outputs: Vec<(String, String)>,
    /// A function's result type; `None` for a function block.
    pub result: Option<String>,
}

/// Check the project of `sources` as [`check_project`] does, refusing exactly what it
/// refuses, and answer the interface of each FUNCTION and FUNCTION_BLOCK its library sources
/// declare, in the order of the checked unit (the order of [`Sources::library`], then of
/// each source's declarations). No POU of the standard library a library block uses and no
/// PROGRAM is answered; a variable the front-end made ([`mythos_logic_ir::Var::hidden`]) is
/// not a pin.
pub fn library_blocks(sources: &Sources) -> Result<Vec<LibraryBlock>, Vec<Diagnostic>> {
    let unit = check_project_unit(sources)?;
    mythos_logic_backend_vm::data_layouts(&unit).map_err(|d| vec![d])?;
    Ok(blocks_of(&unit))
}

/// Check the project's library when it contains graphical TC6 declarations. The ST checker
/// already has a synthetic PROGRAM for this purpose. The graphic front-end needs the same
/// entry point, so give it a synthetic ST PROGRAM that declares the project's data blocks.
fn check_project_unit(sources: &Sources) -> Result<mythos_logic_ir::Unit, Vec<Diagnostic>> {
    if sources.tc6_library.is_empty() {
        return mythos_logic_st::check_project(&sources.project());
    }
    let mut st = String::from("PROGRAM ProjectCheck\nVAR_EXTERNAL\n");
    for block in sources.data {
        st.push_str("  ");
        st.push_str(block.name);
        st.push_str(" : ");
        st.push_str(block.ty);
        st.push_str(";\n");
    }
    st.push_str("END_VAR\nEND_PROGRAM\n");
    let docs: Vec<mythos_logic_graphic::Source<'_>> = sources
        .tc6_library
        .iter()
        .map(|(name, text)| mythos_logic_graphic::Source { name, text })
        .collect();
    mythos_logic_graphic::check_library(
        &docs,
        &mythos_logic_graphic::Source {
            name: "ProjectCheck.st",
            text: &st,
        },
        &sources.project(),
    )
}

fn format_time_ns(ns: i64) -> String {
    if ns == 0 {
        return "T#0ms".to_string();
    }
    let neg = ns < 0;
    let abs = ns.unsigned_abs();
    let (val, unit) = if abs.is_multiple_of(3_600_000_000_000) {
        (abs / 3_600_000_000_000, "h")
    } else if abs.is_multiple_of(60_000_000_000) {
        (abs / 60_000_000_000, "m")
    } else if abs.is_multiple_of(1_000_000_000) {
        (abs / 1_000_000_000, "s")
    } else if abs.is_multiple_of(1_000_000) {
        (abs / 1_000_000, "ms")
    } else if abs.is_multiple_of(1_000) {
        (abs / 1_000, "us")
    } else {
        (abs, "ns")
    };
    if neg {
        format!("T#-{val}{unit}")
    } else {
        format!("T#{val}{unit}")
    }
}

fn format_init(init: &mythos_logic_ir::Init) -> Option<String> {
    use mythos_logic_ir::{Const, Init};
    match init {
        Init::Value(Const::Bool(b)) => Some(if *b { "TRUE" } else { "FALSE" }.to_string()),
        Init::Value(Const::Int(n)) => Some(n.to_string()),
        Init::Value(Const::Real(x)) => {
            let s = format!("{x}");
            if !s.contains('.') && !s.contains('e') && !s.contains('E') {
                Some(format!("{s}.0"))
            } else {
                Some(s)
            }
        }
        Init::Value(Const::Time(ns)) => Some(format_time_ns(*ns)),
        Init::Str(bytes) => std::str::from_utf8(bytes)
            .ok()
            .map(|s| format!("'{}'", s.replace('$', "$$").replace('\'', "$'"))),
        Init::Elements(_) | Init::Texts(_) | Init::Instance(_) => None,
    }
}

/// The functions and function blocks of `unit` that are not the standard library's, with
/// their pins ([`library_blocks`]).
fn blocks_of(unit: &mythos_logic_ir::Unit) -> Vec<LibraryBlock> {
    let pin = |v: &mythos_logic_ir::Var| (v.name.clone(), unit.ty_name(v.ty));
    unit.pous
        .iter()
        .filter(|p| p.kind != PouKind::Program)
        .filter(|p| !mythos_logic_st::library::declares(&p.name.to_ascii_uppercase()))
        .map(|p| LibraryBlock {
            name: p.name.clone(),
            function_block: p.kind == PouKind::FunctionBlock,
            inputs: p
                .vars
                .iter()
                .map(|v| (pin(v), v))
                .filter(|(_, v)| v.section == Section::Input && !v.hidden && !v.constant)
                .map(|(pin, _)| pin)
                .collect(),
            parameters: p
                .vars
                .iter()
                .filter(|v| v.section == Section::Input && !v.hidden && v.constant)
                .map(|v| LibraryParameter {
                    name: v.name.clone(),
                    ty: unit.ty_name(v.ty),
                    default: v.init.as_ref().and_then(format_init),
                })
                .collect(),
            outputs: p
                .vars
                .iter()
                .map(|v| (pin(v), v))
                .filter(|(_, v)| v.section == Section::Output && !v.hidden)
                .map(|(pin, _)| pin)
                .collect(),
            result: match p.kind {
                PouKind::Function { result } => Some(unit.ty_name(p.vars[result].ty)),
                PouKind::FunctionBlock | PouKind::Program => None,
            },
        })
        .collect()
}

/// Each data block of `data` the program of `unit` declares, as `externals` lays it out, with
/// which top-level members the program writes.
fn data_uses(
    unit: &mythos_logic_ir::Unit,
    externals: &[mythos_logic_backend_vm::ExternalLayout],
    data: &[DataBlock],
) -> Vec<DataUse> {
    let stores = unit.stores(unit.entry);
    let vars = &unit.program().vars;
    let mut out = Vec::new();
    for block in data {
        let Some(e) = externals
            .iter()
            .find(|e| e.name.eq_ignore_ascii_case(block.name))
        else {
            continue;
        };
        // Within the block, every store is within one member or may reach all of them.
        let mut written = vec![false; e.members.len()];
        for s in stores.iter().filter(|s| s.var == e.var) {
            match s.member {
                Some(m) if m < written.len() => written[m] = true,
                Some(_) | None => written.iter_mut().for_each(|w| *w = true),
            }
        }
        out.push(DataUse {
            name: block.name.to_string(),
            ty: block.ty.to_string(),
            layout: e.layout.clone(),
            offset: e.offset,
            size: e.size,
            constant: vars[e.var].constant,
            members: e
                .members
                .iter()
                .zip(written)
                .map(|(m, written)| DataMember {
                    name: m.name.clone(),
                    ty: m.ty.clone(),
                    offset: m.offset,
                    size: m.size,
                    written,
                })
                .collect(),
        });
    }
    out
}

/// Compile a program from `sources` for `target`.
pub fn compile_sources(
    sources: &Sources,
    target: &TargetProfile,
) -> Result<Compiled, Vec<Diagnostic>> {
    compile_project(sources, target, false)
}

/// Build with read-only scan snapshots of project and package FC call frames.
pub fn compile_monitored(
    sources: &Sources,
    target: &TargetProfile,
) -> Result<Compiled, Vec<Diagnostic>> {
    compile_project(sources, target, true)
}

fn compile_project(
    sources: &Sources,
    target: &TargetProfile,
    monitor: bool,
) -> Result<Compiled, Vec<Diagnostic>> {
    let (unit, probes) = lower_sources_with_probes(sources)?;
    if !sources.project().is_empty() && sources.tc6_library.is_empty() {
        // The project alone, laid out: a library type no program could hold is refused in
        // every program, used or not, as one in the program's own source is.
        check_project(sources)?;
    }
    let mut compiled = compile_unit(unit, target, sources.data, monitor)?;
    compiled.probes = probes;
    Ok(compiled)
}

/// Compile Structured Text `source` for `target`.
pub fn compile(source: &str, target: &TargetProfile) -> Result<Compiled, Vec<Diagnostic>> {
    compile_in(source, Language::St, target)
}

/// Compile `source`, written in `language`, for `target`.
pub fn compile_in(
    source: &str,
    language: Language,
    target: &TargetProfile,
) -> Result<Compiled, Vec<Diagnostic>> {
    match language {
        Language::St => compile_unit(lower(source, language)?, target, &[], false),
        Language::Ld | Language::Fbd | Language::Sfc => compile_sources(
            &Sources {
                tc6: &[("", source)],
                ..Default::default()
            },
            target,
        ),
    }
}

/// Compile a unit of the IR for `target`.
fn compile_unit(
    unit: mythos_logic_ir::Unit,
    target: &TargetProfile,
    data: &[DataBlock],
    monitor: bool,
) -> Result<Compiled, Vec<Diagnostic>> {
    let mut diags = Vec::new();
    if target.format_version != mythos_logic_backend_vm::FORMAT_VERSION {
        diags.push(Diagnostic::whole(format!(
            "the target {} runs bytecode format {}; this compiler makes format {}",
            target.name,
            target.format_version,
            mythos_logic_backend_vm::FORMAT_VERSION
        )));
    }
    for t in unit.types_used() {
        if target.refuses.iter().any(|r| r.same_kind(t)) {
            // A kind of type: every length of a STRING is refused with it.
            let what = match t {
                Ty::String(_) => "STRING".to_string(),
                t => unit.ty_name(t),
            };
            diags.push(Diagnostic::whole(format!(
                "{what} is not supported on the target {}",
                target.name
            )));
        }
    }
    let too_much = |needed: u64| {
        Diagnostic::whole(format!(
            "the program needs {needed} bytes of variable memory; the target {} allows {}",
            target.name, target.max_memory
        ))
    };
    // Before anything is emitted: an array of a million elements is one line of source, and
    // its memory image should not be built only to be refused.
    match mythos_logic_backend_vm::variable_memory(&unit) {
        Ok(needed) if needed > target.max_memory as u64 => {
            diags.push(too_much(needed));
            return Err(diags);
        }
        Ok(_) => {}
        Err(d) => {
            diags.push(d);
            return Err(diags);
        }
    }
    let out = match mythos_logic_backend_vm::emit_observed(&unit, |name| {
        monitor && !mythos_logic_st::library::declares(&name.to_ascii_uppercase())
    }) {
        Ok(out) => out,
        Err(d) => {
            diags.push(d);
            return Err(diags);
        }
    };
    if out.memory_size > target.max_memory {
        diags.push(too_much(out.memory_size as u64));
    }
    if out.code_size > target.max_code {
        diags.push(Diagnostic::whole(format!(
            "the program is {} bytes of code; the target {} allows {}",
            out.code_size, target.name, target.max_code
        )));
    }
    // What the VM would find at the program's start on that target, found here instead.
    if let Some(max) = target.max_stack_depth.filter(|max| out.stack_depth > *max) {
        diags.push(Diagnostic::whole(format!(
            "the program needs a stack {} values deep; the target {} allows {max}",
            out.stack_depth, target.name
        )));
    }
    if let Some(max) = target.max_call_depth.filter(|max| out.call_depth > *max) {
        diags.push(Diagnostic::whole(format!(
            "the program nests its calls {} deep; the target {} allows {max}",
            out.call_depth, target.name
        )));
    }
    if !diags.is_empty() {
        return Err(diags);
    }
    let data = data_uses(&unit, &out.externals, data);
    Ok(Compiled {
        name: unit.program().name.clone(),
        bytecode: out.bytes,
        symbols: out.symbols,
        types: out.types,
        memory_size: out.memory_size,
        code_size: out.code_size,
        stack_depth: out.stack_depth,
        call_depth: out.call_depth,
        probes: Vec::new(),
        data,
        pous: unit.pous.iter().map(|p| p.name.clone()).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mythos_logic_ir::{Pou, Retention, Unit, Var};

    fn var(name: &str, section: Section, hidden: bool) -> Var {
        Var {
            name: name.to_string(),
            ty: Ty::Bool,
            section,
            retention: Retention::default(),
            init: None,
            hidden,
            constant: false,
        }
    }

    /// No front-end of a library source makes a hidden variable today (only a Ladder
    /// Diagram's edges do), so the unit is made by hand: a hidden input or output is the
    /// front-end's, never a pin.
    #[test]
    fn a_variable_the_front_end_made_is_not_a_pin() {
        let mut unit = Unit::new();
        unit.pous.push(Pou {
            name: "Edge".to_string(),
            kind: PouKind::FunctionBlock,
            vars: vec![
                var("clk", Section::Input, false),
                var("__in", Section::Input, true),
                var("q", Section::Output, false),
                var("__out", Section::Output, true),
            ],
            body: Vec::new(),
        });
        assert_eq!(
            blocks_of(&unit),
            vec![LibraryBlock {
                name: "Edge".to_string(),
                function_block: true,
                inputs: vec![("clk".to_string(), "BOOL".to_string())],
                parameters: vec![],
                outputs: vec![("q".to_string(), "BOOL".to_string())],
                result: None,
            }]
        );
    }
}
