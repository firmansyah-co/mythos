//! The interface of the project library's functions and function blocks, as the compiler
//! checked it (`library_blocks`): what an editor's palette offers and what a box's pins are.

use mythos_logic_compiler::{
    check_project, library_blocks, LibraryBlock, LibraryParameter, Sources,
};

fn pins(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(n, t)| (n.to_string(), t.to_string()))
        .collect()
}

fn blocks(library: &[(&str, &str)]) -> Vec<LibraryBlock> {
    library_blocks(&Sources {
        library,
        ..Default::default()
    })
    .unwrap_or_else(|d| panic!("{d:?}"))
}

#[test]
fn a_library_that_checks_answers_each_block_with_its_inputs_and_outputs_in_declaration_order() {
    // Two sources, as the module gives them (sorted by file name); in each, blocks and pins
    // declared in an order that is not their names' order, and sections interleaved.
    let valves = (
        "logic/library/A_Valves.st",
        "FUNCTION_BLOCK Zvalve
  VAR_INPUT open : BOOL; END_VAR
  VAR_OUTPUT position : REAL; END_VAR
  VAR travel : REAL; END_VAR
  VAR_INPUT limit : REAL; label : STRING[12]; END_VAR
  VAR_OUTPUT failed : BOOL; at_end : BOOL; END_VAR
  IF open THEN travel := travel + 1.0; END_IF;
  position := travel;
  failed := travel > limit;
  at_end := position >= limit;
END_FUNCTION_BLOCK
FUNCTION_BLOCK Mvalve
  VAR_INPUT run : BOOL; END_VAR
  VAR_OUTPUT done : BOOL; END_VAR
  done := run;
END_FUNCTION_BLOCK",
    );
    let pumps = (
        "logic/library/B_Pumps.st",
        "FUNCTION Apump : INT
  VAR_INPUT speed : INT; boost : INT; END_VAR
  Apump := speed + boost;
END_FUNCTION",
    );
    assert_eq!(
        blocks(&[valves, pumps]),
        vec![
            LibraryBlock {
                name: "Zvalve".into(),
                function_block: true,
                inputs: pins(&[("open", "BOOL"), ("limit", "REAL"), ("label", "STRING[12]")]),
                parameters: vec![],
                outputs: pins(&[("position", "REAL"), ("failed", "BOOL"), ("at_end", "BOOL")]),
                result: None,
            },
            LibraryBlock {
                name: "Mvalve".into(),
                function_block: true,
                inputs: pins(&[("run", "BOOL")]),
                parameters: vec![],
                outputs: pins(&[("done", "BOOL")]),
                result: None,
            },
            LibraryBlock {
                name: "Apump".into(),
                function_block: false,
                inputs: pins(&[("speed", "INT"), ("boost", "INT")]),
                parameters: vec![],
                outputs: vec![],
                result: Some("INT".into()),
            },
        ]
    );
}

#[test]
fn a_function_answers_its_result_type_and_no_outputs() {
    let scale = (
        "logic/library/Scale.st",
        "FUNCTION Scale : REAL
  VAR_INPUT raw : INT; gain : REAL; END_VAR
  VAR scratch : REAL; END_VAR
  scratch := INT_TO_REAL(raw);
  Scale := scratch * gain;
END_FUNCTION",
    );
    assert_eq!(
        blocks(&[scale]),
        vec![LibraryBlock {
            name: "Scale".into(),
            function_block: false,
            inputs: pins(&[("raw", "INT"), ("gain", "REAL")]),
            parameters: vec![],
            outputs: vec![],
            result: Some("REAL".into()),
        }]
    );
}

