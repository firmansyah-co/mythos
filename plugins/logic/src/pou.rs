//! File identity is checked before every source write, even when saving a draft
//! with compiler diagnostics. A read of an older project never rewrites its files.

use super::{error, library_name_problem, Refusal};
use Kind as PouKind;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    Program,
    Function,
    FunctionBlock,
    Interface,
    Globals,
}
impl Kind {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Program => "program",
            Self::Function => "function",
            Self::FunctionBlock => "function-block",
            Self::Interface => "interface",
            Self::Globals => "gvl",
        }
    }
}
use mythos_logic_st::lexer::{tokens, Tok};

pub(super) struct Identity {
    pub name: String,
    pub kind: PouKind,
    pub language: &'static str,
}

fn one() -> Refusal {
    error(400, "Use exactly one PROGRAM, FUNCTION, FUNCTION_BLOCK, INTERFACE or named VAR_GLOBAL per file. Put types in Data and other POUs in separate files.")
}

pub(super) fn read(source: &str) -> Result<Identity, Refusal> {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let identity = if source.trim_start().starts_with('<') {
        graphic(source)?
    } else {
        st(source)?
    };
    if let Some(problem) = library_name_problem(&identity.name) {
        return Err(error(400, problem));
    }
    Ok(identity)
}

fn st(source: &str) -> Result<Identity, Refusal> {
    // Use actual IEC tokens. A declaration in a comment or a string is not a POU.
    // Count introduction keywords even when an unfinished body prevents parser recovery.
    let input = tokens(source);
    if let Some(id) = super::scopes::identity(&input).map_err(|m| error(400, m))? {
        return Ok(id);
    }
    let mut words = input.toks.iter().filter_map(|t| match &t.tok {
        Tok::Word(word, _) => Some(word.as_str()),
        _ => None,
    });
    let first = words.next().ok_or_else(one)?;
    let kind = match first {
        "FUNCTION" => PouKind::Function,
        "FUNCTION_BLOCK" => PouKind::FunctionBlock,
        "PROGRAM" => PouKind::Program,
        _ => return Err(one()),
    };
    if words.any(|word| {
        matches!(
            word,
            "FUNCTION"
                | "FUNCTION_BLOCK"
                | "PROGRAM"
                | "TYPE"
                | "CLASS"
                | "NAMESPACE"
                | "INTERFACE"
                | "VAR_GLOBAL"
        )
    }) {
        return Err(one());
    }
    let (unit, _) = mythos_logic_st::parser::Parser::new(input).source();
    let [pou] = unit.pous.as_slice() else {
        return Err(one());
    };
    if !matches!(
        (pou.kind, kind),
        (mythos_logic_st::ast::PouKind::Program, Kind::Program)
            | (mythos_logic_st::ast::PouKind::Function, Kind::Function)
            | (
                mythos_logic_st::ast::PouKind::FunctionBlock,
                Kind::FunctionBlock
            )
    ) || !unit.types.is_empty()
        || !unit.lost.is_empty()
    {
        return Err(one());
    }
    Ok(Identity {
        name: pou.name.clone(),
        kind,
        language: "st",
    })
}

