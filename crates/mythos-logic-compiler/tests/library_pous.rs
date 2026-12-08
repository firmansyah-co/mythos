//! What a compiled program names of what was compiled into it (`Compiled::pous`): the POUs of
//! its unit, so that a build can say which library sources (and which packages) it was built
//! with (ADR-015 §2.5, the P1 contract R26).

use mythos_logic_compiler::{compile_sources, lower_sources, Sources, TargetProfile};

const MAIN: &str = "PROGRAM Main
  VAR drive : Motor; speed : INT; t : TON; END_VAR
  drive(start := TRUE);
  speed := drive.speed;
  t(IN := TRUE, PT := T#1s);
END_PROGRAM
";

/// Two sources, as the module gives them: a block the program uses, which calls a function of
/// the other source; and a function and a function block nobody uses.
const MOTORS: (&str, &str) = (
    "logic/packages/org.example.motors/1.2.0/src/motor.st",
    "FUNCTION_BLOCK Motor
  VAR_INPUT start : BOOL; END_VAR
  VAR_OUTPUT speed : INT; END_VAR
  IF start THEN speed := Twice(x := 5); ELSE speed := 0; END_IF;
END_FUNCTION_BLOCK
FUNCTION_BLOCK Spare
  VAR_INPUT run : BOOL; END_VAR
  VAR_OUTPUT done : BOOL; END_VAR
  done := run;
END_FUNCTION_BLOCK
",
);
const BASE: (&str, &str) = (
    "logic/library/Base.st",
    "FUNCTION Twice : INT
  VAR_INPUT x : INT; END_VAR
  Twice := x * 2;
END_FUNCTION
FUNCTION Unused : INT
  VAR_INPUT x : INT; END_VAR
  Unused := x;
END_FUNCTION
",
);

#[test]
fn a_compiled_program_names_the_pous_compiled_in_library_ones_it_uses_and_not_the_others() {
    let library = [MOTORS, BASE];
    let sources = Sources {
        st: Some(("Main.st", MAIN)),
        library: &library,
        ..Default::default()
    };
    let compiled =
        compile_sources(&sources, &TargetProfile::pc()).unwrap_or_else(|d| panic!("{d:?}"));
    let named = |name: &str| compiled.pous.iter().any(|p| p == name);
    // The program, the block it uses and the function that block calls, by the spelling of
    // their declarations; the standard function block it uses.
    for used in ["Main", "Motor", "Twice"] {
        assert!(named(used), "{used} is not in {:?}", compiled.pous);
    }
    assert!(
        compiled.pous.iter().any(|p| p.eq_ignore_ascii_case("TON")),
        "the standard TON is not in {:?}",
        compiled.pous
    );
    for unused in ["Spare", "Unused"] {
        assert!(
            !compiled.pous.iter().any(|p| p.eq_ignore_ascii_case(unused)),
            "{unused} is in {:?}",
            compiled.pous
        );
    }
    // Every POU of the unit and nothing else, in its order.
    let unit = lower_sources(&sources).unwrap_or_else(|d| panic!("{d:?}"));
    let all: Vec<String> = unit.pous.iter().map(|p| p.name.clone()).collect();
    assert_eq!(compiled.pous, all);

    // A program that uses nothing of the library names its own POU and no library one.
    let alone = compile_sources(
        &Sources {
            st: Some((
                "Main.st",
                "PROGRAM Main VAR n : INT; END_VAR n := n + 1; END_PROGRAM",
            )),
            library: &library,
            ..Default::default()
        },
        &TargetProfile::pc(),
    )
    .unwrap_or_else(|d| panic!("{d:?}"));
    assert_eq!(alone.pous, ["Main"]);
}
