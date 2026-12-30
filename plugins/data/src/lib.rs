//! MythOS user types and data blocks of a project, as a service module (ADR-014 §2.1, §2.7,
//! §2.8).
//!
//! A project's types and blocks live in the module's data directory (`<project>/data/`):
//!
//! ```text
//! types/RecipeData.st     one TYPE … END_TYPE declaring RecipeData and nothing else
//! blocks.json             {"blocks": [{"name": "Recipe", "type": "RecipeData", "retain": false}]}
//! ```
//!
//! **The files on disk always check.** This module is their only writer, and every write is
//! checked first with the compiler ([`mythos_logic_compiler::check_project`]) over the whole
//! state it would leave: one that does not check is refused and nothing is written. Each
//! write writes or removes exactly one file, through a temporary beside it that is synced and
//! then renamed, so no crash leaves the types and the blocks disagreeing. Someone may still
//! edit the files by hand: a state that does not check is then answered without a layout,
//! size or members for any block, never with made-up ones.
//!
//! **The file rule.** A type file is a regular file directly in `types/`, named `<stem>.st`
//! with exactly the lowercase extension `.st`, whose stem is a type name ([`type_name_problem`]
//! finds nothing wrong with it). Everything else in `types/` is ignored: a temporary
//! (`*.tmp`), `notes.txt`, `Bad-Name.st`, `X.ST`. The logic module applies the same rule.
//!
//! **Names** are compared without regard to case, as IEC 61131-3 compares them and as the
//! file systems of Windows and macOS do: an existing type or block is looked up by its listed
//! spelling before any file is opened, and another spelling of an existing name is refused.
//!
//! **A block typed by a function block** (ADR-014 §2.6). A block's type is a type of the
//! project, or else a function block that a source of the project's library declares. The
//! library is the logic module's (`<project>/logic/library/`); this module reads it by the
//! logic module's file rule ([`library_source_stem`]), only to learn which function blocks
//! it declares, and never writes there. Such a block is that instance's memory. It is answered
//! with `instance` (the library source that declares its function block) and with no layout,
//! size or members: an instance is laid out when a program is built, with the whole library
//! and its packages, which this module does not compile. A function block of a package or of
//! the standard library is not taken as a block's type yet.
//!
//! It builds nothing, loads nothing and never talks to a runtime. Its answers give each
//! block's layout hash, so a caller sees when a change of a type makes the programs built with
//! it out of date; the logic module builds programs from these files (ADR-014 §2.8).
//!
//! **Its workbench UI** is `frontend/packages/data-ui` (ADR-011 §2.3): the project tree's
//! "Data" section and the editors of user types and data blocks, built to `entry.js` and
//! `data.css` and installed in `modules-ui/org.mythos.data/`. The manifest declares nothing for
//! it: the controller serves a module's UI from that directory. It carries this crate's version.

use async_trait::async_trait;
use mythos_logic_compiler::{check_project, DataBlock, DataLayout, Diagnostic, Sources};
use mythos_logic_st::ast::PouKind;
use mythos_module::protocol::{
    HttpCall, HttpReply, ModuleKind, ModuleManifest, RouteDecl, RouteScope, PROTOCOL_VERSION,
};
use mythos_module::{Events, Service};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use tokio::sync::Mutex;

pub const MODULE_ID: &str = "org.mythos.data";
/// The module's name in URLs and its data directory: `/api/v1/projects/:id/data/…`.
pub const PROVIDES: &str = "data";
/// Sent on the telemetry stream after each write, so open editors follow.
pub const DATA_CHANGED_EVENT: &str = "DATA_CHANGED";

const TYPES_DIR: &str = "types";
/// The project's library, the logic module's, from the project's directory: read, never
/// written.
const LIBRARY_DIR: &[&str] = &["logic", "library"];
/// The name the library has in a diagnostic, relative to the project.
const LIBRARY_NAME: &str = "logic/library";
const BLOCKS_FILE: &str = "blocks.json";
/// The extension of a type file, exactly.
const TYPE_EXTENSION: &str = ".st";
const GRAPHIC_EXTENSION: &str = ".xml";
/// In the data directory, the file whose lock every write holds, so that two processes serving
/// one project (a hot swap starts the new one before the old one stops) never check and write
/// at the same time: each would check the state it read, write a different file, and leave
/// files that do not check. It ends in `.tmp`, so a device's plant slice leaves it out. It is
/// made by the first write and never removed: removing a lock file lets two writers each lock
/// a different file.
pub const LOCK_FILE: &str = ".lock.tmp";

/// Names that are a device on Windows whatever follows them: `CON.st` is the console there.
/// Compared without regard to case, on every OS.
const DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
    "COM8", "COM9", "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// The longest type name: it becomes a file name.
const MAX_NAME: usize = 64;

// -----------------------------------------------------------------------------
// What is stored
// -----------------------------------------------------------------------------

/// `blocks.json`. Unknown keys are refused, so a file written by a newer module is not read
/// as less than it says.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlocksFile {
    pub blocks: Vec<BlockEntry>,
}

/// One data block of the project, in declaration order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlockEntry {
    pub name: String,
    /// The name of its type: a structure type of the project, or a function block of the
    /// project's library.
    #[serde(rename = "type")]
    pub ty: String,
    /// Whether the runtime keeps its value across a restart.
    pub retain: bool,
}

/// A project's types and blocks as read: each type as `(stem, text)`, sorted by file name in
/// byte order.
#[derive(Debug, Clone, Default)]
struct State {
    types: Vec<(String, String)>,
    /// Type files by the file rule whose bytes are not UTF-8 text (a copy saved by hand in
    /// another encoding), each as `(stem, why)`. Such a state does not check; the file can
    /// still be replaced or deleted by its route.
    unreadable: Vec<(String, String)>,
    blocks: Vec<BlockEntry>,
    /// Each function block a source of the project's library declares, as `(its name as
    /// declared, the stem of its source)`, by source in byte order and then as declared. A
    /// name is here once, without regard to case: the first declaration is the one a block is
    /// an instance of, and a second is the library's mistake, which the logic module tells.
    function_blocks: Vec<(String, String)>,
    /// Why the library could not be listed, when it could not: which function blocks it
    /// declares is then not known, and a block whose type is no type of the project does not
    /// check, with this.
    library_unreadable: Option<String>,
    /// The library sources that could not be read, each as `(stem, why)`: what they declare
    /// is not known, so [`State::function_blocks`] is then only what the others declare.
    library_unread: Vec<(String, String)>,
}

