//! Source-level declarations. Lower only a compiler copy so checks, builds and
//! dependency probes agree without changing saved sources or on-wire tag names.
use super::{given, of_source, pou, BlockEntry, Diagnostic, Project, Sources};
use mythos_logic_st::lexer::{tokens, Lexed, Tok, Token};
use std::collections::{BTreeMap, BTreeSet};

fn word(t: &Token) -> Option<&str> {
    if let Tok::Word(upper, _) = &t.tok {
        Some(upper)
    } else {
        None
    }
}
fn spelling(t: &Token) -> Option<&str> {
    if let Tok::Word(_, raw) = &t.tok {
        Some(raw)
    } else {
        None
    }
}
pub(super) fn valid_namespace(name: &str) -> bool {
    name.len() <= 64
        && name.split('.').all(|part| {
            super::valid_name(part)
                && super::type_name(part)
                && !mythos_logic_ir::is_keyword(&part.to_ascii_uppercase())
        })
}
pub(super) fn is_declaration(text: &str) -> bool {
    matches!(
        tokens(text).toks.first().and_then(word),
        Some("INTERFACE" | "VAR_GLOBAL")
    )
}
pub(super) fn identity(input: &Lexed) -> Result<Option<pou::Identity>, String> {
    let t = &input.toks;
    let (kind, end) = match t.first().and_then(word) {
        Some("INTERFACE") => (pou::Kind::Interface, "END_INTERFACE"),
        Some("VAR_GLOBAL") => (pou::Kind::Globals, "END_VAR"),
        _ => return Ok(None),
    };
    let name = t
        .get(1)
        .and_then(spelling)
        .filter(|s| valid_namespace(s))
        .ok_or("Use an IEC name after INTERFACE or VAR_GLOBAL.")?;
    if !input.diags.is_empty()
        || t.len() < 4
        || word(&t[t.len() - 2]) != Some(end)
        || t[2..t.len() - 2].iter().filter_map(word).any(|w| {
            w == end
                || matches!(
                    w,
                    "VAR_GLOBAL"
                        | "TYPE"
                        | "END_TYPE"
                        | "PROGRAM"
                        | "FUNCTION"
                        | "FUNCTION_BLOCK"
                        | "INTERFACE"
                        | "NAMESPACE"
                        | "END_STRUCT"
                )
        })
    {
        return Err(format!("Use a single named declaration ending in {end}."));
    }
    Ok(Some(pou::Identity {
        name: name.into(),
        kind,
        language: "st",
    }))
}

// Token columns count characters. The slices below also work after non-ASCII comments.
fn offset(s: &str, line: u32, col: u32) -> usize {
    let start = s
        .split_inclusive('\n')
        .take(line as usize - 1)
        .map(str::len)
        .sum::<usize>();
    start
        + s[start..]
            .chars()
            .take(col as usize - 1)
            .map(char::len_utf8)
            .sum::<usize>()
}
fn range(s: &str, a: &Token, b: &Token) -> std::ops::Range<usize> {
    offset(s, a.span.line, a.span.col)..offset(s, b.span.end_line, b.span.end_col)
}
fn implementation(t: &[Token]) -> bool {
    t.first().and_then(word) == Some("FUNCTION_BLOCK")
        && t.get(2).and_then(word) == Some("IMPLEMENTS")
}

pub(super) fn for_navigation(s: &str) -> Option<String> {
    let t = tokens(s).toks;
    if matches!(t.first().and_then(word), Some("INTERFACE" | "VAR_GLOBAL")) {
        return None;
    }
    // The base parser needs the local declarations for shadowing. A qualified
    // package type cannot denote an editable project FB, so collapse it in
    // this parsing copy only. Sites and edits use the original tokens.
    let mut out = s.to_owned();
    for i in (2..t.len().saturating_sub(1)).rev() {
        let implements = i == 2 && implementation(&t);
        if !implements && t[i].tok != Tok::Sym(":") && word(&t[i]) != Some("OF") {
            continue;
        }
        if word(&t[i + 1]).is_none() {
            continue;
        }
        let mut last = i + 1;
        while last + 2 < t.len() && t[last + 1].tok == Tok::Sym(".") && word(&t[last + 2]).is_some()
        {
            last += 2
        }
        if implements {
            out.replace_range(range(s, &t[i], &t[last]), "");
        } else if last > i + 1 {
            out.replace_range(range(s, &t[i + 1], &t[last]), "INT");
        }
    }
    Some(out)
}

#[derive(Default)]
pub(super) struct Scope {
    aliases: BTreeMap<String, (String, pou::Kind)>,
    globals: BTreeMap<String, (String, String)>,
}

