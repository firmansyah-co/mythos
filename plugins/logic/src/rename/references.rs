//! Narrow replacements at lexer and XML element boundaries. Never search and
//! replace the whole document (comments, pin names and instances are user data).
use super::{error, PouKind, Refusal};
use mythos_logic_st::{
    lexer::{lex, Tok, Token},
    parser::Parser,
};
use quick_xml::{events::Event, Reader};
use std::collections::{BTreeMap, BTreeSet};

pub(super) struct Rename<'a> {
    pub old: &'a str,
    pub new: &'a str,
    pub kind: PouKind,
    /// Original qualified symbol spelling (uppercase) to its replacement.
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

impl Rename<'_> {
    pub fn rewrite(&self, source: &str, target: bool, graphic: bool) -> Result<String, Refusal> {
        if graphic {
            return self.graphic(source, target);
        }
        let (tree, _) = Parser::new(mythos_logic_st::lexer::tokens(source)).source();
        let [pou] = tree.pous.as_slice() else {
            return Err(error(409, "Separate legacy declarations before renaming."));
        };
        if pou.partial_vars {
            return Err(error(
                409,
                "Repair incomplete variable declarations before renaming.",
            ));
        }
        let locals = pou
            .vars
            .iter()
            .map(|v| v.name.to_ascii_uppercase())
            .collect();
        self.st(source, target, true, &locals)
    }

    fn st(
        &self,
        source: &str,
        target: bool,
        full: bool,
        locals: &BTreeSet<String>,
    ) -> Result<String, Refusal> {
        let tokens = lex(source)
            .map_err(|d| error(409, format!("Cannot safely read the source: {}", d.message)))?;
        // Token columns count Unicode characters. Scan linearly even on long, single-line sources.
        let mut offsets = Vec::with_capacity(tokens.len());
        let mut line = 1;
        let mut col = 1;
        let mut chars = source.char_indices().peekable();
        for t in &tokens {
            while line < t.span.line || (line == t.span.line && col < t.span.col) {
                let Some((_, ch)) = chars.next() else { break };
                if ch == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
            }
            offsets.push(chars.peek().map_or(source.len(), |p| p.0));
        }
        let mut replacements = BTreeMap::new();
        let mut declarations = false;
        for (i, t) in tokens.iter().enumerate() {
            let Some(w) = word(t) else { continue };
            if full && i == 1 && target {
                if !matches(t, self.old) {
                    return Err(error(409, "The declaration does not match its file."));
                }
                replacements.insert(i, self.new);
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
            if self.kind == PouKind::Program && !locals.contains(w) && next == Some(&Tok::Sym("."))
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
                if let Some(to) = self
                    .paths
                    .get(&path)
                    .or_else(|| path.strip_suffix(".GOOD").and_then(|k| self.paths.get(k)))
                {
                    for (n, part) in to.split('.').enumerate() {
                        let index = i + 2 * n;
                        if !matches(&tokens[index], part) {
                            replacements.insert(index, part);
                        }
                    }
                }
            }
            if !matches(t, self.old) {
                continue;
            }
            let change = match self.kind {
                PouKind::Program => false,
                PouKind::FunctionBlock => {
                    declarations && prev.is_some_and(|p| p.tok == Tok::Sym(":") || matches(p, "OF"))
                }
                PouKind::Function => {
                    let call = next == Some(&Tok::Sym("(")) && !locals.contains(w);
                    // A named argument on the left of := or => belongs to the callee.
                    let formal = matches!(next, Some(Tok::Sym(":=" | "=>")))
                        && prev.is_some_and(|p| matches!(p.tok, Tok::Sym("(" | ",")));
                    let result = target && !declarations && !formal;
                    if (call || result) && locals.contains(&self.new.to_ascii_uppercase()) {
                        return Err(error(
                            409,
                            format!("A local declaration would hide '{}'.", self.new),
                        ));
                    }
                    call || result
                }
            };
            if change {
                replacements.insert(i, self.new);
            }
        }
        let mut output = String::new();
        let mut start = 0;
        for (i, to) in replacements {
            let at = offsets[i];
            output.push_str(&source[start..at]);
            output.push_str(to);
            start = at + word(&tokens[i]).expect("only identifiers").len();
        }
        output.push_str(&source[start..]);
        Ok(output)
    }

    fn graphic(&self, source: &str, target: bool) -> Result<String, Refusal> {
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
            .filter_map(|v| v.attr("name"))
            .map(str::to_ascii_uppercase)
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
                    let changed = self.st(&decoded, target, false, &locals)?;
                    if changed != decoded {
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
                                ("block", "typeName") => self.kind != PouKind::Program,
                                ("derived", "name") => self.kind == PouKind::FunctionBlock,
                                _ => false,
                            };
                            if relevant
                                && attr
                                    .normalized_value(quick_xml::XmlVersion::default())
                                    .map_err(|_| xml_error())?
                                    .eq_ignore_ascii_case(self.old)
                            {
                                // The slice reader borrows the original attribute bytes, including entities.
                                let pos = (attr.value.as_ptr() as usize)
                                    .checked_sub(source.as_ptr() as usize)
                                    .ok_or_else(xml_error)?;
                                if pos < at || pos + attr.value.len() > end {
                                    return Err(xml_error());
                                }
                                edits.push((pos, pos + attr.value.len(), self.new.to_owned()));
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
                    let changed = self.st(raw, target, false, &locals)?;
                    if changed != raw {
                        edits.push((at + 9, end - 3, changed));
                    }
                }
                Event::Eof => break,
                _ => {}
            }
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
    fn change(kind: PouKind) -> Rename<'static> {
        Rename {
            old: "Scale",
            new: "ConvertValue",
            kind,
            paths: BTreeMap::new(),
        }
    }
    #[test]
    fn rename_only_a_function_and_its_result_or_calls() {
        let rename = change(PouKind::Function);
        let s="(* α Scale *) FUNCTION Scale : INT\r\nVAR_INPUT x : INT; END_VAR\r\nScale := x; // Scale()\r\nEND_FUNCTION";
        assert_eq!(
            rename.rewrite(s, true, false).unwrap(),
            s.replace("FUNCTION Scale", "FUNCTION ConvertValue")
                .replace("Scale :=", "ConvertValue :=")
        );
        let s="PROGRAM Main VAR ScaleText : STRING; y : INT; END_VAR ScaleText := 'Scale()'; y := sCale(y); test(Scale := y); p.Scale := y; END_PROGRAM";
        assert_eq!(
            rename.rewrite(s, false, false).unwrap(),
            s.replace("sCale(y)", "ConvertValue(y)")
        );
        let other = "PROGRAM Main VAR Scale : Motor; END_VAR Scale(); END_PROGRAM";
        assert_eq!(rename.rewrite(other, false, false).unwrap(), other);
    }
    #[test]
    fn rename_type_leaves_instances_fields_and_other_paths() {
        let rename = change(PouKind::FunctionBlock);
        let source="PROGRAM Main VAR Scale : Scale; x : ARRAY [1..3] OF Scale; END_VAR Scale(); END_PROGRAM";
        assert_eq!(
            rename.rewrite(source, false, false).unwrap(),
            source
                .replace(": Scale;", ": ConvertValue;")
                .replace("OF Scale", "OF ConvertValue")
        );
        let mut prg = change(PouKind::Program);
        prg.paths
            .insert("LINE.SCALE.OUT".into(), "Line.ConvertValue.Out".into());
        let source="PROGRAM Main VAR a:BOOL; END_VAR a := line.Scale.out.good AND Other.Scale.Out; END_PROGRAM";
        assert_eq!(
            prg.rewrite(source, false, false).unwrap(),
            source.replace("line.Scale", "line.ConvertValue")
        );
        let shadow = "PROGRAM Main VAR line : Local; END_VAR line.Scale.Out := TRUE; END_PROGRAM";
        assert_eq!(prg.rewrite(shadow, false, false).unwrap(), shadow);
    }
    #[test]
    fn rename_graphic_references_preserves_xml_ids_formatting_and_comments() {
        let rename = change(PouKind::Function);
        let source = r#"<?xml version="1.0"?><project><contentHeader name="Scale"/><types><pous><pou name='Scale' pouType="function"><interface/><actions><action name="Scale"><body><ST><p><![CDATA[Scale := TRUE; (* Scale *)]]></p></ST></body></action></actions><body><SFC><transition><condition><inline><ST><p>Scale := x &lt; 1;</p></ST></inline></condition></transition></SFC></body></pou></pous></types></project>"#;
        assert_eq!(
            rename.rewrite(source, true, true).unwrap(),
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
                    .rewrite(&source, false, true)
                    .unwrap(),
                expected
            );
        }
    }
}