impl State {
    /// The function block of the library that `block` is an instance of, as `(name, stem)`:
    /// when its type is no type of the project and the library declares a function block of
    /// that name. A type of the project comes first, so a block never changes what it is
    /// because the library gained a function block.
    fn instance_of(&self, block: &BlockEntry) -> Option<&(String, String)> {
        if self.find_stem(&block.ty).is_some() {
            return None;
        }
        self.function_blocks
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(&block.ty))
    }

    /// Why the function blocks the library declares are not all known, when they are not: the
    /// library could not be listed, or sources of it could not be read.
    fn library_problem(&self) -> Option<String> {
        if let Some(why) = &self.library_unreadable {
            return Some(format!("{LIBRARY_NAME} cannot be read ({why})"));
        }
        if self.library_unread.is_empty() {
            return None;
        }
        Some(
            self.library_unread
                .iter()
                .map(|(stem, why)| {
                    format!("{LIBRARY_NAME}/{stem}{TYPE_EXTENSION} cannot be read ({why})")
                })
                .collect::<Vec<_>>()
                .join("; "),
        )
    }

    /// The stem of every type file, readable or not, by file name in byte order.
    fn stems(&self) -> Vec<&str> {
        let mut all: Vec<&str> = self
            .types
            .iter()
            .chain(&self.unreadable)
            .map(|(s, _)| s.as_str())
            .collect();
        all.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
        all
    }

    /// The stored stem of type `name`: the exact spelling when one is stored (two spellings
    /// can only be there by hand, on a file system that tells case apart), otherwise the one
    /// that differs only in case.
    fn find_stem(&self, name: &str) -> Option<String> {
        let all = self.stems();
        all.iter()
            .find(|s| **s == name)
            .or_else(|| all.iter().find(|s| s.eq_ignore_ascii_case(name)))
            .map(|s| s.to_string())
    }
}

type Refusal = (u16, Value);

fn error(status: u16, message: impl ToString) -> Refusal {
    (status, json!({ "error": message.to_string() }))
}

fn refused_with(status: u16, message: impl ToString, diagnostics: &[Diagnostic]) -> Refusal {
    (
        status,
        json!({ "error": message.to_string(), "diagnostics": diagnostics }),
    )
}

/// What is wrong with `name` as a type name, as the message of the refusal; `None` when it is
/// one. A type name is an identifier (ASCII letters, digits and `_`, not beginning with a
/// digit, no `__`, not ending in `_`) of at most 64 characters, and never a device name of
/// Windows.
pub fn type_name_problem(name: &str) -> Option<String> {
    let mut chars = name.chars();
    let identifier = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !name.contains("__")
        && !name.ends_with('_')
        && name.len() <= MAX_NAME;
    if !identifier {
        return Some(format!(
            "'{name}' is not a type name: a letter or '_' first, then letters, digits and single underscores, not ending in '_', at most 64"
        ));
    }
    if DEVICE_NAMES.iter().any(|d| d.eq_ignore_ascii_case(name)) {
        return Some(format!(
            "'{name}' cannot be a type name: it is a device name on Windows (CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to LPT9)"
        ));
    }
    None
}

/// The type a file in `types/` holds, by the file rule: its stem when the file is named
/// `<type name>.st`, `None` for any other name.
pub fn type_file_stem(file_name: &str) -> Option<&str> {
    let stem = file_name.strip_suffix(TYPE_EXTENSION)?;
    type_name_problem(stem).is_none().then_some(stem)
}

/// The name a type's source has in diagnostics: relative to the project.
fn source_name(stem: &str) -> String {
    format!("data/types/{stem}{TYPE_EXTENSION}")
}

/// The type files: `(readable, unreadable)`, see [`State`].
type TypeFiles = (Vec<(String, String)>, Vec<(String, String)>);

fn read_types(data: &Path) -> Result<TypeFiles, Refusal> {
    let dir = data.join(TYPES_DIR);
    let fail = |path: &Path, e: std::io::Error| error(500, format!("{}: {e}", path.display()));
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), Vec::new())),
        Err(e) => return Err(fail(&dir, e)),
    };
    let mut types = Vec::new();
    let mut unreadable = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| fail(&dir, e))?;
        let path = entry.path();
        // Not followed: a link is not a regular file directly in `types/`.
        let kind = entry.file_type().map_err(|e| fail(&path, e))?;
        if !kind.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(stem) = file_name.to_str().and_then(type_file_stem) else {
            continue;
        };
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            // Removed since it was listed: it is not there.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(fail(&path, e)),
        };
        match String::from_utf8(bytes) {
            Ok(text) => types.push((stem.to_string(), text)),
            Err(e) => unreadable.push((
                stem.to_string(),
                format!("it is not UTF-8 text ({})", e.utf8_error()),
            )),
        }
    }
    sort_types(&mut types);
    sort_types(&mut unreadable);
    Ok((types, unreadable))
}

fn read_blocks(data: &Path) -> Result<Vec<BlockEntry>, Refusal> {
    let path = data.join(BLOCKS_FILE);
    match std::fs::read(&path) {
        Ok(bytes) => {
            mythos_module::raw_value::refuse_in_file(&path.display().to_string(), &bytes)
                .map_err(|why| error(500, why))?;
            serde_json::from_slice::<BlocksFile>(&bytes)
                .map(|f| f.blocks)
                .map_err(|e| {
                    error(
                        500,
                        format!(
                            "{} cannot be read as the project's data blocks: {e}",
                            path.display()
                        ),
                    )
                })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(error(500, format!("{}: {e}", path.display()))),
    }
}

/// Whether `name` is a library source's name as the logic module takes one: a letter, then
/// letters, digits or `_`, at most 64, and never a device name of Windows. The two modules may
/// not depend on each other, so the rule is written twice; a test of the logic module pins
/// them together.
fn library_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && name.len() <= MAX_NAME
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !DEVICE_NAMES.iter().any(|d| d.eq_ignore_ascii_case(name))
}

/// The library source a file in `logic/library/` holds, by the logic module's file rule: its
/// stem when the file is named `<library source name>.st`, `None` for any other name.
pub fn library_source_stem(file_name: &str) -> Option<&str> {
    let stem = file_name.strip_suffix(TYPE_EXTENSION)?;
    library_name(stem).then_some(stem)
}

