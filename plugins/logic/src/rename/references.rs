//! Narrow replacements at lexer and XML element boundaries. Never search and
//! replace the whole document (comments, pin names and instances are user data).
use super::{error, PouKind, Refusal};
use mythos_logic_st::{
    ast::TypeSpecKind,
    lexer::{lex, Tok, Token},
    parser::Parser,
};
use quick_xml::{events::Event, Reader};
use std::collections::BTreeMap;

pub(crate) struct Resolver<'a> {
    pub old: &'a str,
    pub kind: PouKind,
    /// Folded symbol to its engineering name (the new name during a rename).
    pub paths: BTreeMap<String, String>,
}

fn matches(t: &Token, name: &str) -> bool {
    matches!(&t.tok,Tok::Word(_,v) if v.eq_ignore_ascii_case(name))
}
fn word(t: &Token) -> Option<&str> {
    match &t.tok {
        Tok::Word(u, _) => Some(u),
        _ => None,
    }
}

#[derive(serde::Serialize)]
pub(super) struct Site {
    kind: &'static str,
    line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    column: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    symbol: Option<String>,
}

// A query never needs a candidate name or a successful rename plan. Both operations
// visit the same identifiers. Only a rename builds edits and checks for capture.
struct Scan<'a> {
    resolver: &'a Resolver<'a>,
    new: Option<&'a str>,
    hits: Vec<Site>,
}

impl Resolver<'_> {
    pub fn rewrite(
        &self,
        source: &str,
        target: bool,
        graphic: bool,
        new: &str,
    ) -> Result<String, Refusal> {
        Scan {
            resolver: self,
            new: Some(new),
            hits: vec![],
        }
        .process(source, target, graphic)
    }

    pub(super) fn sites(&self, source: &str, graphic: bool) -> Result<Vec<Site>, Refusal> {
        let mut scan = Scan {
            resolver: self,
            new: None,
            hits: vec![],
        };
        scan.process(source, false, graphic)?;
        Ok(scan.hits)
    }
}