#[test]
fn a_block_of_the_standard_library_a_library_fb_uses_is_not_answered() {
    let debounce = (
        "logic/library/Debounce.st",
        "FUNCTION_BLOCK Debounce
  VAR_INPUT raw : BOOL; END_VAR
  VAR_OUTPUT steady : BOOL; END_VAR
  VAR wait : TON; edge : R_TRIG; END_VAR
  wait(IN := raw, PT := T#50ms);
  edge(CLK := wait.Q);
  steady := wait.Q;
END_FUNCTION_BLOCK",
    );
    // The checked unit does hold the standard blocks the library block uses: the answer
    // leaves them out, it does not merely lack them.
    let unit = mythos_logic_st::check_project(&mythos_logic_st::Project {
        library: &[debounce],
        data: &[],
    })
    .unwrap();
    for standard in ["TON", "R_TRIG"] {
        assert!(
            unit.pous
                .iter()
                .any(|p| p.name.eq_ignore_ascii_case(standard)),
            "{standard} is in the checked unit"
        );
    }
    assert_eq!(
        blocks(&[debounce]),
        vec![LibraryBlock {
            name: "Debounce".into(),
            function_block: true,
            inputs: pins(&[("raw", "BOOL")]),
            parameters: vec![],
            outputs: pins(&[("steady", "BOOL")]),
            result: None,
        }]
    );
}

#[test]
fn a_library_that_does_not_check_answers_its_diagnostics_and_no_block() {
    let broken = [
        (
            "logic/library/Good.st",
            "FUNCTION Good : INT VAR_INPUT x : INT; END_VAR Good := x; END_FUNCTION",
        ),
        (
            "logic/library/Bad.st",
            "FUNCTION Bad : INT VAR_INPUT x : INT; END_VAR Bad := y; END_FUNCTION",
        ),
    ];
    let sources = Sources {
        library: &broken,
        ..Default::default()
    };
    let refused = library_blocks(&sources).unwrap_err();
    assert!(!refused.is_empty());
    // Exactly what the check of the project refuses it for.
    assert_eq!(refused, check_project(&sources).unwrap_err());
}

#[test]
fn a_library_of_types_alone_answers_an_empty_list() {
    let types = (
        "data/types/Point.st",
        "TYPE Point : STRUCT x : INT; y : INT; END_STRUCT; END_TYPE",
    );
    assert_eq!(blocks(&[types]), vec![]);
    assert_eq!(blocks(&[]), vec![]);
}

#[test]
fn graphical_function_and_function_block_sources_are_library_blocks() {
    const TC6: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <fileHeader companyName="" productName="test" productVersion="1" creationDateTime="2026-12-30T00:00:00Z"/>
  <contentHeader name="GraphicalLibrary"><coordinateInfo><fbd><scaling x="1" y="1"/></fbd></coordinateInfo></contentHeader>
  <types><dataTypes/><pous>
    <pou name="Scale" pouType="function">
      <interface><returnType><REAL/></returnType><inputVars><variable name="raw"><type><REAL/></type></variable></inputVars></interface>
      <body><FBD>
        <inVariable localId="1"><position x="0" y="0"/><connectionPointOut/><expression>raw</expression></inVariable>
        <outVariable localId="2"><position x="100" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><expression>Scale</expression></outVariable>
      </FBD></body>
    </pou>
    <pou name="Valve" pouType="functionBlock">
      <interface><inputVars><variable name="enable"><type><BOOL/></type></variable></inputVars><outputVars><variable name="active"><type><BOOL/></type></variable></outputVars></interface>
      <body><FBD/></body>
    </pou>
  </pous></types>
</project>"#;
    let blocks = library_blocks(&Sources {
        tc6_library: &[("logic/library/Graphical.xml", TC6)],
        ..Default::default()
    })
    .unwrap_or_else(|d| panic!("{d:?}"));
    assert_eq!(blocks[0].name, "Scale");
    assert_eq!(blocks[0].result.as_deref(), Some("REAL"));
    assert!(!blocks[0].function_block);
    assert_eq!(blocks[1].name, "Valve");
    assert!(blocks[1].function_block);
}

#[test]
fn var_input_constant_parameters_are_reported_separately_from_pins_in_st_and_tc6() {
    let st = (
        "logic/library/MotorDrive.st",
        "FUNCTION_BLOCK MotorDrive
  VAR_INPUT CONSTANT
    MaxSpeed : INT := 100;
    RampTime : TIME := T#2s;
    Tag : STRING[16] := 'M1';
  END_VAR
  VAR_INPUT
    Enable : BOOL;
    Setpoint : INT;
  END_VAR
  VAR_OUTPUT
    Speed : INT;
  END_VAR
  IF Enable THEN
    IF Setpoint > MaxSpeed THEN Speed := MaxSpeed; ELSE Speed := Setpoint; END_IF;
  ELSE
    Speed := 0;
  END_IF;
END_FUNCTION_BLOCK",
    );
    const TC6: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous>
    <pou name="GateFb" pouType="functionBlock">
      <interface>
        <inputVars constant="true">
          <variable name="Gain"><type><REAL/></type><initialValue><simpleValue value="1.5"/></initialValue></variable>
          <variable name="Invert"><type><BOOL/></type></variable>
        </inputVars>
        <inputVars><variable name="InVal"><type><REAL/></type></variable></inputVars>
        <outputVars><variable name="OutVal"><type><REAL/></type></variable></outputVars>
      </interface>
      <body><FBD/></body>
    </pou>
  </pous></types>
</project>"#;
    let found = library_blocks(&Sources {
        library: &[st],
        tc6_library: &[("logic/library/GateFb.xml", TC6)],
        ..Default::default()
    })
    .unwrap_or_else(|d| panic!("{d:?}"));
    assert_eq!(
        found,
        vec![
            LibraryBlock {
                name: "MotorDrive".into(),
                function_block: true,
                inputs: pins(&[("Enable", "BOOL"), ("Setpoint", "INT")]),
                parameters: vec![
                    LibraryParameter {
                        name: "MaxSpeed".into(),
                        ty: "INT".into(),
                        default: Some("100".into())
                    },
                    LibraryParameter {
                        name: "RampTime".into(),
                        ty: "TIME".into(),
                        default: Some("T#2s".into())
                    },
                    LibraryParameter {
                        name: "Tag".into(),
                        ty: "STRING[16]".into(),
                        default: Some("'M1'".into())
                    },
                ],
                outputs: pins(&[("Speed", "INT")]),
                result: None,
            },
            LibraryBlock {
                name: "GateFb".into(),
                function_block: true,
                inputs: pins(&[("InVal", "REAL")]),
                parameters: vec![
                    LibraryParameter {
                        name: "Gain".into(),
                        ty: "REAL".into(),
                        default: Some("1.5".into())
                    },
                    LibraryParameter {
                        name: "Invert".into(),
                        ty: "BOOL".into(),
                        default: None
                    },
                ],
                outputs: pins(&[("OutVal", "REAL")]),
                result: None,
            },
        ]
    );
}

#[test]
fn graphical_library_sources_support_ld_fbd_and_sfc_for_functions_and_function_blocks() {
    fn source(name: &str, pou_type: &str, target: &str, body: &str, actions: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <types><dataTypes/><pous>
    <pou name="{name}" pouType="{pou_type}">
      <interface>{interface}</interface>{actions}
      <body>{body}</body>
    </pou>
  </pous></types>
</project>"#,
            name = name,
            pou_type = pou_type,
            interface = if pou_type == "function" {
                "<returnType><BOOL/></returnType><inputVars><variable name=\"Enable\"><type><BOOL/></type></variable></inputVars>"
            } else {
                "<inputVars><variable name=\"Enable\"><type><BOOL/></type></variable></inputVars><outputVars><variable name=\"Active\"><type><BOOL/></type></variable></outputVars>"
            },
            actions = actions,
            body = body.replace("TARGET", target),
        )
    }

    let bodies = [
        (
            "ld",
            r#"<LD><leftPowerRail localId="1"><position x="0" y="0"/><connectionPointOut/></leftPowerRail><contact localId="2"><position x="100" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/><variable>Enable</variable></contact><coil localId="3"><position x="200" y="0"/><connectionPointIn><connection refLocalId="2"/></connectionPointIn><connectionPointOut/><variable>TARGET</variable></coil><rightPowerRail localId="4"><position x="300" y="0"/><connectionPointIn><connection refLocalId="3"/></connectionPointIn></rightPowerRail></LD>"#,
        ),
        (
            "fbd",
            r#"<FBD><inVariable localId="1"><position x="0" y="0"/><connectionPointOut/><expression>Enable</expression></inVariable><outVariable localId="2"><position x="200" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><expression>TARGET</expression></outVariable></FBD>"#,
        ),
        (
            "sfc",
            r#"<SFC><step localId="1" name="Start" initialStep="true"><position x="0" y="0"/></step><actionBlock localId="2"><position x="200" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><action localId="3" qualifier="N"><relPosition x="0" y="0"/><reference name="Assign"/></action></actionBlock></SFC>"#,
        ),
    ];

    for (language, body) in bodies {
        let action_template = if language == "sfc" {
            r#"<actions><action name="Assign"><body><ST><xhtml:p><![CDATA[TARGET := Enable;]]></xhtml:p></ST></body></action></actions>"#
        } else {
            ""
        };
        let mut found = Vec::new();
        for (name, pou_type, target) in [
            ("Scale", "function", "Scale"),
            ("Valve", "functionBlock", "Active"),
        ] {
            let actions = action_template.replace("TARGET", target);
            let text = source(name, pou_type, target, body, &actions);
            let source_name = format!("logic/library/{language}_{name}.xml");
            let blocks = library_blocks(&Sources {
                tc6_library: &[(&source_name, &text)],
                ..Default::default()
            })
            .unwrap_or_else(|d| panic!("{language} {name}: {d:?}"));
            found.extend(blocks);
        }
        assert_eq!(
            found.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(),
            ["Scale", "Valve"],
            "{language}"
        );
        assert_eq!(found[0].result.as_deref(), Some("BOOL"), "{language}");
        assert!(!found[0].function_block, "{language}");
        assert!(found[1].function_block, "{language}");
    }
}