/// The function blocks a library declares and the sources of it that could not be read.
type LibraryRead = (Vec<(String, String)>, Vec<(String, String)>);

/// The function blocks the project's library declares ([`State::function_blocks`]) with the
/// sources that could not be read ([`State::library_unread`]), or why the library could not
/// be listed. A source is read as far as the parser reads it: one with a mistake still
/// declares the function blocks the parser found. What a source that is not text, or that
/// cannot be read, declares is not known, and it is answered as that.
fn read_function_blocks(data: &Path) -> Result<LibraryRead, String> {
    let Some(project) = data.parent() else {
        return Err(format!(
            "{}: the module's data directory has no parent, so the project's library cannot be found",
            data.display()
        ));
    };
    let dir = LIBRARY_DIR
        .iter()
        .fold(project.to_path_buf(), |d, part| d.join(part));
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), Vec::new())),
        Err(e) => return Err(e.to_string()),
    };
    let mut sources = Vec::new();
    let mut unread = Vec::new();
    let mut found: Vec<(String, String)> = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        // Not followed: a link is not a regular file directly in the library.
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else {
            continue;
        };
        let (stem, graphic) = if let Some(stem) = library_source_stem(file_name) {
            (stem, false)
        } else if let Some(stem) = file_name
            .strip_suffix(GRAPHIC_EXTENSION)
            .filter(|s| library_name(s))
        {
            (stem, true)
        } else {
            continue;
        };
        match std::fs::read_to_string(entry.path()) {
            Ok(text) => {
                if graphic {
                    let one = [(file_name, text.as_str())];
                    let blocks =
                        mythos_logic_compiler::library_blocks(&mythos_logic_compiler::Sources {
                            tc6_library: &one,
                            ..Default::default()
                        })
                        .map_err(|d| format!("{}: {d:?}", file_name))?;
                    for block in blocks.into_iter().filter(|b| b.function_block) {
                        if !found
                            .iter()
                            .any(|(n, _)| n.eq_ignore_ascii_case(&block.name))
                        {
                            found.push((block.name, stem.to_string()));
                        }
                    }
                } else {
                    sources.push((stem.to_string(), text));
                }
            }
            Err(e) => unread.push((stem.to_string(), e.to_string())),
        }
    }
    sort_types(&mut sources);
    sort_types(&mut unread);
    for (stem, text) in sources {
        let (read, _) =
            mythos_logic_st::parser::Parser::new(mythos_logic_st::lexer::tokens(&text)).source();
        for pou in read
            .pous
            .iter()
            .filter(|p| p.kind == PouKind::FunctionBlock)
        {
            if !found.iter().any(|(n, _)| n.eq_ignore_ascii_case(&pou.name)) {
                found.push((pou.name.clone(), stem.clone()));
            }
        }
    }
    Ok((found, unread))
}

fn read_state(data: &Path) -> Result<State, Refusal> {
    let blocks = read_blocks(data)?;
    let (types, unreadable) = read_types(data)?;
    let (function_blocks, library_unread, library_unreadable) = match read_function_blocks(data) {
        Ok((found, unread)) => (found, unread, None),
        Err(why) => (Vec::new(), Vec::new(), Some(why)),
    };
    Ok(State {
        types,
        unreadable,
        blocks,
        function_blocks,
        library_unreadable,
        library_unread,
    })
}

/// Sort types by file name in byte order. The stems are compared: every file name is its stem
/// followed by `.st`, and `.` sorts before every character a stem may hold, so the two orders
/// are one.
fn sort_types(types: &mut [(String, String)]) {
    types.sort_by(|(a, _), (b, _)| a.as_bytes().cmp(b.as_bytes()));
}

/// Check `state` with the compiler, as the logic module compiles programs in it: its types as
/// the library, its blocks as the data. Each block that is an instance of a structure type
/// laid out, in declaration order.
///
/// A block that is an instance of a function block of the library ([`State::instance_of`]) is
/// checked by its name and by the function block being declared: the compiler is given, in
/// place of the library source, a function block of that name with no variable, so the
/// library is not compiled here. What the compiler lays out for it is that empty stand-in's
/// and is left out of the answer: its layout is not known here.
fn check(state: &State) -> Result<Vec<DataLayout>, Vec<Diagnostic>> {
    if !state.unreadable.is_empty() {
        return Err(state
            .unreadable
            .iter()
            .map(|(stem, why)| {
                let name = source_name(stem);
                let mut d =
                    Diagnostic::whole(format!("{name} cannot be read as a type's source: {why}"));
                d.source = Some(name);
                d
            })
            .collect());
    }
    // A type that is no type of the project, and no function block of what was read of the
    // library, while the library or a source of it could not be read: whether it is a
    // function block there is not known, and that is the reason given.
    if let Some(why) = state.library_problem() {
        let unknown: Vec<Diagnostic> = state
            .blocks
            .iter()
            .filter(|b| state.find_stem(&b.ty).is_none() && state.instance_of(b).is_none())
            .map(|b| {
                Diagnostic::whole(format!(
                    "data block '{}' is a {}, which is no type of the project; whether it is a function block of the library is not known: {why}",
                    b.name, b.ty
                ))
            })
            .collect();
        if !unknown.is_empty() {
            return Err(unknown);
        }
    }
    // One stand-in source for each library source that declares a function block some block
    // is an instance of, each function block once; and for a function block a block is named
    // as, so that the name is refused here as the logic module refuses it with the library.
    let named = state.function_blocks.iter().filter(|(name, _)| {
        state
            .blocks
            .iter()
            .any(|b| b.name.eq_ignore_ascii_case(name))
    });
    let wanted = state
        .blocks
        .iter()
        .filter_map(|b| state.instance_of(b))
        .chain(named);
    let stands = stand_ins(wanted);
    let names: Vec<String> = state.types.iter().map(|(s, _)| source_name(s)).collect();
    let mut library: Vec<(&str, &str)> = names
        .iter()
        .zip(&state.types)
        .map(|(n, (_, text))| (n.as_str(), text.as_str()))
        .collect();
    library.extend(stands.iter().map(|(n, t)| (n.as_str(), t.as_str())));
    let data: Vec<DataBlock> = state
        .blocks
        .iter()
        .map(|b| DataBlock {
            name: &b.name,
            ty: &b.ty,
        })
        .collect();
    let mut layouts = check_project(&Sources {
        library: &library,
        data: &data,
        ..Default::default()
    })
    .map_err(|found| of_whole_stand_ins(found, &stands))?;
    layouts.retain(|l| {
        !state
            .blocks
            .iter()
            .any(|b| b.name.eq_ignore_ascii_case(&l.name) && state.instance_of(b).is_some())
    });
    Ok(layouts)
}