impl Scan<'_> {
    fn process(&mut self, source: &str, target: bool, graphic: bool) -> Result<String, Refusal> {
        if graphic {
            return self.graphic(source, target);
        }
        let Some(plain) = super::super::scopes::for_navigation(source) else {
            return self.st(source, target, None, &BTreeMap::new());
        };
        let (tree, _) = Parser::new(mythos_logic_st::lexer::tokens(&plain)).source();
        let [pou] = tree.pous.as_slice() else {
            return Err(error(
                409,
                "Separate legacy declarations before resolving references.",
            ));
        };
        if pou.partial_vars {
            return Err(error(
                409,
                "Repair incomplete variable declarations before resolving references.",
            ));
        }
        let locals = pou.vars.iter().map(|v| {
            let instance = matches!(&v.ty.kind, TypeSpecKind::Named(name) if name.eq_ignore_ascii_case(self.resolver.old));
            (v.name.to_ascii_uppercase(), instance)
        }).collect();
        self.st(source, target, None, &locals)
    }

    fn st(
        &mut self,
        source: &str,
        target: bool,
        xml_line: Option<usize>,
        locals: &BTreeMap<String, bool>,
    ) -> Result<String, Refusal> {
        let tokens = lex(source)
            .map_err(|d| error(409, format!("Cannot safely read the source: {}", d.message)))?;
        let mut replacements = BTreeMap::new();
        let mut declarations = false;
        for (i, t) in tokens.iter().enumerate() {
            let Some(w) = word(t) else { continue };
            if let Some(new) = self.new.filter(|_| xml_line.is_none() && i == 1 && target) {
                if !matches(t, self.resolver.old) {
                    return Err(error(409, "The declaration does not match its file."));
                }
                replacements.insert(i, new);
                continue;
            }
            if matches!(
                w,
                "VAR" | "VAR_INPUT" | "VAR_OUTPUT" | "VAR_IN_OUT" | "VAR_EXTERNAL" | "VAR_TEMP"
            ) {
                declarations = true;
            }
            if w == "END_VAR" {
                declarations = false;
            }
            let prev = i.checked_sub(1).and_then(|k| tokens.get(k));
            let next = tokens.get(i + 1).map(|t| &t.tok);
            if prev.is_some_and(|p| p.tok == Tok::Sym(".")) {
                continue;
            }
            // Calls to a local FB instance are useful for navigation. Renaming
            // its type must never rename the instance itself.
            if self.new.is_none()
                && self.resolver.kind == PouKind::FunctionBlock
                && !declarations
                && next == Some(&Tok::Sym("("))
                && locals.get(w) == Some(&true)
            {
                if let Tok::Word(_, name) = &t.tok {
                    self.record(t, xml_line, "call", Some(name.clone()));
                }
                continue;
            }
            if self.resolver.kind == PouKind::Program
                && !locals.contains_key(w)
                && next == Some(&Tok::Sym("."))
            {
                let mut path = w.to_string();
                let mut end = i;
                while tokens.get(end + 1).is_some_and(|s| s.tok == Tok::Sym(".")) {
                    let Some(part) = tokens.get(end + 2).and_then(word) else {
                        break;
                    };
                    path.push('.');
                    path.push_str(part);
                    end += 2;
                }
                if let Some(to) = self.resolver.paths.get(&path).or_else(|| {
                    path.strip_suffix(".GOOD")
                        .and_then(|k| self.resolver.paths.get(k))
                }) {
                    let Some(new) = self.new else {
                        self.record(t, xml_line, "read", Some(to.clone()));
                        continue;
                    };
                    for (n, part) in to.split('.').enumerate() {
                        let index = i + 2 * n;
                        // A standalone program also names its implicit runtime.
                        // Keep the spelling of unrelated owners and members.
                        if !matches(&tokens[index], part) || (n < 2 && part == new) {
                            replacements.insert(index, part);
                        }
                    }
                }
            }
            if !matches(t, self.resolver.old) {
                continue;
            }
            let change = match self.resolver.kind {
                PouKind::Program => false,
                PouKind::Interface => {
                    next != Some(&Tok::Sym(".")) && prev.is_some_and(|p| matches(p, "IMPLEMENTS"))
                }
                PouKind::Globals => !locals.contains_key(w) && next == Some(&Tok::Sym(".")),
                PouKind::FunctionBlock => {
                    declarations
                        && next != Some(&Tok::Sym("."))
                        && prev.is_some_and(|p| p.tok == Tok::Sym(":") || matches(p, "OF"))
                }
                PouKind::Function => {
                    let call = next == Some(&Tok::Sym("(")) && !locals.contains_key(w);
                    // A named argument on the left of := or => belongs to the callee.
                    let formal = matches!(next, Some(Tok::Sym(":=" | "=>")))
                        && prev.is_some_and(|p| matches!(p.tok, Tok::Sym("(" | ",")));
                    let result = target && !declarations && !formal;
                    if let Some(new) = self.new {
                        if (call || result) && locals.contains_key(&new.to_ascii_uppercase()) {
                            return Err(error(
                                409,
                                format!("A local declaration would hide '{new}'."),
                            ));
                        }
                    }
                    call || result
                }
            };
            if change {
                if let Some(new) = self.new {
                    replacements.insert(i, new);
                } else {
                    let usage = match self.resolver.kind {
                        PouKind::Function => "call",
                        PouKind::Globals => "global",
                        PouKind::Interface => "implements",
                        _ => "instance",
                    };
                    self.record(t, xml_line, usage, None);
                }
            }
        }
        if self.new.is_none() {
            return Ok(String::new());
        }
        // Resolve byte offsets only for edits, in source order. Token columns
        // count Unicode characters, including inside comments.
        let mut output = String::new();
        let mut start = 0;
        let (mut line, mut col) = (1, 1);
        let mut chars = source.char_indices().peekable();
        for (i, to) in replacements {
            let span = tokens[i].span;
            while (line, col) < (span.line, span.col) {
                let Some((_, ch)) = chars.next() else {
                    return Err(error(409, "Cannot locate the identifier in its source."));
                };
                if ch == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
            }
            let at = chars.peek().map_or(source.len(), |p| p.0);
            output.push_str(&source[start..at]);
            output.push_str(to);
            start = at + word(&tokens[i]).expect("only identifiers").len();
        }
        output.push_str(&source[start..]);
        Ok(output)
    }

    fn record(
        &mut self,
        token: &Token,
        xml_line: Option<usize>,
        kind: &'static str,
        symbol: Option<String>,
    ) {
        self.hits.push(Site {
            kind,
            line: xml_line.unwrap_or(1) + token.span.line as usize - 1,
            column: xml_line.is_none().then_some(token.span.col),
            local_id: None,
            symbol,
        });
    }

    fn graphic(&mut self, source: &str, target: bool) -> Result<String, Refusal> {
        let breaks: Vec<_> = source.match_indices('\n').map(|(i, _)| i).collect();
        let line = |at: usize| 1 + breaks.partition_point(|&i| i < at);
        let xml_error = || {
            error(
                409,
                "Cannot resolve all references in this PLCopen XML source.",
            )
        };
        let (root, _) = mythos_logic_graphic::xml::parse(source).map_err(|_| xml_error())?;
        let pou = root
            .child("types")
            .and_then(|n| n.child("pous"))
            .and_then(|n| n.child("pou"))
            .ok_or_else(xml_error)?;
        let locals = pou
            .child("interface")
            .into_iter()
            .flat_map(|n| &n.children)
            .flat_map(|s| s.children_named("variable"))
            .filter_map(|v| {
                let ty = v
                    .child("type")
                    .and_then(|t| t.child("derived"))
                    .and_then(|t| t.attr("name"));
                Some((
                    v.attr("name")?.to_ascii_uppercase(),
                    ty.is_some_and(|name| name.eq_ignore_ascii_case(self.resolver.old)),
                ))
            })
            .collect();
        let mut reader = Reader::from_str(source);
        let mut stack: Vec<String> = Vec::new();
        let mut edits = Vec::new();
        let mut text_start = None;
        loop {
            let at = reader.buffer_position() as usize;
            let event = reader.read_event().map_err(|_| xml_error())?;
            let end = reader.buffer_position() as usize;
            if !matches!(event, Event::Text(_) | Event::GeneralRef(_)) {
                if let Some(from) = text_start.take() {
                    let raw = &source[from..at];
                    let decoded = quick_xml::escape::unescape(raw).map_err(|_| xml_error())?;
                    let changed = self.st(&decoded, target, Some(line(from)), &locals)?;
                    if self.new.is_some() && changed != decoded {
                        edits.push((from, at, quick_xml::escape::escape(&changed).into_owned()));
                    }
                }
            }
            let in_code = stack.iter().any(|k| k == "ST")
                || matches!(
                    stack.last().map(String::as_str),
                    Some("expression" | "variable")
                );
            let ignored = stack
                .iter()
                .any(|k| matches!(k.as_str(), "documentation" | "comment" | "addData"));
            match event {
                Event::Start(ref e) | Event::Empty(ref e) => {
                    let tag = e
                        .name()
                        .as_ref()
                        .rsplit(':')
                        .next()
                        .ok_or_else(xml_error)?
                        .to_string();
                    if !ignored {
                        for attr in e.attributes() {
                            let attr = attr.map_err(|_| xml_error())?;
                            let key = attr.key.as_ref();
                            let relevant = match (tag.as_str(), key) {
                                ("pou" | "contentHeader", "name") => target,
                                ("block", "typeName") => self.resolver.kind != PouKind::Program,
                                ("derived", "name") => self.resolver.kind == PouKind::FunctionBlock,
                                _ => false,
                            };
                            if relevant
                                && attr
                                    .normalized_value(quick_xml::XmlVersion::default())
                                    .map_err(|_| xml_error())?
                                    .eq_ignore_ascii_case(self.resolver.old)
                            {
                                // The slice reader borrows the original attribute bytes, including entities.
                                let pos = (attr.value.as_ptr() as usize)
                                    .checked_sub(source.as_ptr() as usize)
                                    .ok_or_else(xml_error)?;
                                if pos < at || pos + attr.value.len() > end {
                                    return Err(xml_error());
                                }
                                if let Some(new) = self.new {
                                    edits.push((pos, pos + attr.value.len(), new.to_owned()));
                                } else {
                                    let local_id = e
                                        .try_get_attribute("localId")
                                        .map_err(|_| xml_error())?
                                        .and_then(|a| a.value.parse().ok());
                                    self.hits.push(Site {
                                        kind: if tag == "block" { "call" } else { "instance" },
                                        line: line(pos),
                                        column: None,
                                        local_id,
                                        symbol: None,
                                    });
                                }
                            }
                        }
                    }
                    if matches!(event, Event::Start(_)) {
                        stack.push(tag);
                    }
                }
                Event::End(_) => {
                    stack.pop();
                }
                Event::Text(_) | Event::GeneralRef(_) if in_code && !ignored => {
                    text_start.get_or_insert(at);
                }
                Event::CData(_) if in_code && !ignored => {
                    let raw = &source[at + 9..end - 3];
                    let changed = self.st(raw, target, Some(line(at)), &locals)?;
                    if self.new.is_some() && changed != raw {
                        edits.push((at + 9, end - 3, changed));
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        if self.new.is_none() {
            return Ok(String::new());
        }
        let mut output = String::new();
        let mut start = 0;
        for (from, end, value) in edits {
            output.push_str(&source[start..from]);
            output.push_str(&value);
            start = end;
        }
        output.push_str(&source[start..]);
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn change(kind: PouKind) -> Resolver<'static> {
        Resolver {
            old: "Scale",
            kind,
            paths: BTreeMap::new(),
        }
    }
    #[test]
    fn rename_only_a_function_and_its_result_or_calls() {
        let rename = change(PouKind::Function);
        let s="(* α Scale *) FUNCTION Scale : INT\r\nVAR_INPUT x : INT; END_VAR\r\nScale := x; // Scale()\r\nEND_FUNCTION";
        assert_eq!(
            rename.rewrite(s, true, false, "ConvertValue").unwrap(),
            s.replace("FUNCTION Scale", "FUNCTION ConvertValue")
                .replace("Scale :=", "ConvertValue :=")
        );
        let s="PROGRAM Main VAR ScaleText : STRING; y : INT; END_VAR ScaleText := 'Scale()'; y := sCale(y); test(Scale := y); p.Scale := y; END_PROGRAM";
        assert_eq!(
            rename.rewrite(s, false, false, "ConvertValue").unwrap(),
            s.replace("sCale(y)", "ConvertValue(y)")
        );
        let other = "PROGRAM Main VAR Scale : Motor; END_VAR Scale(); END_PROGRAM";
        assert_eq!(
            rename.rewrite(other, false, false, "ConvertValue").unwrap(),
            other
        );
    }
    #[test]
    fn rename_type_leaves_instances_fields_and_other_paths() {
        let rename = change(PouKind::FunctionBlock);
        let source="PROGRAM Main VAR Scale : Scale; x : ARRAY [1..3] OF Scale; END_VAR Scale(); END_PROGRAM";
        assert_eq!(
            rename
                .rewrite(source, false, false, "ConvertValue")
                .unwrap(),
            source
                .replace(": Scale;", ": ConvertValue;")
                .replace("OF Scale", "OF ConvertValue")
        );
        let mut prg = change(PouKind::Program);
        prg.paths
            .insert("LINE.SCALE.OUT".into(), "Line.ConvertValue.Out".into());
        let source="PROGRAM Main VAR a:BOOL; END_VAR a := line.Scale.out.good AND Other.Scale.Out; END_PROGRAM";
        assert_eq!(
            prg.rewrite(source, false, false, "ConvertValue").unwrap(),
            source.replace("line.Scale", "line.ConvertValue")
        );
        prg.paths
            .insert("SCALE.SCALE.OUT".into(), "scale.scale.Out".into());
        let read = "PROGRAM Main VAR a:BOOL; END_VAR a := Scale.Scale.OUT.good; END_PROGRAM";
        assert_eq!(
            prg.rewrite(read, false, false, "scale").unwrap(),
            read.replace("Scale.Scale", "scale.scale")
        );
        let shadow = "PROGRAM Main VAR line : Local; END_VAR line.Scale.Out := TRUE; END_PROGRAM";
        assert_eq!(
            prg.rewrite(shadow, false, false, "ConvertValue").unwrap(),
            shadow
        );
    }
    #[test]
    fn find_calls_in_chart_actions_and_conditions_ignoring_documentation_and_locals() {
        let chart = r#"<project><types><pous><pou name="Fill">
            <interface><localVars><variable name="pump"><type><derived name="Scale"/></type></variable></localVars></interface>
            <documentation><ST>Scale(4)</ST></documentation>
            <actions><action name="Run"><body><ST><p><![CDATA[pump(); Scale(1);]]></p></ST></body></action></actions>
            <body><SFC><transition><condition><inline><ST><p>Scale(2) &lt; 1</p></ST></inline></condition></transition></SFC></body>
            </pou></pous></types></project>"#;
        let calls = change(PouKind::Function).sites(chart, true).unwrap();
        assert_eq!(calls.iter().map(|s| s.line).collect::<Vec<_>>(), [4, 5]);
        let instances = change(PouKind::FunctionBlock).sites(chart, true).unwrap();
        assert_eq!(instances.len(), 2);
        assert_eq!(instances[1].symbol.as_deref(), Some("pump"));
    }

    #[test]
    fn rename_graphic_references_preserves_xml_ids_formatting_and_comments() {
        let rename = change(PouKind::Function);
        let source = r#"<?xml version="1.0"?><project><contentHeader name="Scale"/><types><pous><pou name='Scale' pouType="function"><interface/><actions><action name="Scale"><body><ST><p><![CDATA[Scale := TRUE; (* Scale *)]]></p></ST></body></action></actions><body><SFC><transition><condition><inline><ST><p>Scale := x &lt; 1;</p></ST></inline></condition></transition></SFC></body></pou></pous></types></project>"#;
        assert_eq!(
            rename.rewrite(source, true, true, "ConvertValue").unwrap(),
            source
                .replace(
                    "contentHeader name=\"Scale",
                    "contentHeader name=\"ConvertValue"
                )
                .replace("pou name='Scale", "pou name='ConvertValue")
                .replace("Scale :=", "ConvertValue :=")
        );
        for lang in ["LD", "FBD"] {
            let source = format!(
                r#"<project><types><pous><pou name="Main"><interface><localVars><variable name="Scale"><type><derived name="Scale"/></type></variable></localVars></interface><body><{lang}><block localId="74" typeName="Scale" instanceName="Scale"/><comment><p>Scale</p></comment></{lang}></body></pou></pous></types></project>"#
            );
            let expected = source
                .replace("derived name=\"Scale", "derived name=\"ConvertValue")
                .replace("typeName=\"Scale", "typeName=\"ConvertValue");
            assert_eq!(
                change(PouKind::FunctionBlock)
                    .rewrite(&source, false, true, "ConvertValue")
                    .unwrap(),
                expected
            );
        }
    }
}