fn graphic(source: &str) -> Result<Identity, Refusal> {
    let (root, _) = mythos_logic_graphic::xml::parse(source)
        .map_err(|_| error(400, "Cannot read the PLCopen XML document."))?;
    fn only<'a>(
        parent: &'a mythos_logic_graphic::xml::Node,
        name: &'a str,
    ) -> Result<&'a mythos_logic_graphic::xml::Node, Refusal> {
        let mut children = parent.children_named(name);
        let first = children.next().ok_or_else(one)?;
        if children.next().is_some() {
            return Err(one());
        }
        Ok(first)
    }
    if root.name != "project" {
        return Err(one());
    }
    let types = only(&root, "types")?;
    if types
        .children_named("dataTypes")
        .any(|t| t.children_named("dataType").next().is_some())
    {
        return Err(one());
    }
    let pous = only(types, "pous")?;
    let pou = only(pous, "pou")?;
    let name = pou.attr("name").ok_or_else(one)?.to_owned();
    let kind = match pou.attr("pouType") {
        Some("program") => PouKind::Program,
        Some("function") => PouKind::Function,
        Some("functionBlock") => PouKind::FunctionBlock,
        _ => return Err(one()),
    };
    let body = only(pou, "body")?;
    let [diagram] = body.children.as_slice() else {
        return Err(one());
    };
    let language = match diagram.name.as_str() {
        "LD" => "ld",
        "FBD" => "fbd",
        "SFC" => "sfc",
        _ => return Err(error(400, "Expected an LD, FBD or SFC body.")),
    };
    Ok(Identity {
        name,
        kind,
        language,
    })
}

pub(super) fn verify(
    source: &str,
    name: &str,
    language: &str,
    program: bool,
) -> Result<PouKind, Refusal> {
    let pou = read(source)?;
    if (pou.kind == PouKind::Program) != program {
        return Err(error(
            400,
            if program {
                "A program file must contain one PROGRAM."
            } else {
                "A library file must contain one FUNCTION or FUNCTION_BLOCK."
            },
        ));
    }
    if pou.name != name {
        return Err(error(400, format!("The declaration '{}' must match '{name}'. Import it as a new POU to keep both files.", pou.name)));
    }
    if pou.language != language {
        return Err(error(
            400,
            format!(
                "Expected {language} but the source contains {}.",
                pou.language
            ),
        ));
    }
    Ok(pou.kind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_identity_uses_iec_tokens() {
        let valid = "(* FUNCTION Hidden *) FUNCTION Scale : BOOL\nScale := TRUE; // PROGRAM Fake\nEND_FUNCTION";
        verify(valid, "Scale", "st", false).unwrap();
        verify(
            "PROGRAM Main VAR s : STRING; END_VAR s := 'FUNCTION Foo'; END_PROGRAM",
            "Main",
            "st",
            true,
        )
        .unwrap();
        for invalid in [
            format!("{valid}\n{valid}"),
            format!("{valid}\nFUNCTION_BLOCK Valve END_FUNCTION_BLOCK"),
            format!("{valid}\nTYPE State : BOOL; END_TYPE"),
            "FUNCTION_BLOCK A END_FUNCTION_BLOCK FUNCTION_BLOCK B END_FUNCTION_BLOCK".into(),
            "PROGRAM A END_PROGRAM PROGRAM B END_PROGRAM".into(),
            "PROGRAM A FUNCTION B : BOOL END_FUNCTION END_PROGRAM".into(),
            "// PROGRAM OnlyAComment".into(),
        ] {
            assert!(read(&invalid).is_err(), "{invalid}");
        }
        assert!(verify(valid, "Other", "st", false).is_err());
        assert!(verify(valid, "Scale", "st", true).is_err());
        assert!(verify(valid, "Scale", "ld", false).is_err());
    }

    #[test]
    fn graphic_identity_is_from_the_single_pou_body() {
        for (kind, program) in [
            ("program", true),
            ("function", false),
            ("functionBlock", false),
        ] {
            for body in ["LD", "FBD", "SFC"] {
                let pou =
                    format!(r#"<pou name="Motor" pouType="{kind}"><body><{body}/></body></pou>"#);
                let xml = |content: &str| {
                    format!("<project><types><pous>{content}</pous></types></project>")
                };
                verify(&xml(&pou), "Motor", &body.to_ascii_lowercase(), program).unwrap();
                assert!(read(&xml(&pou.repeat(2))).is_err());
                assert!(read(&xml(&format!("{pou}</pous><pous>{pou}"))).is_err());
                assert!(verify(&xml(&pou), "Other", &body.to_ascii_lowercase(), program).is_err());
            }
        }
    }
}