/// The stand-in sources of `function_blocks`, each `(name, stem)`: per library source, a
/// function block of each name with no variable, under the source's own name. A name is stood
/// in for once.
fn stand_ins<'a>(
    function_blocks: impl Iterator<Item = &'a (String, String)>,
) -> Vec<(String, String)> {
    let mut stands: Vec<(String, String)> = Vec::new();
    let mut stood: Vec<&str> = Vec::new();
    for (name, stem) in function_blocks {
        if stood.iter().any(|n| n.eq_ignore_ascii_case(name)) {
            continue;
        }
        stood.push(name);
        let text = format!("FUNCTION_BLOCK {name}\nEND_FUNCTION_BLOCK\n");
        let source = format!("{LIBRARY_NAME}/{stem}{TYPE_EXTENSION}");
        match stands.iter_mut().find(|(s, _)| *s == source) {
            Some((_, all)) => all.push_str(&text),
            None => stands.push((source, text)),
        }
    }
    stands
}

/// `found` with each diagnostic raised in a stand-in said of the whole library source: the
/// stand-in's lines are not the source's, so a line and a column would point at nothing.
fn of_whole_stand_ins(mut found: Vec<Diagnostic>, stands: &[(String, String)]) -> Vec<Diagnostic> {
    for d in &mut found {
        if stands
            .iter()
            .any(|(name, _)| d.source.as_deref() == Some(name))
        {
            let mut whole = Diagnostic::whole(std::mem::take(&mut d.message));
            whole.source = d.source.take();
            *d = whole;
        }
    }
    found
}

/// The function blocks a block's type may be, of those the library declares: one that no type
/// of the project hides (a type of the project comes first) and that can be a block's type at
/// all, which a function block named as the standard's or a keyword cannot.
fn offered(state: &State) -> Vec<&(String, String)> {
    let free: Vec<&(String, String)> = state
        .function_blocks
        .iter()
        .filter(|(name, _)| state.find_stem(name).is_none())
        .collect();
    let stands = |of: &[&(String, String)]| {
        let stands = stand_ins(of.iter().copied());
        let library: Vec<(&str, &str)> = stands
            .iter()
            .map(|(n, t)| (n.as_str(), t.as_str()))
            .collect();
        check_project(&Sources {
            library: &library,
            ..Default::default()
        })
        .is_ok()
    };
    // All at once when all stand; each alone only when one does not.
    if stands(&free) {
        return free;
    }
    free.into_iter().filter(|f| stands(&[*f])).collect()
}

/// Each block of `state` as an answer gives it: with its layout, size and members when the
/// state checked (`layouts`), with only its name, type and retain when it did not. A block
/// that is an instance of a function block of the library has `instance`, the library source
/// that declares the function block, and never a layout, size or members.
fn blocks_json(state: &State, layouts: Option<&[DataLayout]>) -> Vec<Value> {
    state
        .blocks
        .iter()
        .map(|b| {
            let mut out = json!({ "name": b.name, "type": b.ty, "retain": b.retain });
            if let (Some((_, stem)), Some(fields)) = (state.instance_of(b), out.as_object_mut()) {
                fields.insert("instance".into(), json!({ "source": stem }));
            }
            let laid = layouts.and_then(|l| l.iter().find(|d| d.name.eq_ignore_ascii_case(&b.name)));
            if let (Some(d), Some(fields)) = (laid, out.as_object_mut()) {
                fields.insert("layout".into(), json!(d.layout));
                fields.insert("size".into(), json!(d.size));
                fields.insert(
                    "members".into(),
                    Value::Array(
                        d.members
                            .iter()
                            .map(|m| {
                                json!({ "name": m.name, "type": m.ty, "offset": m.offset, "size": m.size })
                            })
                            .collect(),
                    ),
                );
            }
            out
        })
        .collect()
}

/// `answer`, the answer of `GET /blocks` or `POST /check`, with what a block's type may be
/// besides a type of the project: `function_blocks`, the function blocks of the library a
/// block may be an instance of ([`offered`]), or `null` when the library could not be listed.
/// `library_problem` says why whenever they are not all known: with `null`, and with a list
/// that is only what the sources that could be read declare.
fn listing(state: &State, mut answer: Value) -> Value {
    answer["function_blocks"] = match &state.library_unreadable {
        None => offered(state)
            .into_iter()
            .map(|(name, stem)| json!({ "name": name, "source": stem }))
            .collect(),
        Some(_) => Value::Null,
    };
    if let Some(why) = state.library_problem() {
        answer["library_problem"] = json!(why);
    }
    answer
}

/// A state that checked, with its layouts.
type Checked<'a> = (&'a State, &'a [DataLayout]);

/// The blocks of `after` that are not laid out as they were `before` the write, new ones among
/// them, in declaration order; `null` when the state before did not check, since what it was
/// is not known. A block that is an instance of a function block has no layout here, so it is
/// one of them unless it was an instance of that function block before: a block that was
/// laid out and is now an instance is not what the programs built with it hold.
fn changed(before: Option<Checked>, after: Checked) -> Value {
    let Some((old, old_layouts)) = before else {
        return Value::Null;
    };
    let (new, new_layouts) = after;
    let layout_of = |layouts: &'_ [DataLayout], name: &str| {
        layouts
            .iter()
            .find(|l| l.name.eq_ignore_ascii_case(name))
            .map(|l| l.layout.clone())
    };
    let same = |b: &BlockEntry| {
        let Some(was) = old
            .blocks
            .iter()
            .find(|o| o.name.eq_ignore_ascii_case(&b.name))
        else {
            return false;
        };
        match (new.instance_of(b), old.instance_of(was)) {
            (Some((now, _)), Some((then, _))) => now.eq_ignore_ascii_case(then),
            (None, None) => layout_of(new_layouts, &b.name) == layout_of(old_layouts, &was.name),
            _ => false,
        }
    };
    Value::Array(
        new.blocks
            .iter()
            .filter(|b| !same(b))
            .map(|b| json!(b.name))
            .collect(),
    )
}