impl Scope {
    // Only resolve actual type names, FC calls, IMPLEMENTS and GVL member
    // access. An instance, string, local struct or unrelated owner path wins.
    fn resolve(&self, s: &str, program: bool) -> String {
        if self.aliases.is_empty() && (!program || self.globals.is_empty()) {
            return s.into();
        }
        let t = tokens(s).toks;
        let mut local = BTreeSet::new();
        let mut body = 2;
        while t
            .get(body)
            .and_then(word)
            .is_some_and(|w| w == "VAR" || w.starts_with("VAR_"))
        {
            body += 1;
            let mut names = true;
            while let Some(token) = t.get(body) {
                body += 1;
                if word(token) == Some("END_VAR") {
                    break;
                }
                match token.tok {
                    Tok::Sym(":") => names = false,
                    Tok::Sym(";") => names = true,
                    _ if names => {
                        if let Some(w) = word(token) {
                            local.insert(w);
                        }
                    }
                    _ => {}
                }
            }
        }
        let mut edits = vec![];
        let mut needed = BTreeSet::new();
        let mut i = 2;
        while i + 2 < t.len() {
            if t[i + 1].tok != Tok::Sym(".") || t[i - 1].tok == Tok::Sym(".") {
                i += 1;
                continue;
            }
            let Some(first) = word(&t[i]) else {
                i += 1;
                continue;
            };
            let mut path = first.to_string();
            let ty = t[i - 1].tok == Tok::Sym(":") || word(&t[i - 1]) == Some("OF");
            if !ty && local.contains(first) {
                i += 1;
                continue;
            }
            let mut end = i;
            let mut found = None;
            while end + 2 < t.len() && t[end + 1].tok == Tok::Sym(".") {
                let Some(next) = word(&t[end + 2]) else { break };
                path.push('.');
                path.push_str(next);
                end += 2;
                if let Some((name, kind)) = self.aliases.get(&path) {
                    let following = t.get(end + 1).map(|a| &a.tok);
                    if match kind {
                        pou::Kind::Function => following == Some(&Tok::Sym("(")),
                        pou::Kind::FunctionBlock => ty,
                        pou::Kind::Interface => word(&t[i - 1]) == Some("IMPLEMENTS"),
                        pou::Kind::Globals => following == Some(&Tok::Sym(".")),
                        _ => false,
                    } {
                        found = Some((end, name));
                    }
                }
            }
            if let Some((last, name)) = found {
                edits.push((range(s, &t[i], &t[last]), name.as_str()));
                if program && i >= body && self.globals.contains_key(&name.to_ascii_uppercase()) {
                    needed.insert(name.to_ascii_uppercase());
                }
            } else if program && i >= body && self.globals.contains_key(first) {
                needed.insert(first.to_owned());
            }
            i = end + 1;
        }
        let mut text = s.to_string();
        for (span, name) in edits.into_iter().rev() {
            text.replace_range(span, name)
        }
        if !needed.is_empty() && t.first().and_then(word) == Some("PROGRAM") {
            let mut section = String::from(" VAR_EXTERNAL ");
            for key in needed {
                let (n, ty) = &self.globals[&key];
                section.push_str(&format!("{n} : {ty}; "));
            }
            section.push_str("END_VAR ");
            text.insert_str(range(s, &t[1], &t[1]).end, &section);
        }
        text
    }

    // PLCopen carries the FC or FB type in block/derived attributes. Reuse
    // the XML-aware reference resolver to avoid touching instance names,
    // documentation and pin names.
    fn graphic(&self, source: &str) -> String {
        let mut text = source.to_owned();
        if !source.contains('.') || self.aliases.is_empty() {
            return text;
        }
        let folded = source.to_ascii_uppercase();
        for (alias, (name, kind)) in &self.aliases {
            if !matches!(kind, pou::Kind::Function | pou::Kind::FunctionBlock)
                || !folded.contains(alias)
            {
                continue;
            }
            let resolver = super::rename::references::Resolver {
                old: alias,
                kind: *kind,
                paths: BTreeMap::new(),
            };
            if let Ok(updated) = resolver.rewrite(&text, false, true, name) {
                text = updated
            }
        }
        text
    }

    pub(super) fn program(&self, source: &str, language: &str) -> String {
        if language == "st" {
            self.resolve(source, true)
        } else {
            self.graphic(source)
        }
    }
}

fn failure(path: &str, why: impl Into<String>) -> Vec<Diagnostic> {
    vec![of_source(path.into(), why.into())]
}

