//! Resolve undeclared owner paths in a PROGRAM to typed, read-only scan inputs.
//! Token spans preserve comments, strings and unrelated IEC declarations.
use super::{
    bindable, hidden, is_text, InputBinding, InputOf, ProgramEntry, PublishedBinding, Symbol,
};
use mythos_logic_compiler::Diagnostic;
use mythos_logic_st::{
    ast::Section,
    lexer::{lex, Tok, Token},
};
use mythos_module::{namespace::TagUri, symbols::Symbol as ProjectSymbol};
use std::collections::{BTreeMap, BTreeSet};

pub fn publish(owner: &str, program: &str, entry: &mut ProgramEntry, symbols: &[Symbol]) {
    for s in symbols {
        if s.private
            || hidden(&s.path)
            || !matches!(s.section, Section::Input | Section::Output)
            || (!bindable(s) && !is_text(s))
            || s.array.is_some()
            || entry
                .inputs
                .iter()
                .any(|b| b.variable.eq_ignore_ascii_case(&s.path))
            || entry
                .published
                .iter()
                .any(|b| b.variable.eq_ignore_ascii_case(&s.path))
        {
            continue;
        }
        let tag = format!("{owner}.{program}.{}", s.path);
        if TagUri::is_public(&tag) {
            entry.published.push(PublishedBinding {
                variable: s.path.clone(),
                tag,
                writable: false,
            });
        }
    }
}

fn word(t: &Token) -> Option<&str> {
    match &t.tok {
        Tok::Word(upper, _) => Some(upper.as_str()),
        _ => None,
    }
}

pub fn resolve(
    source: &str,
    items: &[ProjectSymbol],
    entry: &mut ProgramEntry,
) -> Result<String, Diagnostic> {
    if entry.language != "st" || items.is_empty() {
        return Ok(source.into());
    }
    let tokens = lex(source)?;
    let Some(start) = tokens.iter().position(|t| word(t) == Some("PROGRAM")) else {
        return Ok(source.into());
    };
    let Some(header) = tokens.get(start + 1).filter(|t| word(t).is_some()) else {
        return Ok(source.into());
    };
    let mut body = start + 2;
    let mut declared = BTreeSet::new();
    while tokens
        .get(body)
        .and_then(word)
        .is_some_and(|w| w == "VAR" || w.starts_with("VAR_"))
    {
        let mut names = true;
        while let Some(t) = tokens.get(body) {
            body += 1;
            if word(t) == Some("END_VAR") {
                break;
            }
            if t.tok == Tok::Sym(":") {
                names = false;
            }
            if t.tok == Tok::Sym(";") {
                names = true;
            }
            if names {
                if let Some(w) = word(t) {
                    declared.insert(w);
                }
            }
        }
    }
    let mut address = BTreeMap::new();
    for item in items.iter().filter(|s| s.uri.is_some()) {
        let name = item.name.to_ascii_uppercase();
        if address.insert(name.clone(), Some(item)).is_some() {
            address.insert(name, None);
        }
    }
    let mut offsets = vec![0];
    offsets.extend(source.match_indices('\n').map(|(i, _)| i + 1));
    let pos = |line: u32, col: u32| {
        let begin = offsets[line as usize - 1];
        begin
            + source[begin..]
                .chars()
                .take(col as usize - 1)
                .map(char::len_utf8)
                .sum::<usize>()
    };
    let input_end = (start + 2..body).find_map(|index| {
        (word(&tokens[index]) == Some("VAR_INPUT"))
            .then(|| {
                (index + 1..body).find_map(|end| {
                    (word(&tokens[end]) == Some("END_VAR"))
                        .then(|| pos(tokens[end].span.line, tokens[end].span.col))
                })
            })
            .flatten()
    });
    let mut edits = Vec::new();
    let mut fields = BTreeMap::<String, String>::new();
    let mut declarations = String::new();
    let mut i = body;
    while i < tokens.len() {
        let Some(first) = word(&tokens[i]) else {
            i += 1;
            continue;
        };
        if first == "END_PROGRAM" {
            break;
        }
        let mut path = first.to_owned();
        let mut end = i;
        while tokens.get(end + 1).is_some_and(|t| t.tok == Tok::Sym(".")) {
            let Some(part) = tokens.get(end + 2).and_then(word) else {
                break;
            };
            path.push('.');
            path.push_str(part);
            end += 2;
        }
        let start_token = &tokens[i];
        let last = &tokens[end];
        let previous = i.checked_sub(1).and_then(|n| tokens.get(n));
        i = end + 1;
        if declared.contains(first) || !path.contains('.') {
            continue;
        }
        let quality = !address.contains_key(&path) && path.ends_with(".GOOD");
        let key = if quality {
            &path[..path.len() - 5]
        } else {
            &path
        };
        let Some(item) = address.get(key) else {
            continue;
        };
        let item =
            item.ok_or_else(|| Diagnostic::whole(format!("Ambiguous project symbol {key}")))?;
        let Some(uri) = item.uri.as_deref() else {
            continue;
        };
        if tokens
            .get(i)
            .is_some_and(|t| matches!(t.tok, Tok::Sym(":=" | "[" | "(")))
            || previous.is_some_and(|t| t.tok == Tok::Sym("=>"))
        {
            return Err(Diagnostic::whole(format!(
                "{} is a read-only scan input. Use an output binding with a safe value for writes.",
                item.name
            )));
        }
        let ty = if quality {
            "BOOL"
        } else {
            item.data_type.as_deref().unwrap_or_default()
        };
        if !matches!(
            ty,
            "BOOL" | "SINT" | "INT" | "DINT" | "LINT" | "REAL" | "LREAL" | "TIME"
        ) {
            return Err(Diagnostic::whole(format!(
                "{} needs a known scalar PLC type",
                item.name
            )));
        }
        let variable = if let Some(name) = fields.get(&path) {
            name.clone()
        } else {
            let name = format!("MythosLink{}", fields.len());
            if tokens
                .iter()
                .any(|t| word(t).is_some_and(|w| w.eq_ignore_ascii_case(&name)))
            {
                return Err(Diagnostic::whole(format!(
                    "{name} conflicts with a generated scan input"
                )));
            }
            declarations.push_str(&format!(" {name} : {ty};"));
            entry.inputs.push(InputBinding {
                variable: name.clone(),
                tag: uri.into(),
                of: if quality {
                    InputOf::Good
                } else {
                    InputOf::Value
                },
            });
            fields.insert(path, name.clone());
            name
        };
        edits.push((
            pos(start_token.span.line, start_token.span.col),
            pos(last.span.end_line, last.span.end_col),
            variable,
        ));
    }
    if edits.is_empty() {
        return Ok(source.into());
    }
    let mut output = source.to_string();
    for (start, end, name) in edits.into_iter().rev() {
        output.replace_range(start..end, &name);
    }
    if let Some(offset) = input_end {
        output.insert_str(offset, &declarations);
    } else {
        output.insert_str(
            pos(header.span.end_line, header.span.end_col),
            &format!(" VAR_INPUT{declarations} END_VAR "),
        );
    }
    Ok(output)
}