/// What `text`, the source of type `name`, declares besides the type `name` itself, as the
/// message of the refusal; `None` when it declares that one type and nothing else.
fn declaration_problem(name: &str, text: &str) -> Option<String> {
    let (read, _) =
        mythos_logic_st::parser::Parser::new(mythos_logic_st::lexer::tokens(text)).source();
    let mut items: Vec<((u32, u32), String)> = read
        .types
        .iter()
        .map(|t| ((t.span.line, t.span.col), format!("type {}", t.name)))
        .collect();
    items.extend(read.pous.iter().map(|p| {
        let kind = match p.kind {
            PouKind::Function => "function",
            PouKind::FunctionBlock => "function block",
            PouKind::Program => "program",
        };
        ((p.span.line, p.span.col), format!("{kind} {}", p.name))
    }));
    items.sort_by_key(|(at, _)| *at);
    let items: Vec<String> = items.into_iter().map(|(_, i)| i).collect();
    if items == [format!("type {name}")] && read.lost.is_empty() {
        return None;
    }
    let said = if items.is_empty() {
        "nothing".to_string()
    } else {
        items.join(", ")
    };
    Some(format!(
        "the source of type '{name}' must declare the type {name} and nothing else; it declares {said}"
    ))
}

/// Write a file whole or not at all: a temporary beside it, named for this process (during a
/// hot swap two processes may write) and ending in `.tmp` (left out of a device's plant
/// slice), synced, then renamed over the file.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), Refusal> {
    let fail = |p: &Path, e: std::io::Error| error(500, format!("{}: {e}", p.display()));
    let Some(tmp) = temporary_path(path) else {
        return Err(error(500, format!("{}: not a file's path", path.display())));
    };
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| fail(dir, e))?;
    }
    // A temporary of this name left by an earlier process of the same pid is removed, and the
    // temporary is then made new: never opened where it is, since whatever is at that name (a
    // link, say) would be written through, outside this directory.
    match std::fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(fail(&tmp, e)),
    }
    let mut made = false;
    let written = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        made = true;
        f.write_all(bytes)?;
        f.sync_all()
    })();
    if let Err(e) = written.and_then(|()| std::fs::rename(&tmp, path)) {
        let mut message = format!("{}: {e}", path.display());
        if made {
            if let Err(r) = std::fs::remove_file(&tmp) {
                message.push_str(&format!("; {} is left: {r}", tmp.display()));
            }
        }
        return Err(error(500, message));
    }
    Ok(())
}

/// The temporary a write of `path` goes through: beside it, `.<file>.<pid>.tmp`. The pid keeps
/// two processes (during a hot swap) from writing one temporary; the `.tmp` ending keeps it
/// out of a device's plant slice.
fn temporary_path(path: &Path) -> Option<PathBuf> {
    let (dir, file) = (path.parent()?, path.file_name()?);
    Some(dir.join(format!(
        ".{}.{}.tmp",
        file.to_string_lossy(),
        std::process::id()
    )))
}

/// Hold the lock of [`LOCK_FILE`] in `data` until the file returned is dropped. The lock is
/// the operating system's, so it holds between processes; it waits while another holds it.
fn lock_writes(data: &Path) -> Result<std::fs::File, Refusal> {
    let path = data.join(LOCK_FILE);
    let fail = |e: std::io::Error| error(500, format!("{}: {e}", path.display()));
    std::fs::create_dir_all(data).map_err(|e| error(500, format!("{}: {e}", data.display())))?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(fail)?;
    file.lock().map_err(fail)?;
    Ok(file)
}

/// `blocks.json` as the documented literal has it (ADR-014 §2.8, the D3 contract §1.1): one
/// block a line, in declaration order.
///
/// ```json
/// {
///   "blocks": [
///     { "name": "Recipe", "type": "RecipeData", "retain": false },
///     { "name": "Line", "type": "LineState", "retain": true }
///   ]
/// }
/// ```
pub fn blocks_file_text(blocks: &[BlockEntry]) -> String {
    if blocks.is_empty() {
        return "{\n  \"blocks\": []\n}\n".to_string();
    }
    let lines: Vec<String> = blocks
        .iter()
        .map(|b| {
            format!(
                "    {{ \"name\": {}, \"type\": {}, \"retain\": {} }}",
                Value::from(b.name.as_str()),
                Value::from(b.ty.as_str()),
                b.retain
            )
        })
        .collect();
    format!("{{\n  \"blocks\": [\n{}\n  ]\n}}\n", lines.join(",\n"))
}

fn save_blocks(data: &Path, blocks: &[BlockEntry]) -> Result<(), Refusal> {
    write_atomic(&data.join(BLOCKS_FILE), blocks_file_text(blocks).as_bytes())
}

// -----------------------------------------------------------------------------
// Routes
// -----------------------------------------------------------------------------

fn route(
    method: &str,
    path: &str,
    role: &str,
    tool: &str,
    summary: &str,
    body: Option<Value>,
) -> RouteDecl {
    RouteDecl {
        method: method.into(),
        path: path.into(),
        scope: RouteScope::Project,
        role: Some(role.into()),
        tool: tool.into(),
        summary: summary.into(),
        body,
        query: Default::default(),
        needs: Vec::new(),
        answer: None,
    }
}