pub(super) fn prepare(p: &mut Project) -> Result<Scope, Vec<Diagnostic>> {
    let mut scope = Scope::default();
    for pkg in &p.packages {
        let Some(ns) = &pkg.namespace else { continue };
        let prefix = format!("{}_", ns.replace('.', "_"));
        for (path, text) in &pkg.sources {
            if let Ok(obj) = pou::read(text) {
                if let Some(short) = obj.name.strip_prefix(&prefix) {
                    let key = format!("{ns}.{short}").to_ascii_uppercase();
                    if scope
                        .aliases
                        .insert(key.clone(), (obj.name, obj.kind))
                        .is_some()
                    {
                        return Err(failure(path, format!("Ambiguous namespace member {key}")));
                    }
                }
            }
        }
    }
    for (_, xml) in &mut p.library_tc6 {
        *xml = scope.graphic(xml)
    }
    let mut contracts = vec![];
    let mut implementations = vec![];
    let mut declarations = BTreeSet::new();
    for (path, text) in p
        .library
        .iter_mut()
        .chain(p.packages.iter_mut().flat_map(|pkg| &mut pkg.sources))
    {
        if !path.ends_with(".st") {
            *text = scope.graphic(text);
            continue;
        }
        *text = scope.resolve(text, false);
        let input = tokens(text);
        let t = &input.toks;
        if let Some(id) = identity(&input).map_err(|m| failure(path, m))? {
            let name = id.name;
            if !declarations.insert(name.to_ascii_uppercase()) {
                return Err(failure(path, format!("Duplicate declaration {name}")));
            }
            match id.kind {
                pou::Kind::Globals => {
                    let retain = word(&t[2]) == Some("RETAIN");
                    let ty = format!("GvlType{name}");
                    let start = range(text, &t[1], &t[1 + usize::from(retain)]).end;
                    let end = range(text, &t[t.len() - 2], &t[t.len() - 2]).start;
                    let fields = &text[start..end];
                    let definition = format!("TYPE {ty} : STRUCT {fields} END_STRUCT; END_TYPE");
                    scope
                        .globals
                        .insert(name.to_ascii_uppercase(), (name.clone(), ty.clone()));
                    p.types.push((path.clone(), definition));
                    p.blocks.push(BlockEntry { name, ty, retain });
                }
                pou::Kind::Interface => {
                    let mut declaration = text.clone();
                    let last = &t[t.len() - 2];
                    declaration.replace_range(range(text, last, last), "END_FUNCTION_BLOCK");
                    declaration.replace_range(range(text, &t[0], &t[0]), "FUNCTION_BLOCK");
                    let (unit, errors) =
                        mythos_logic_st::parser::Parser::new(tokens(&declaration)).source();
                    if !errors.is_empty()
                        || !matches!(unit.pous.as_slice(),[fb] if fb.body.is_empty() && !fb.vars.is_empty() && fb.vars.iter().all(|v| matches!(v.section,mythos_logic_ir::Section::Input|mythos_logic_ir::Section::Output) && v.init.is_none()))
                    {
                        return Err(failure(path,"An INTERFACE contains only VAR_INPUT and VAR_OUTPUT pins without initial values."));
                    }
                    contracts.push((path.clone(), declaration));
                }
                _ => unreachable!(),
            }
            text.clear();
        } else if implementation(t) {
            let fb =
                spelling(&t[1]).ok_or_else(|| failure(path, "Expected a function block name."))?;
            let interface = spelling(&t[3])
                .ok_or_else(|| failure(path, "Expected an interface name after IMPLEMENTS."))?;
            implementations.push((path.clone(), fb.to_owned(), interface.to_owned()));
            text.replace_range(range(text, &t[2], &t[3]), "");
        }
    }
    if !scope.globals.is_empty() {
        super::check_stored_data(p)?;
    }
    if !contracts.is_empty() || !implementations.is_empty() {
        let mut args = given(p);
        args.library.extend(super::pairs(&contracts));
        let checked = mythos_logic_compiler::library_blocks(&Sources {
            library: &args.library,
            tc6_library: &args.tc6_library,
            data: &args.data,
            ..Default::default()
        })?;
        let find = |name: &str| checked.iter().find(|b| b.name.eq_ignore_ascii_case(name));
        for (path, fb, interface) in implementations {
            let contract = find(&interface)
                .filter(|_| {
                    declarations.contains(&interface.to_ascii_uppercase())
                        && !scope.globals.contains_key(&interface.to_ascii_uppercase())
                })
                .ok_or_else(|| failure(&path, format!("Unknown INTERFACE {interface}.")))?;
            let obj = find(&fb).ok_or_else(|| failure(&path, format!("Unknown FB {fb}.")))?;
            for (role, expected, actual) in [
                ("VAR_INPUT", &contract.inputs, &obj.inputs),
                ("VAR_OUTPUT", &contract.outputs, &obj.outputs),
            ] {
                for (pin, ty) in expected {
                    if !actual
                        .iter()
                        .any(|(n, t)| n.eq_ignore_ascii_case(pin) && t.eq_ignore_ascii_case(ty))
                    {
                        return Err(failure(
                            &path,
                            format!("{fb} must implement {interface} {role} {pin} : {ty}."),
                        ));
                    }
                }
            }
        }
    }
    Ok(scope)
}