/// What `mythos-module-data --manifest` prints.
pub fn manifest() -> ModuleManifest {
    ModuleManifest {
        protocol: PROTOCOL_VERSION,
        id: MODULE_ID.into(),
        name: "Data".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        kind: ModuleKind::Service,
        provides: PROVIDES.into(),
        description: "User types and data blocks of a project: stored, checked with the compiler, laid out; the logic module builds programs with them".into(),
        capabilities: vec![],
        config_schema: Value::Null,
        always_on: false,
        profile: Value::Null,
        routes: vec![
            route("GET", "/types", "viewer", "list_data_types",
                "The project's user types, by name, in the order of their file names. Reads only; nothing is written, built or loaded.", None),
            route("GET", "/types/:type", "viewer", "get_data_type",
                "A user type's Structured Text source: one TYPE … END_TYPE declaring that type. Reads only; nothing is written, built or loaded.", None),
            route("PUT", "/types/:type", "engineer", "save_data_type",
                "Make or replace a user type: writes its source, one TYPE … END_TYPE declaring the type of the path's name exactly and nothing else (a structure, or a name for an array type), to its own file. The project's types and data blocks are checked with the compiler first, with this source in; if they do not check, nothing is written and the answer gives the diagnostics. Answers each data block with its layout, and 'changed': the blocks whose layout this changed (null when the stored state did not check; an instance of a function block is not laid out here and is listed only when it was not that instance before). A new type named as a function block of the project's library that a data block is an instance of is refused, with nothing written. Nothing is built or loaded: programs built with an old layout must be built again in the logic module.",
                Some(json!({
                    "type": "object",
                    "required": ["source"],
                    "properties": { "source": { "type": "string", "description": "Structured Text: TYPE <name> : STRUCT … END_STRUCT; END_TYPE" } }
                }))),
            route("DELETE", "/types/:type", "engineer", "delete_data_type",
                "Remove a user type's file. Refused while a data block has the type, or when the project's types and data blocks would not check without it; then nothing is removed. The data module cannot see programs: one that declares a variable of the type no longer compiles. Nothing is built or loaded.", None),
            route("GET", "/blocks", "viewer", "list_data_blocks",
                "The project's data blocks in declaration order, and whether the project's types and data blocks check ('ok', with the compiler's diagnostics). When they check, each block has its layout hash, size and top-level members (name, type, offset, size); when they do not, a block has only its name, type and retain. A block whose type is a function block of the project's library has 'instance' (the library source declaring it) and never a layout, size or members: it is laid out when a program is built. 'function_blocks' lists the function blocks of the project's library a block can be an instance of, each a type a block may have besides a type of the project: a name once (its first declaration), none that a type of the project hides, none named as the standard's or a keyword. It is null, with 'library_problem' saying why, when the library could not be listed; when a library source could not be read, 'library_problem' names it and the list is only what the other sources declare. Reads only; nothing is written, built or loaded.", None)
                .answering(json!({
                    "type": "object",
                    "properties": {
                        "ok": { "type": "boolean", "description": "Whether the project's types and data blocks check" },
                        "diagnostics": { "type": "array", "description": "The compiler's, when they do not check" },
                        "blocks": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "name": { "type": "string" },
                                    "type": { "type": "string" },
                                    "retain": { "type": "boolean" },
                                    "instance": {
                                        "type": "object",
                                        "description": "Only when the type is a function block of the project's library; the block then has no layout, size or members here",
                                        "properties": { "source": { "type": "string", "description": "The library source that declares the function block" } },
                                        "required": ["source"]
                                    },
                                    "layout": { "type": "string", "description": "Its layout hash; with size and members, only when ok and the type is a structure type" },
                                    "size": { "type": "integer" },
                                    "members": {
                                        "type": "array",
                                        "items": {
                                            "type": "object",
                                            "properties": {
                                                "name": { "type": "string" },
                                                "type": { "type": "string" },
                                                "offset": { "type": "integer" },
                                                "size": { "type": "integer" }
                                            },
                                            "required": ["name", "type", "offset", "size"]
                                        }
                                    }
                                },
                                "required": ["name", "type", "retain"]
                            }
                        },
                        "function_blocks": {
                            "type": ["array", "null"],
                            "description": "The function blocks the project's library declares; null when the library could not be listed",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "name": { "type": "string" },
                                    "source": { "type": "string", "description": "The library source that declares it" }
                                },
                                "required": ["name", "source"]
                            }
                        },
                        "library_problem": { "type": "string", "description": "Why the library could not be listed; only then" }
                    },
                    "required": ["ok", "diagnostics", "blocks", "function_blocks"]
                })),
            route("PUT", "/blocks/:block", "engineer", "save_data_block",
                "Make or replace a data block: a named instance of a structure type of the project, shared by the programs that declare it in VAR_EXTERNAL, and whether the runtime retains it. The type may instead be a function block that a source of the project's library (the logic module's) declares: the block is then that instance's memory, the one program that calls it writes all of it, and another program reads its outputs by declaring it VAR_EXTERNAL CONSTANT; such a block is answered with 'instance' and without a layout, which it gets when a program is built. A function block of a package or of the standard library is not taken. Writes blocks.json, a new block appended, a replaced one in its place. The project's types and data blocks are checked with the compiler first; if they do not check, nothing is written and the answer gives the diagnostics. Answers each data block with its layout, and 'changed': the blocks whose layout this changed or that are new (null when the stored state did not check); an instance of a function block is not laid out here, and is listed when it is new or was not an instance of that function block before, a block that had a layout among them. Nothing is built or loaded.",
                Some(json!({
                    "type": "object",
                    "required": ["type", "retain"],
                    "additionalProperties": false,
                    "properties": {
                        "type": { "type": "string", "description": "A structure type of the project, or a function block declared in a source of the project's library" },
                        "retain": { "type": "boolean", "description": "Whether the runtime keeps its value across a restart" }
                    }
                }))),
            route("DELETE", "/blocks/:block", "engineer", "delete_data_block",
                "Remove a data block from blocks.json. Refused, with nothing written, when the project's types and data blocks would not check without it. A program that declares it in VAR_EXTERNAL no longer compiles. Nothing is built or loaded.", None),
            route("POST", "/check", "viewer", "check_data",
                "Check the project's types and data blocks with the compiler, without saving anything: the stored state, or with 'type' and 'source' (both or neither) that one type's source put in, new or replacing. Answers 'ok', the diagnostics, the blocks (with their layouts when it checks) and 'function_blocks' as list_data_blocks does. Nothing is written, built or loaded.",
                Some(json!({
                    "type": "object",
                    "properties": {
                        "type": { "type": "string", "description": "A type's name; give source with it" },
                        "source": { "type": "string", "description": "That type's source; give type with it" }
                    }
                }))),
        ],
    }
}

fn body<T: for<'de> Deserialize<'de>>(call: &HttpCall) -> Result<T, Refusal> {
    serde_json::from_value(call.body.clone().unwrap_or(Value::Null))
        .map_err(|e| error(400, format!("the body is not what this route takes: {e}")))
}

#[derive(Deserialize)]
struct SourceBody {
    source: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BlockBody {
    #[serde(rename = "type")]
    ty: String,
    retain: bool,
}

#[derive(Deserialize, Default)]
struct CheckBody {
    #[serde(default, rename = "type")]
    ty: Option<String>,
    #[serde(default)]
    source: Option<String>,
}

/// What one call answers, and the event it sends.
type Served = (Result<Value, Refusal>, Option<Value>);

/// The data service. Every call is serialized: each write is a read-check-write of the whole
/// state, and the server forwards requests concurrently. A write also holds the lock of
/// [`LOCK_FILE`], which another process serving the same directory waits on.
#[derive(Default)]
pub struct Data {
    writes: Mutex<()>,
}

impl Data {
    /// Answer `call`, with the data of the [`DATA_CHANGED_EVENT`] to send when it changed
    /// something. [`Service::handle`] is this, with the event sent.
    pub async fn serve(&self, call: &HttpCall) -> (HttpReply, Option<Value>) {
        let Some(data) = call.data_dir.as_ref().map(PathBuf::from) else {
            return (
                HttpReply::error(500, "the server gave the data module no data directory"),
                None,
            );
        };
        // A type's name becomes a file name: nothing but a type name gets that far.
        if let Some(name) = call.params.get("type") {
            if let Some(problem) = type_name_problem(name) {
                return (HttpReply::error(400, problem), None);
            }
        }
        let _guard = self.writes.lock().await;
        // A write also holds the lock between processes (see [`LOCK_FILE`]). A read does not:
        // it writes nothing, and makes no file.
        let reads = call.method == "GET" || (call.method == "POST" && call.route == "/check");
        let _lock = if reads {
            None
        } else {
            match lock_writes(&data) {
                Ok(file) => Some(file),
                Err((status, body)) => return (HttpReply::json(status, body), None),
            }
        };
        let (result, event) = self.handle_in(call, &data);
        let reply = match result {
            Ok(body) => HttpReply::json(200, body),
            Err((status, body)) => HttpReply::json(status, body),
        };
        (reply, event)
    }

    fn handle_in(&self, call: &HttpCall, data: &Path) -> Served {
        let project = call.project.clone().unwrap_or_default();
        let event = |what: &str, name: &str, change: &str| {
            Some(json!({ "project": project, "what": what, "name": name, "change": change }))
        };
        let param = |p: &str| call.params.get(p).map(String::as_str).unwrap_or("");
        match (call.method.as_str(), call.route.as_str()) {
            // Every route reads the whole state first, so a blocks.json that cannot be read is
            // said by every one of them, never passed over.
            ("GET", "/types") => (
                read_state(data).map(|state| {
                    json!({ "types": state.stems().iter().map(|n| json!({ "name": n })).collect::<Vec<_>>() })
                }),
                None,
            ),
            ("GET", "/types/:type") => (
                read_state(data).and_then(|state| {
                    let stem = find_type(&state, param("type"))?;
                    match state.types.iter().find(|(s, _)| *s == stem) {
                        Some((_, text)) => Ok(json!({ "name": stem, "source": text })),
                        // Its bytes are not text: there is no source to give.
                        None => {
                            let path = data.join(TYPES_DIR).join(format!("{stem}{TYPE_EXTENSION}"));
                            let why = state
                                .unreadable
                                .iter()
                                .find(|(s, _)| *s == stem)
                                .map_or("", |(_, why)| why.as_str());
                            Err(error(500, format!("{}: {why}", path.display())))
                        }
                    }
                }),
                None,
            ),
            ("PUT", "/types/:type") => {
                let name = param("type");
                match save_type(call, data, name) {
                    Ok(answer) => (Ok(answer), event("type", name, "saved")),
                    Err(r) => (Err(r), None),
                }
            }
            ("DELETE", "/types/:type") => match delete_type(data, param("type")) {
                Ok((stem, answer)) => (Ok(answer), event("type", &stem, "deleted")),
                Err(r) => (Err(r), None),
            },
            ("GET", "/blocks") => (
                read_state(data).map(|state| {
                    let (ok, diagnostics, layouts) = match check(&state) {
                        Ok(l) => (true, Vec::new(), Some(l)),
                        Err(d) => (false, d, None),
                    };
                    listing(
                        &state,
                        json!({ "ok": ok, "diagnostics": diagnostics,
                            "blocks": blocks_json(&state, layouts.as_deref()) }),
                    )
                }),
                None,
            ),
            ("PUT", "/blocks/:block") => {
                let name = param("block");
                match save_block(call, data, name) {
                    Ok(answer) => (Ok(answer), event("block", name, "saved")),
                    Err(r) => (Err(r), None),
                }
            }
            ("DELETE", "/blocks/:block") => match delete_block(data, param("block")) {
                Ok((name, answer)) => (Ok(answer), event("block", &name, "deleted")),
                Err(r) => (Err(r), None),
            },
            ("POST", "/check") => (check_route(call, data), None),
            (method, route) => (
                Err(error(404, format!("the data module has no route {method} {route}"))),
                None,
            ),
        }
    }
}

/// The stored stem of type `name` ([`State::find_stem`]), or the refusal that there is none.
fn find_type(state: &State, name: &str) -> Result<String, Refusal> {
    state
        .find_stem(name)
        .ok_or_else(|| error(404, format!("the project has no type '{name}'")))
}

fn same_spelling_or_refuse(existing: &str, name: &str, what: &str) -> Result<(), Refusal> {
    if existing == name {
        return Ok(());
    }
    Err(error(
        409,
        format!("the project already has a {what} '{existing}'; names that differ only in case are one name"),
    ))
}

/// `state` with type `name`'s source `text` put in, new or replacing the one of the same
/// spelling (another spelling is refused); and whether it is new.
/// A file that is not text is replaced like any other. A new type named as a function block
/// of the library that a block is an instance of is refused: a type of the project comes
/// first, so the block would become an instance of the type without anyone saying so.
fn with_type(mut state: State, name: &str, text: String) -> Result<(State, bool), Refusal> {
    let stored = state.find_stem(name);
    if let Some(existing) = &stored {
        same_spelling_or_refuse(existing, name, "type")?;
    }
    let instances: Vec<String> = state
        .blocks
        .iter()
        .filter(|b| b.ty.eq_ignore_ascii_case(name) && state.instance_of(b).is_some())
        .map(|b| format!("'{}'", b.name))
        .collect();
    if !instances.is_empty() {
        return Err(error(
            409,
            format!(
                "'{name}' is a function block of the library and the type of data block {}: a type of that name would change what those blocks are; delete them or give them another type first",
                instances.join(", ")
            ),
        ));
    }
    state.unreadable.retain(|(s, _)| s != name);
    match state.types.iter_mut().find(|(s, _)| s == name) {
        Some(stored) => stored.1 = text,
        None => {
            state.types.push((name.to_string(), text));
            sort_types(&mut state.types);
        }
    }
    Ok((state, stored.is_none()))
}

fn save_type(call: &HttpCall, data: &Path, name: &str) -> Result<Value, Refusal> {
    let given = body::<SourceBody>(call)?;
    let old = read_state(data)?;
    let before = check(&old).ok();
    let (new, created) = with_type(old.clone(), name, given.source.clone())?;
    let after = check(&new).map_err(|d| {
        refused_with(
            400,
            "with this source the project's types and data blocks do not check, and nothing was saved",
            &d,
        )
    })?;
    if let Some(problem) = declaration_problem(name, &given.source) {
        return Err(error(400, problem));
    }
    write_atomic(
        &data.join(TYPES_DIR).join(format!("{name}{TYPE_EXTENSION}")),
        given.source.as_bytes(),
    )?;
    Ok(json!({
        "name": name,
        "created": created,
        "blocks": blocks_json(&new, Some(&after)),
        "changed": changed(before.as_deref().map(|b| (&old, b)), (&new, &after)),
    }))
}

fn delete_type(data: &Path, name: &str) -> Result<(String, Value), Refusal> {
    let mut state = read_state(data)?;
    let stem = find_type(&state, name)?;
    let users: Vec<String> = state
        .blocks
        .iter()
        .filter(|b| b.ty.eq_ignore_ascii_case(&stem))
        .map(|b| format!("'{}'", b.name))
        .collect();
    if !users.is_empty() {
        return Err(error(
            409,
            format!(
                "type '{stem}' is the type of data block {}: delete those blocks or give them another type first",
                users.join(", ")
            ),
        ));
    }
    state.types.retain(|(s, _)| *s != stem);
    state.unreadable.retain(|(s, _)| *s != stem);
    let after = check(&state).map_err(|d| {
        refused_with(
            400,
            format!("without type '{stem}' the project's types and data blocks do not check, and it was not deleted"),
            &d,
        )
    })?;
    // The stored spelling, from the listing: never the request's, which on Linux could name
    // another file.
    let path = data.join(TYPES_DIR).join(format!("{stem}{TYPE_EXTENSION}"));
    std::fs::remove_file(&path).map_err(|e| error(500, format!("{}: {e}", path.display())))?;
    let answer = json!({ "deleted": stem, "blocks": blocks_json(&state, Some(&after)) });
    Ok((stem, answer))
}

fn save_block(call: &HttpCall, data: &Path, name: &str) -> Result<Value, Refusal> {
    let given = body::<BlockBody>(call)?;
    let mut state = read_state(data)?;
    let old = state.clone();
    let before = check(&old).ok();
    let entry = BlockEntry {
        name: name.to_string(),
        ty: given.ty,
        retain: given.retain,
    };
    let created = match state
        .blocks
        .iter()
        .position(|b| b.name.eq_ignore_ascii_case(name))
    {
        Some(k) => {
            same_spelling_or_refuse(&state.blocks[k].name, name, "data block")?;
            state.blocks[k] = entry;
            false
        }
        None => {
            state.blocks.push(entry);
            true
        }
    };
    let after = check(&state).map_err(|d| {
        refused_with(
            400,
            format!("data block '{name}' does not check and was not saved"),
            &d,
        )
    })?;
    save_blocks(data, &state.blocks)?;
    Ok(json!({
        "created": created,
        "blocks": blocks_json(&state, Some(&after)),
        "changed": changed(before.as_deref().map(|b| (&old, b)), (&state, &after)),
    }))
}

fn delete_block(data: &Path, name: &str) -> Result<(String, Value), Refusal> {
    let mut state = read_state(data)?;
    let Some(k) = state
        .blocks
        .iter()
        .position(|b| b.name.eq_ignore_ascii_case(name))
    else {
        return Err(error(
            404,
            format!("the project has no data block '{name}'"),
        ));
    };
    let stored = state.blocks.remove(k).name;
    let after = check(&state).map_err(|d| {
        refused_with(
            400,
            format!("without data block '{stored}' the project's types and data blocks do not check, and it was not deleted"),
            &d,
        )
    })?;
    save_blocks(data, &state.blocks)?;
    let answer = json!({ "deleted": stored, "blocks": blocks_json(&state, Some(&after)) });
    Ok((stored, answer))
}

fn check_route(call: &HttpCall, data: &Path) -> Result<Value, Refusal> {
    let given = match &call.body {
        None | Some(Value::Null) => CheckBody::default(),
        Some(_) => body::<CheckBody>(call)?,
    };
    let mut state = read_state(data)?;
    let mut extra = None;
    match (given.ty, given.source) {
        (None, None) => {}
        (Some(name), Some(source)) => {
            if let Some(problem) = type_name_problem(&name) {
                return Err(error(400, problem));
            }
            extra = declaration_problem(&name, &source);
            state = with_type(state, &name, source)?.0;
        }
        _ => return Err(error(400, "give both type and source, or neither")),
    }
    let (diagnostics, layouts) = match check(&state) {
        // The compiler's diagnostics win: the rule of one declaration is said only of a
        // source that checks, as a save says it.
        Ok(l) => match extra {
            Some(problem) => (vec![Diagnostic::whole(problem)], None),
            None => (Vec::new(), Some(l)),
        },
        Err(d) => (d, None),
    };
    Ok(listing(
        &state,
        json!({
            "ok": layouts.is_some(),
            "diagnostics": diagnostics,
            "blocks": blocks_json(&state, layouts.as_deref()),
        }),
    ))
}

#[async_trait]
impl Service for Data {
    async fn handle(&self, call: HttpCall, events: &Events) -> HttpReply {
        let (reply, event) = self.serve(&call).await;
        if let Some(data) = event {
            events.send(DATA_CHANGED_EVENT, data);
        }
        reply
    }
}

#[cfg(test)]
mod tests;
