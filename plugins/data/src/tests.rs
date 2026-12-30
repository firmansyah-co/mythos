//! The data module's routes, called as the server calls them: an `HttpCall` whose data
//! directory is a directory of the test's own.

use super::*;
use std::collections::BTreeSet;

const RECIPE: &str = "TYPE RecipeData : STRUCT
  speed : INT;
  temp : REAL;
END_STRUCT; END_TYPE
";

const LINE: &str = "TYPE LineState : STRUCT running : BOOL; count : DINT; END_STRUCT; END_TYPE\n";

/// A project's data directory, as the core makes it (`<project>/data`, empty).
struct Project {
    dir: tempfile::TempDir,
    data: PathBuf,
}

fn project() -> Project {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("plant").join("data");
    std::fs::create_dir_all(&data).unwrap();
    Project { dir, data }
}

/// Every file and directory under `root`, relative to it, with `/` between the parts; but the
/// lock file ([`LOCK_FILE`]), which the first write makes and no write removes (pinned by
/// `a_write_holds_a_lock_another_process_waits_on`).
fn listing(root: &Path) -> BTreeSet<String> {
    fn walk(root: &Path, dir: &Path, out: &mut BTreeSet<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for e in entries {
            let path = e.unwrap().path();
            if path.file_name() == Some(std::ffi::OsStr::new(LOCK_FILE)) {
                continue;
            }
            let rel: Vec<String> = path
                .strip_prefix(root)
                .unwrap()
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect();
            out.insert(rel.join("/"));
            if path.is_dir() {
                walk(root, &path, out);
            }
        }
    }
    let mut out = BTreeSet::new();
    walk(root, root, &mut out);
    out
}

struct Answer {
    status: u16,
    body: Value,
    event: Option<Value>,
}

async fn call(
    data: &Data,
    project: &Project,
    method: &str,
    route: &str,
    params: &[(&str, &str)],
    body: Option<Value>,
) -> Answer {
    let call = HttpCall {
        method: method.into(),
        route: route.into(),
        params: params
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        query: Default::default(),
        body,
        identity: None,
        project: Some("plant".into()),
        data_dir: Some(project.data.display().to_string()),
        tags: None,
    };
    let (reply, event) = data.serve(&call).await;
    Answer {
        status: reply.status,
        body: reply.body,
        event,
    }
}

async fn put_type(data: &Data, p: &Project, name: &str, source: &str) -> Answer {
    call(
        data,
        p,
        "PUT",
        "/types/:type",
        &[("type", name)],
        Some(json!({ "source": source })),
    )
    .await
}

async fn put_block(data: &Data, p: &Project, name: &str, ty: &str, retain: bool) -> Answer {
    call(
        data,
        p,
        "PUT",
        "/blocks/:block",
        &[("block", name)],
        Some(json!({ "type": ty, "retain": retain })),
    )
    .await
}

async fn get_blocks(data: &Data, p: &Project) -> Answer {
    call(data, p, "GET", "/blocks", &[], None).await
}

fn ok(a: &Answer) -> &Value {
    assert_eq!(a.status, 200, "{}", a.body);
    &a.body
}

fn keys(v: &Value) -> BTreeSet<&str> {
    v.as_object().unwrap().keys().map(String::as_str).collect()
}

fn messages(body: &Value) -> Vec<String> {
    body["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["message"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn a_type_is_stored_as_its_own_file_and_read_back() {
    let (data, p) = (Data::default(), project());
    let saved = put_type(&data, &p, "RecipeData", RECIPE).await;
    let body = ok(&saved);
    assert_eq!(
        *body,
        json!({ "name": "RecipeData", "created": true, "blocks": [], "changed": [] })
    );
    assert_eq!(
        saved.event,
        Some(
            json!({ "project": "plant", "what": "type", "name": "RecipeData", "change": "saved" })
        )
    );
    assert_eq!(
        std::fs::read_to_string(p.data.join("types").join("RecipeData.st")).unwrap(),
        RECIPE
    );
    assert_eq!(
        listing(&p.data),
        BTreeSet::from(["types".to_string(), "types/RecipeData.st".to_string()])
    );

    let read = call(
        &data,
        &p,
        "GET",
        "/types/:type",
        &[("type", "RecipeData")],
        None,
    )
    .await;
    assert_eq!(
        *ok(&read),
        json!({ "name": "RecipeData", "source": RECIPE })
    );
    assert_eq!(read.event, None);
    let listed = call(&data, &p, "GET", "/types", &[], None).await;
    assert_eq!(*ok(&listed), json!({ "types": [{ "name": "RecipeData" }] }));

    // The same spelling again replaces it.
    let again = put_type(
        &data,
        &p,
        "RecipeData",
        LINE.replace("LineState", "RecipeData").as_str(),
    )
    .await;
    assert_eq!(ok(&again)["created"], false);
    assert_eq!(
        std::fs::read_to_string(p.data.join("types").join("RecipeData.st")).unwrap(),
        LINE.replace("LineState", "RecipeData")
    );

    // Listed in the order of their file names.
    ok(&put_type(&data, &p, "LineState", LINE).await);
    let listed = call(&data, &p, "GET", "/types", &[], None).await;
    assert_eq!(
        *ok(&listed),
        json!({ "types": [{ "name": "LineState" }, { "name": "RecipeData" }] })
    );

    let missing = call(&data, &p, "GET", "/types/:type", &[("type", "Nope")], None).await;
    assert_eq!(missing.status, 404);
    assert_eq!(
        missing.body,
        json!({ "error": "the project has no type 'Nope'" })
    );
}

#[tokio::test]
async fn a_type_name_is_an_identifier_and_never_a_windows_device_name() {
    let (data, p) = (Data::default(), project());
    let not_a_name = |n: &str| {
        format!("'{n}' is not a type name: a letter or '_' first, then letters, digits and single underscores, not ending in '_', at most 64")
    };
    let device = |n: &str| {
        format!("'{n}' cannot be a type name: it is a device name on Windows (CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to LPT9)")
    };
    let long = "A".repeat(65);
    let refused: Vec<(&str, String)> = vec![
        ("CON", device("CON")),
        ("con", device("con")),
        ("pRn", device("pRn")),
        ("Aux", device("Aux")),
        ("nul", device("nul")),
        ("Com1", device("Com1")),
        ("cOM0", device("cOM0")),
        ("LPT9", device("LPT9")),
        ("lpt0", device("lpt0")),
        ("a.b", not_a_name("a.b")),
        ("a__b", not_a_name("a__b")),
        ("a_", not_a_name("a_")),
        ("1a", not_a_name("1a")),
        ("_", not_a_name("_")),
        ("", not_a_name("")),
        (long.as_str(), not_a_name(&long)),
        ("é", not_a_name("é")),
    ];
    for (name, message) in &refused {
        let source = format!("TYPE {name} : STRUCT a : INT; END_STRUCT; END_TYPE");
        for (method, body) in [
            ("PUT", Some(json!({ "source": source }))),
            ("GET", None),
            ("DELETE", None),
        ] {
            let a = call(&data, &p, method, "/types/:type", &[("type", name)], body).await;
            assert_eq!(a.status, 400, "{method} {name}: {}", a.body);
            assert_eq!(a.body, json!({ "error": message }), "{method} {name}");
        }
        // The check of a draft says the same of the name it is given.
        let a = call(
            &data,
            &p,
            "POST",
            "/check",
            &[],
            Some(json!({ "type": name, "source": source })),
        )
        .await;
        assert_eq!(a.status, 400, "check {name}: {}", a.body);
        assert_eq!(a.body, json!({ "error": message }), "check {name}");
    }
    assert!(listing(&p.data).is_empty(), "{:?}", listing(&p.data));

    let longest = "A".repeat(64);
    for name in [
        "Recipe",
        "_Tmp",
        "Con1",
        "CONSOLE",
        "Lpt10",
        longest.as_str(),
    ] {
        let source = format!("TYPE {name} : STRUCT a : INT; END_STRUCT; END_TYPE");
        let a = put_type(&data, &p, name, &source).await;
        assert_eq!(a.status, 200, "{name}: {}", a.body);
        assert!(p.data.join("types").join(format!("{name}.st")).is_file());
    }
}

#[tokio::test]
async fn a_type_source_declares_its_type_and_nothing_else() {
    let (data, p) = (Data::default(), project());
    let rule = |said: &str| {
        format!("the source of type 'RecipeData' must declare the type RecipeData and nothing else; it declares {said}")
    };
    let cases = [
        (
            "TYPE RecipeData : STRUCT a : INT; END_STRUCT; Other : STRUCT b : INT; END_STRUCT; END_TYPE",
            rule("type RecipeData, type Other"),
        ),
        (
            "TYPE Other : STRUCT b : INT; END_STRUCT; END_TYPE\nTYPE RecipeData : STRUCT a : INT; END_STRUCT; END_TYPE",
            rule("type Other, type RecipeData"),
        ),
        (
            "TYPE RecipeData : STRUCT a : INT; END_STRUCT; END_TYPE\nFUNCTION_BLOCK Helper VAR x : INT; END_VAR END_FUNCTION_BLOCK",
            rule("type RecipeData, function block Helper"),
        ),
        (
            "FUNCTION Twice : INT VAR_INPUT x : INT; END_VAR Twice := x * 2; END_FUNCTION\nTYPE RecipeData : STRUCT a : INT; END_STRUCT; END_TYPE",
            rule("function Twice, type RecipeData"),
        ),
        (
            "TYPE recipedata : STRUCT a : INT; END_STRUCT; END_TYPE",
            rule("type recipedata"),
        ),
        ("TYPE END_TYPE", rule("nothing")),
    ];
    for (source, message) in &cases {
        let a = put_type(&data, &p, "RecipeData", source).await;
        assert_eq!(a.status, 400, "{source}: {}", a.body);
        assert_eq!(a.body, json!({ "error": message }), "{source}");
        assert_eq!(a.event, None);
    }
    // A PROGRAM is the compiler's own refusal, whose diagnostics come first.
    let a = put_type(
        &data,
        &p,
        "RecipeData",
        "TYPE RecipeData : STRUCT a : INT; END_STRUCT; END_TYPE\nPROGRAM P\nEND_PROGRAM",
    )
    .await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        a.body["error"],
        "with this source the project's types and data blocks do not check, and nothing was saved"
    );
    assert!(
        messages(&a.body).contains(
            &"P is a PROGRAM in the library source 'data/types/RecipeData.st'; a library holds types, functions and function blocks".to_string()
        ),
        "{}",
        a.body
    );
    assert!(listing(&p.data).is_empty(), "{:?}", listing(&p.data));

    // A name for an array type is a type too.
    let a = put_type(
        &data,
        &p,
        "Levels",
        "TYPE Levels : ARRAY [1..4] OF INT; END_TYPE",
    )
    .await;
    assert_eq!(a.status, 200, "{}", a.body);
}

#[tokio::test]
async fn a_source_that_does_not_check_is_refused_and_nothing_is_written() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    let before = listing(&p.data);
    let broken =
        "TYPE LineState : STRUCT\n  running : BOOL;\n  count : NoSuchType;\nEND_STRUCT; END_TYPE\n";
    let a = put_type(&data, &p, "LineState", broken).await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        a.body["error"],
        "with this source the project's types and data blocks do not check, and nothing was saved"
    );
    let d = &a.body["diagnostics"][0];
    assert_eq!(d["source"], "data/types/LineState.st", "{}", a.body);
    assert_eq!(d["line"], 3, "{}", a.body);
    assert_eq!(a.event, None);
    assert_eq!(listing(&p.data), before);

    // Replacing a type that checks with one that does not leaves the file as it was.
    let a = put_type(
        &data,
        &p,
        "RecipeData",
        "TYPE RecipeData : STRUCT speed : INT END_STRUCT; END_TYPE",
    )
    .await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        a.body["diagnostics"][0]["source"],
        "data/types/RecipeData.st"
    );
    assert_eq!(
        std::fs::read_to_string(p.data.join("types").join("RecipeData.st")).unwrap(),
        RECIPE
    );
    assert_eq!(listing(&p.data), before);
    assert!(
        !listing(p.dir.path()).iter().any(|f| f.ends_with(".tmp")),
        "a temporary is left"
    );
}

#[tokio::test]
async fn a_name_that_differs_only_in_case_is_one_name() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    let a = put_type(
        &data,
        &p,
        "recipedata",
        &RECIPE.replace("RecipeData", "recipedata"),
    )
    .await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(
        a.body,
        json!({ "error": "the project already has a type 'RecipeData'; names that differ only in case are one name" })
    );
    assert_eq!(
        listing(&p.data.join("types")),
        BTreeSet::from(["RecipeData.st".to_string()])
    );
    // A read or a delete finds it by any spelling, and answers with the stored one.
    let read = call(
        &data,
        &p,
        "GET",
        "/types/:type",
        &[("type", "RECIPEDATA")],
        None,
    )
    .await;
    assert_eq!(ok(&read)["name"], "RecipeData");

    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    let a = put_block(&data, &p, "RECIPE", "RecipeData", true).await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(
        a.body,
        json!({ "error": "the project already has a data block 'Recipe'; names that differ only in case are one name" })
    );
    // The same spelling replaces, in its place; the type may be spelled any way.
    ok(&put_type(&data, &p, "LineState", LINE).await);
    ok(&put_block(&data, &p, "Line", "LineState", false).await);
    let a = put_block(&data, &p, "Recipe", "recipedata", true).await;
    let body = ok(&a);
    assert_eq!(body["created"], false);
    assert_eq!(body["blocks"][0]["name"], "Recipe");
    assert_eq!(body["blocks"][0]["retain"], true);
    assert_eq!(body["blocks"][1]["name"], "Line");
    // Same type, same layout: nothing changed.
    assert_eq!(body["changed"], json!([]));
}

#[tokio::test]
async fn a_block_is_refused_for_each_thing_the_compiler_refuses() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_type(
        &data,
        &p,
        "Levels",
        "TYPE Levels : ARRAY [1..4] OF INT; END_TYPE",
    )
    .await);
    let table = [
        ("1x", "RecipeData", "data block '1x': the name is not an identifier (letters, digits and single underscores, not beginning with a digit)"),
        ("a__b", "RecipeData", "data block 'a__b': the name is not an identifier (letters, digits and single underscores, not beginning with a digit)"),
        ("IF", "RecipeData", "data block 'IF': IF is a keyword of IEC 61131-3 and cannot be used as a name"),
        ("TON", "RecipeData", "data block 'TON': TON is a name of the standard; choose another"),
        ("RecipeData", "RecipeData", "data block 'RecipeData': RecipeData is also the name of a type or POU of the project; a data block needs its own"),
        ("B", "INT", "data block 'B' is a INT; a data block is an instance of a structure type or of a function block type"),
        ("B", "Levels", "data block 'B' is a Levels; a data block is an instance of a structure type or of a function block type"),
        ("B", "TON", "data block 'B' is a TON; a data block is an instance of a structure type or of a function block type (a function block of the standard library is not taken as a data block's type yet)"),
        ("B", "Nope", "data block 'B': there is no type Nope"),
    ];
    for (name, ty, message) in table {
        let a = put_block(&data, &p, name, ty, false).await;
        assert_eq!(a.status, 400, "{name} {ty}: {}", a.body);
        assert_eq!(
            a.body["error"],
            format!("data block '{name}' does not check and was not saved"),
            "{name} {ty}"
        );
        assert!(
            messages(&a.body).contains(&message.to_string()),
            "{name} {ty}: {}",
            a.body
        );
        assert_eq!(a.event, None);
        assert!(!p.data.join("blocks.json").exists(), "{name} {ty}");
    }
    let wrong_body = [
        json!({ "type": "RecipeData" }),
        json!({ "retain": true }),
        json!({ "type": "RecipeData", "retain": "yes" }),
        json!({ "type": "RecipeData", "retain": false, "initial": 1 }),
    ];
    for body in wrong_body {
        let a = call(
            &data,
            &p,
            "PUT",
            "/blocks/:block",
            &[("block", "B")],
            Some(body.clone()),
        )
        .await;
        assert_eq!(a.status, 400, "{body}: {}", a.body);
        assert!(
            a.body["error"]
                .as_str()
                .unwrap()
                .starts_with("the body is not what this route takes: "),
            "{}",
            a.body
        );
    }
    assert!(!p.data.join("blocks.json").exists());
}

#[tokio::test]
async fn a_type_a_block_uses_cannot_be_deleted_nor_one_another_type_uses() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    ok(&put_block(&data, &p, "Other", "RECIPEDATA", true).await);
    let a = call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "RecipeData")],
        None,
    )
    .await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(
        a.body,
        json!({ "error": "type 'RecipeData' is the type of data block 'Recipe', 'Other': delete those blocks or give them another type first" })
    );
    assert!(p.data.join("types").join("RecipeData.st").is_file());

    ok(&put_type(
        &data,
        &p,
        "Inner",
        "TYPE Inner : STRUCT a : INT; END_STRUCT; END_TYPE",
    )
    .await);
    ok(&put_type(
        &data,
        &p,
        "Outer",
        "TYPE Outer : STRUCT i : Inner; b : BOOL; END_STRUCT; END_TYPE",
    )
    .await);
    let a = call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "Inner")],
        None,
    )
    .await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        a.body["error"],
        "without type 'Inner' the project's types and data blocks do not check, and it was not deleted"
    );
    assert_eq!(
        a.body["diagnostics"][0]["source"], "data/types/Outer.st",
        "{}",
        a.body
    );
    assert!(p.data.join("types").join("Inner.st").is_file());

    // Once nothing uses it, it goes: by any spelling, its stored file.
    ok(&call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "OUTER")],
        None,
    )
    .await);
    let a = call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "inner")],
        None,
    )
    .await;
    assert_eq!(ok(&a)["deleted"], "Inner");
    assert_eq!(
        a.event,
        Some(json!({ "project": "plant", "what": "type", "name": "Inner", "change": "deleted" }))
    );
    assert_eq!(ok(&a)["blocks"].as_array().unwrap().len(), 2);
    assert!(!p.data.join("types").join("Inner.st").exists());
    let a = call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "Inner")],
        None,
    )
    .await;
    assert_eq!(a.status, 404);
    assert_eq!(
        a.body,
        json!({ "error": "the project has no type 'Inner'" })
    );

    // Blocks go the same way, and then their type.
    for block in ["recipe", "Other"] {
        let a = call(
            &data,
            &p,
            "DELETE",
            "/blocks/:block",
            &[("block", block)],
            None,
        )
        .await;
        ok(&a);
        assert_eq!(a.event.as_ref().unwrap()["what"], "block");
        assert_eq!(a.event.as_ref().unwrap()["change"], "deleted");
    }
    let a = call(
        &data,
        &p,
        "DELETE",
        "/blocks/:block",
        &[("block", "Other")],
        None,
    )
    .await;
    assert_eq!(a.status, 404);
    assert_eq!(
        a.body,
        json!({ "error": "the project has no data block 'Other'" })
    );
    ok(&call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "RecipeData")],
        None,
    )
    .await);
}

#[tokio::test]
async fn blocks_json_is_exactly_the_documented_shape() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_type(&data, &p, "LineState", LINE).await);
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    ok(&put_block(&data, &p, "Line", "LineState", true).await);
    assert_eq!(
        std::fs::read_to_string(p.data.join("blocks.json")).unwrap(),
        r#"{
  "blocks": [
    { "name": "Recipe", "type": "RecipeData", "retain": false },
    { "name": "Line", "type": "LineState", "retain": true }
  ]
}
"#
    );
    // Without a block it is still the shape.
    ok(&call(
        &data,
        &p,
        "DELETE",
        "/blocks/:block",
        &[("block", "Recipe")],
        None,
    )
    .await);
    ok(&call(
        &data,
        &p,
        "DELETE",
        "/blocks/:block",
        &[("block", "Line")],
        None,
    )
    .await);
    assert_eq!(
        std::fs::read_to_string(p.data.join("blocks.json")).unwrap(),
        "{\n  \"blocks\": []\n}\n"
    );
    // A name that JSON must escape is escaped.
    assert_eq!(
        blocks_file_text(&[BlockEntry { name: "a\"b".into(), ty: "T".into(), retain: false }]),
        "{\n  \"blocks\": [\n    { \"name\": \"a\\\"b\", \"type\": \"T\", \"retain\": false }\n  ]\n}\n"
    );

    // A file with a key this module does not know is refused by every route, not cut.
    std::fs::write(
        p.data.join("blocks.json"),
        r#"{"blocks": [{"name": "Recipe", "type": "RecipeData", "retain": false, "initial": {}}]}"#,
    )
    .unwrap();
    let path = p.data.join("blocks.json");
    type Route<'a> = (&'a str, &'a str, Vec<(&'a str, &'a str)>, Option<Value>);
    let routes: Vec<Route> = vec![
        ("GET", "/types", vec![], None),
        ("GET", "/types/:type", vec![("type", "RecipeData")], None),
        (
            "PUT",
            "/types/:type",
            vec![("type", "RecipeData")],
            Some(json!({ "source": RECIPE })),
        ),
        ("DELETE", "/types/:type", vec![("type", "LineState")], None),
        ("GET", "/blocks", vec![], None),
        (
            "PUT",
            "/blocks/:block",
            vec![("block", "B")],
            Some(json!({ "type": "RecipeData", "retain": false })),
        ),
        ("DELETE", "/blocks/:block", vec![("block", "Recipe")], None),
        ("POST", "/check", vec![], None),
    ];
    for (method, route, params, body) in routes {
        let a = call(&data, &p, method, route, &params, body).await;
        assert_eq!(a.status, 500, "{method} {route}: {}", a.body);
        let said = a.body["error"].as_str().unwrap();
        assert!(
            said.starts_with(&format!(
                "{} cannot be read as the project's data blocks: unknown field `initial`",
                path.display()
            )),
            "{method} {route}: {said}"
        );
    }
    // And `retain` has no default.
    std::fs::write(
        p.data.join("blocks.json"),
        r#"{"blocks": [{"name": "Recipe", "type": "RecipeData"}]}"#,
    )
    .unwrap();
    let a = get_blocks(&data, &p).await;
    assert_eq!(a.status, 500, "{}", a.body);
    assert!(a.body["error"]
        .as_str()
        .unwrap()
        .contains("missing field `retain`"));
}

#[tokio::test]
async fn a_saved_type_answers_each_blocks_layout_and_which_changed() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    let made = put_block(&data, &p, "Recipe", "RecipeData", false).await;
    let made = ok(&made).clone();
    assert_eq!(made["created"], true);
    assert_eq!(made["changed"], json!(["Recipe"]));
    let block = &made["blocks"][0];
    assert_eq!(
        keys(block),
        BTreeSet::from(["name", "type", "retain", "layout", "size", "members"])
    );
    assert_eq!(block["name"], "Recipe");
    assert_eq!(block["type"], "RecipeData");
    assert_eq!(block["retain"], false);
    let layout = block["layout"].as_str().unwrap().to_string();
    assert_eq!(layout.len(), 16, "{layout}");
    assert!(layout
        .chars()
        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    let members = block["members"].as_array().unwrap();
    assert_eq!(members.len(), 2);
    assert_eq!(
        keys(&members[0]),
        BTreeSet::from(["name", "type", "offset", "size"])
    );
    assert_eq!(members[0]["name"], "speed");
    assert_eq!(members[1]["name"], "temp");
    // The layout is the compiler's, member for member.
    let laid = check(&read_state(&p.data).unwrap()).unwrap();
    assert_eq!(block["layout"], laid[0].layout);
    assert_eq!(block["size"], laid[0].size);
    for (m, l) in members.iter().zip(&laid[0].members) {
        assert_eq!(m["type"], l.ty);
        assert_eq!(m["offset"], l.offset);
        assert_eq!(m["size"], l.size);
    }

    // Another type and block, which no change of RecipeData touches.
    ok(&put_type(&data, &p, "LineState", LINE).await);
    ok(&put_block(&data, &p, "Line", "LineState", true).await);

    let grown = RECIPE.replace("temp : REAL;", "temp : REAL;\n  batch : DINT;");
    let a = put_type(&data, &p, "RecipeData", &grown).await;
    let body = ok(&a);
    assert_eq!(body["created"], false);
    assert_eq!(body["changed"], json!(["Recipe"]));
    assert_ne!(body["blocks"][0]["layout"], layout.as_str());
    assert_eq!(body["blocks"][0]["members"].as_array().unwrap().len(), 3);

    let a = put_type(&data, &p, "RecipeData", &grown).await;
    assert_eq!(ok(&a)["changed"], json!([]));

    // Broken by hand: what the layouts were is not known.
    std::fs::write(
        p.data.join("types").join("RecipeData.st"),
        "TYPE RecipeData : STRUCT",
    )
    .unwrap();
    let a = put_type(&data, &p, "RecipeData", RECIPE).await;
    let body = ok(&a);
    assert_eq!(body["changed"], Value::Null);
    assert_eq!(body["blocks"][0]["layout"], layout.as_str());
}

#[tokio::test]
async fn blocks_that_do_not_check_on_disk_are_listed_without_a_layout() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    let good = get_blocks(&data, &p).await;
    assert_eq!(ok(&good)["ok"], true);
    assert_eq!(ok(&good)["diagnostics"], json!([]));

    // By hand: a block of a type there is not, and one declared twice.
    std::fs::write(
        p.data.join("blocks.json"),
        r#"{"blocks": [
            {"name": "Recipe", "type": "RecipeData", "retain": false},
            {"name": "Gone", "type": "Missing", "retain": true},
            {"name": "RECIPE", "type": "RecipeData", "retain": false}
        ]}"#,
    )
    .unwrap();
    let a = get_blocks(&data, &p).await;
    let body = ok(&a);
    assert_eq!(
        keys(body),
        BTreeSet::from(["ok", "diagnostics", "blocks", "function_blocks"])
    );
    assert_eq!(body["ok"], false);
    let said = messages(body);
    assert!(
        said.contains(&"data block 'Gone': there is no type Missing".to_string()),
        "{said:?}"
    );
    assert!(
        said.contains(&"data block 'RECIPE' is declared twice".to_string()),
        "{said:?}"
    );
    let blocks = body["blocks"].as_array().unwrap();
    assert_eq!(blocks.len(), 3);
    for b in blocks {
        assert_eq!(keys(b), BTreeSet::from(["name", "type", "retain"]), "{b}");
    }
    assert_eq!(
        blocks[1],
        json!({ "name": "Gone", "type": "Missing", "retain": true })
    );

    // The check of the stored state says the same.
    let a = call(&data, &p, "POST", "/check", &[], Some(json!({}))).await;
    assert_eq!(ok(&a)["ok"], false);
    for b in ok(&a)["blocks"].as_array().unwrap() {
        assert_eq!(keys(b), BTreeSet::from(["name", "type", "retain"]), "{b}");
    }

    // A write that leaves it not checking is refused; one that mends it is taken, with
    // `changed` unknown.
    let a = put_type(&data, &p, "LineState", LINE).await;
    assert_eq!(a.status, 400, "{}", a.body);
    let a = call(
        &data,
        &p,
        "DELETE",
        "/blocks/:block",
        &[("block", "Gone")],
        None,
    )
    .await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        a.body["error"],
        "without data block 'Gone' the project's types and data blocks do not check, and it was not deleted"
    );
    std::fs::write(
        p.data.join("blocks.json"),
        r#"{"blocks": [{"name": "Gone", "type": "Missing", "retain": true}]}"#,
    )
    .unwrap();
    let a = put_type(&data, &p, "Missing", &LINE.replace("LineState", "Missing")).await;
    let body = ok(&a);
    assert_eq!(body["changed"], Value::Null);
    assert!(body["blocks"][0]["layout"].is_string());
}

#[tokio::test]
async fn files_outside_the_file_rule_are_ignored() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    let types_before = ok(&call(&data, &p, "GET", "/types", &[], None).await).clone();
    let blocks_before = ok(&get_blocks(&data, &p).await).clone();
    let types = p.data.join("types");
    let garbage = "this is not Structured Text (* at all";
    for name in [
        "X.tmp",
        ".blocks.json.9.tmp",
        "notes.txt",
        "Bad-Name.st",
        "Y.ST",
        ".RecipeData.st.77.tmp",
        "A__B.st",
    ] {
        std::fs::write(types.join(name), garbage).unwrap();
    }
    std::fs::write(p.data.join(".blocks.json.9.tmp"), garbage).unwrap();
    // A directory named like a type file is not a file.
    std::fs::create_dir(types.join("Dir.st")).unwrap();
    assert_eq!(
        *ok(&call(&data, &p, "GET", "/types", &[], None).await),
        types_before
    );
    assert_eq!(*ok(&get_blocks(&data, &p).await), blocks_before);
    let a = call(&data, &p, "GET", "/types/:type", &[("type", "Y")], None).await;
    assert_eq!(a.status, 404);
    // And a write checks without them.
    ok(&put_type(&data, &p, "LineState", LINE).await);
}

#[tokio::test]
async fn a_read_writes_nothing() {
    let (data, p) = (Data::default(), project());
    let a = call(&data, &p, "GET", "/types", &[], None).await;
    assert_eq!(*ok(&a), json!({ "types": [] }));
    let a = get_blocks(&data, &p).await;
    assert_eq!(
        *ok(&a),
        json!({ "ok": true, "diagnostics": [], "blocks": [], "function_blocks": [] })
    );
    let a = call(&data, &p, "POST", "/check", &[], None).await;
    assert_eq!(
        *ok(&a),
        json!({ "ok": true, "diagnostics": [], "blocks": [], "function_blocks": [] })
    );
    let a = call(
        &data,
        &p,
        "GET",
        "/types/:type",
        &[("type", "RecipeData")],
        None,
    )
    .await;
    assert_eq!(a.status, 404);
    assert!(listing(&p.data).is_empty(), "{:?}", listing(&p.data));
    assert_eq!(
        listing(p.dir.path()),
        BTreeSet::from(["plant".to_string(), "plant/data".to_string()])
    );
}

#[tokio::test]
async fn a_draft_is_checked_without_being_saved() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    let stored = ok(&get_blocks(&data, &p).await).clone();
    let before = listing(&p.data);
    let grown = RECIPE.replace("temp : REAL;", "temp : REAL;\n  batch : DINT;");
    let a = call(
        &data,
        &p,
        "POST",
        "/check",
        &[],
        Some(json!({ "type": "RecipeData", "source": grown })),
    )
    .await;
    let body = ok(&a);
    assert_eq!(body["ok"], true);
    assert_ne!(body["blocks"][0]["layout"], stored["blocks"][0]["layout"]);
    assert_eq!(a.event, None);
    assert_eq!(listing(&p.data), before);
    assert_eq!(
        std::fs::read_to_string(p.data.join("types").join("RecipeData.st")).unwrap(),
        RECIPE
    );
    // A new type in a draft.
    let a = call(
        &data,
        &p,
        "POST",
        "/check",
        &[],
        Some(json!({ "type": "LineState", "source": LINE })),
    )
    .await;
    assert_eq!(ok(&a)["ok"], true);
    // A draft that does not check: the compiler's diagnostics, no layout.
    let a = call(
        &data,
        &p,
        "POST",
        "/check",
        &[],
        Some(json!({ "type": "RecipeData", "source": "TYPE RecipeData : STRUCT" })),
    )
    .await;
    let body = ok(&a);
    assert_eq!(body["ok"], false);
    assert_eq!(body["diagnostics"][0]["source"], "data/types/RecipeData.st");
    assert_eq!(
        keys(&body["blocks"][0]),
        BTreeSet::from(["name", "type", "retain"])
    );
    // A draft that checks but declares more than its type: the save's refusal, as a diagnostic.
    let a = call(&data, &p, "POST", "/check", &[], Some(json!({ "type": "LineState", "source": format!("{LINE}{}", "TYPE Extra : STRUCT a : INT; END_STRUCT; END_TYPE") }))).await;
    let body = ok(&a);
    assert_eq!(body["ok"], false);
    assert_eq!(
        messages(body),
        ["the source of type 'LineState' must declare the type LineState and nothing else; it declares type LineState, type Extra"]
    );
    assert_eq!(
        keys(&body["blocks"][0]),
        BTreeSet::from(["name", "type", "retain"])
    );
    // Both or neither.
    for given in [json!({ "type": "RecipeData" }), json!({ "source": RECIPE })] {
        let a = call(&data, &p, "POST", "/check", &[], Some(given)).await;
        assert_eq!(a.status, 400);
        assert_eq!(
            a.body,
            json!({ "error": "give both type and source, or neither" })
        );
    }
    let a = call(
        &data,
        &p,
        "POST",
        "/check",
        &[],
        Some(json!({ "type": "recipedata", "source": RECIPE })),
    )
    .await;
    assert_eq!(a.status, 409, "{}", a.body);
    let a = call(&data, &p, "POST", "/check", &[], Some(json!("text"))).await;
    assert_eq!(a.status, 400);
    assert_eq!(listing(&p.data), before);
}

#[tokio::test]
async fn a_call_without_a_data_directory_or_a_known_route_is_refused() {
    let data = Data::default();
    let mut call = HttpCall {
        method: "GET".into(),
        route: "/types".into(),
        params: Default::default(),
        query: Default::default(),
        body: None,
        identity: None,
        project: Some("plant".into()),
        data_dir: None,
        tags: None,
    };
    let (reply, event) = data.serve(&call).await;
    assert_eq!(reply.status, 500);
    assert_eq!(
        reply.body,
        json!({ "error": "the server gave the data module no data directory" })
    );
    assert_eq!(event, None);
    let p = project();
    call.data_dir = Some(p.data.display().to_string());
    call.route = "/nothing".into();
    assert_eq!(data.serve(&call).await.0.status, 404);
    // The body of a type is its source.
    let a = Answer::from(
        data.serve(&HttpCall {
            method: "PUT".into(),
            route: "/types/:type".into(),
            params: [("type".to_string(), "RecipeData".to_string())].into(),
            body: Some(json!({ "text": RECIPE })),
            ..call.clone()
        })
        .await,
    );
    assert_eq!(a.status, 400);
    assert!(a.body["error"]
        .as_str()
        .unwrap()
        .starts_with("the body is not what this route takes: "));
    assert!(listing(&p.data).is_empty());
}

impl From<(HttpReply, Option<Value>)> for Answer {
    fn from((reply, event): (HttpReply, Option<Value>)) -> Self {
        Answer {
            status: reply.status,
            body: reply.body,
            event,
        }
    }
}

#[test]
fn the_manifest_declares_eight_routes_each_a_tool_of_its_own() {
    let m = manifest();
    assert_eq!(m.id, MODULE_ID);
    assert_eq!(m.provides, PROVIDES);
    assert_eq!(m.version, "0.3.3");
    assert_eq!(m.kind, ModuleKind::Service);
    assert!(!m.always_on);
    let tools: Vec<(&str, &str, &str, Option<&str>)> = m
        .routes
        .iter()
        .map(|r| {
            (
                r.method.as_str(),
                r.path.as_str(),
                r.tool.as_str(),
                r.role.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        tools,
        [
            ("GET", "/types", "list_data_types", Some("viewer")),
            ("GET", "/types/:type", "get_data_type", Some("viewer")),
            ("PUT", "/types/:type", "save_data_type", Some("engineer")),
            (
                "DELETE",
                "/types/:type",
                "delete_data_type",
                Some("engineer")
            ),
            ("GET", "/blocks", "list_data_blocks", Some("viewer")),
            ("PUT", "/blocks/:block", "save_data_block", Some("engineer")),
            (
                "DELETE",
                "/blocks/:block",
                "delete_data_block",
                Some("engineer")
            ),
            ("POST", "/check", "check_data", Some("viewer")),
        ]
    );
    for r in &m.routes {
        assert_eq!(r.scope, RouteScope::Project);
        assert!(r.needs.is_empty());
        assert!(!r.tool.contains("logic"), "{}", r.tool);
        assert!(
            r.summary.contains("nothing is written, built or loaded")
                || r.summary.contains("Nothing is built or loaded")
                || r.summary.contains("Nothing is written, built or loaded"),
            "{}: {}",
            r.tool,
            r.summary
        );
    }
}

// -----------------------------------------------------------------------------
// Review of D3: two processes, files that are not text, links, spellings
// -----------------------------------------------------------------------------

/// One round of a race on a directory holding type `T` and no block: one call deletes `T`
/// (no block has it), the other saves block `X` of type `T`, at the same moment. With
/// `two_services`, each call is served by a `Data` of its own (each its own lock, as two
/// processes during a hot swap); otherwise both by one. The statuses, and whether the files
/// check afterwards.
fn race(two_services: bool) -> (u16, u16, bool) {
    let p = project();
    let rt = || {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
    };
    let t = "TYPE T : STRUCT a : INT; b : DINT; END_STRUCT; END_TYPE\n";
    let first = Data::default();
    assert_eq!(rt().block_on(put_type(&first, &p, "T", t)).status, 200);
    let second = Data::default();
    let other = if two_services { &second } else { &first };
    let barrier = std::sync::Barrier::new(2);
    let (deleted, saved) = std::thread::scope(|s| {
        let a = s.spawn(|| {
            let rt = rt();
            barrier.wait();
            rt.block_on(call(
                &first,
                &p,
                "DELETE",
                "/types/:type",
                &[("type", "T")],
                None,
            ))
            .status
        });
        let b = s.spawn(|| {
            let rt = rt();
            barrier.wait();
            rt.block_on(put_block(other, &p, "X", "T", false)).status
        });
        (a.join().unwrap(), b.join().unwrap())
    });
    let now = rt().block_on(get_blocks(&Data::default(), &p));
    assert!(
        p.data.join(LOCK_FILE).is_file(),
        "a write makes the lock file"
    );
    (deleted, saved, now.body["ok"] == true)
}

#[test]
fn a_write_holds_a_lock_another_process_waits_on() {
    // Before the lock, 198 of 200 rounds answered 200 to both and left a block of a type
    // that is not there.
    for round in 0..100 {
        let (deleted, saved, checks) = race(true);
        assert!(checks, "round {round}: the files do not check");
        assert!(
            matches!((deleted, saved), (200, 400) | (409, 200)),
            "round {round}: delete {deleted}, save {saved}: exactly one may be done"
        );
    }
}

#[test]
fn calls_to_one_service_at_the_same_moment_leave_files_that_check() {
    for round in 0..100 {
        let (deleted, saved, checks) = race(false);
        assert!(checks, "round {round}: the files do not check");
        assert!(
            matches!((deleted, saved), (200, 400) | (409, 200)),
            "round {round}: delete {deleted}, save {saved}"
        );
    }
}

#[tokio::test]
async fn a_type_file_that_is_not_text_does_not_check_and_its_own_routes_mend_it() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    let file = p.data.join("types").join("RecipeData.st");
    let latin1 = || {
        let mut bytes = RECIPE.as_bytes().to_vec();
        bytes.extend_from_slice(b"(* caf\xe9 *)\n"); // e-acute in Latin-1
        std::fs::write(&file, &bytes).unwrap();
    };
    latin1();
    // Listed, and the state does not check, saying which file and why.
    let list = call(&data, &p, "GET", "/types", &[], None).await;
    assert_eq!(*ok(&list), json!({ "types": [{ "name": "RecipeData" }] }));
    let blocks = get_blocks(&data, &p).await;
    let body = ok(&blocks);
    assert_eq!(body["ok"], false);
    let d = &body["diagnostics"][0];
    assert_eq!(d["source"], "data/types/RecipeData.st", "{body}");
    assert!(
        d["message"].as_str().unwrap().starts_with(
            "data/types/RecipeData.st cannot be read as a type's source: it is not UTF-8 text"
        ),
        "{body}"
    );
    // Its source cannot be given; that one route says so.
    let read = call(
        &data,
        &p,
        "GET",
        "/types/:type",
        &[("type", "RecipeData")],
        None,
    )
    .await;
    assert_eq!(read.status, 500, "{}", read.body);
    assert!(read.body["error"].as_str().unwrap().contains("not UTF-8"));
    // Another type cannot be saved beside it: the state would still not check.
    let other = put_type(&data, &p, "LineState", LINE).await;
    assert_eq!(other.status, 400, "{}", other.body);
    // Replaced by its own route.
    let mended = put_type(&data, &p, "RecipeData", RECIPE).await;
    assert_eq!(ok(&mended)["created"], false);
    assert_eq!(
        mended.body["changed"],
        Value::Null,
        "the state before did not check"
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), RECIPE);
    // Or deleted by it.
    latin1();
    let deleted = call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "RecipeData")],
        None,
    )
    .await;
    assert_eq!(
        *ok(&deleted),
        json!({ "deleted": "RecipeData", "blocks": [] })
    );
    assert!(!file.exists());
    // While a block has the type, it is not deleted, and the block cannot be deleted either
    // (the state left would not check); replacing the file mends it.
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    latin1();
    let refused = call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "RecipeData")],
        None,
    )
    .await;
    assert_eq!(refused.status, 409, "{}", refused.body);
    let refused = call(
        &data,
        &p,
        "DELETE",
        "/blocks/:block",
        &[("block", "Recipe")],
        None,
    )
    .await;
    assert_eq!(refused.status, 400, "{}", refused.body);
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    assert_eq!(ok(&get_blocks(&data, &p).await)["ok"], true);
}

/// A link planted at the temporary's name (the pid is predictable) is not written through:
/// the save stays inside the data directory and the type file is a file.
#[cfg(unix)]
#[tokio::test]
async fn a_link_at_the_temporarys_name_is_not_written_through() {
    let (data, p) = (Data::default(), project());
    let outside = p.dir.path().join("outside.txt");
    std::fs::write(&outside, "precious\n").unwrap();
    let types = p.data.join("types");
    std::fs::create_dir_all(&types).unwrap();
    let file = types.join("RecipeData.st");
    let tmp = temporary_path(&file).unwrap();
    std::os::unix::fs::symlink(&outside, &tmp).unwrap();
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "precious\n");
    assert!(std::fs::symlink_metadata(&file)
        .unwrap()
        .file_type()
        .is_file());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), RECIPE);
    assert!(std::fs::symlink_metadata(&tmp).is_err(), "the link is gone");
    let list = call(&data, &p, "GET", "/types", &[], None).await;
    assert_eq!(*ok(&list), json!({ "types": [{ "name": "RecipeData" }] }));
    // blocks.json goes the same way.
    let blocks = p.data.join("blocks.json");
    std::os::unix::fs::symlink(&outside, temporary_path(&blocks).unwrap()).unwrap();
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "precious\n");
    assert!(std::fs::symlink_metadata(&blocks)
        .unwrap()
        .file_type()
        .is_file());
}

#[test]
fn the_temporary_is_named_for_the_process() {
    let file = Path::new("types").join("RecipeData.st");
    assert_eq!(
        temporary_path(&file),
        Some(Path::new("types").join(format!(".RecipeData.st.{}.tmp", std::process::id())))
    );
}

/// A link in `types/` is not a type file, whatever it points at.
#[cfg(unix)]
#[tokio::test]
async fn a_link_in_types_is_not_a_type_file() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    let outside = p.dir.path().join("Line.st");
    std::fs::write(&outside, LINE).unwrap();
    std::os::unix::fs::symlink(&outside, p.data.join("types").join("LineState.st")).unwrap();
    let list = call(&data, &p, "GET", "/types", &[], None).await;
    assert_eq!(*ok(&list), json!({ "types": [{ "name": "RecipeData" }] }));
    let read = call(
        &data,
        &p,
        "GET",
        "/types/:type",
        &[("type", "LineState")],
        None,
    )
    .await;
    assert_eq!(read.status, 404, "{}", read.body);
    // A block of it is refused: there is no such type.
    let a = put_block(&data, &p, "Line", "LineState", false).await;
    assert_eq!(a.status, 400, "{}", a.body);
}

/// Two spellings of one type, made by hand on a file system that tells case apart: a request
/// that names one exactly reaches that one.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn an_exact_spelling_is_found_before_another() {
    let (data, p) = (Data::default(), project());
    let types = p.data.join("types");
    std::fs::create_dir_all(&types).unwrap();
    let lower = RECIPE.replace("RecipeData", "recipedata");
    std::fs::write(types.join("RecipeData.st"), RECIPE).unwrap();
    std::fs::write(types.join("recipedata.st"), &lower).unwrap();
    assert_eq!(listing(&types).len(), 2, "the file system folds case");
    let read = call(
        &data,
        &p,
        "GET",
        "/types/:type",
        &[("type", "recipedata")],
        None,
    )
    .await;
    assert_eq!(*ok(&read), json!({ "name": "recipedata", "source": lower }));
    let read = call(
        &data,
        &p,
        "GET",
        "/types/:type",
        &[("type", "RecipeData")],
        None,
    )
    .await;
    assert_eq!(ok(&read)["name"], "RecipeData");
    // Another spelling still reaches one of them.
    let read = call(
        &data,
        &p,
        "GET",
        "/types/:type",
        &[("type", "RECIPEDATA")],
        None,
    )
    .await;
    assert_eq!(read.status, 200);
    let deleted = call(
        &data,
        &p,
        "DELETE",
        "/types/:type",
        &[("type", "recipedata")],
        None,
    )
    .await;
    assert_eq!(ok(&deleted)["deleted"], "recipedata");
    assert_eq!(
        listing(&types),
        BTreeSet::from(["RecipeData.st".to_string()])
    );
}

/// A `blocks.json` holding serde_json's own key (`mythos_module::raw_value`) is a 500 naming
/// the file, as one that does not read, and nothing is written; the same file with the name
/// written plainly is read.
#[tokio::test]
async fn a_blocks_file_holding_serde_json_s_own_key_is_refused_naming_it() {
    let (data, p) = (Data::default(), project());
    let key = mythos_module::raw_value::RAW_VALUE_KEY;
    let path = p.data.join("blocks.json");
    let file = |name: &str| {
        format!(r#"{{"blocks": [{{"name": {name}, "type": "RecipeData", "retain": false}}]}}"#)
    };
    std::fs::write(&path, file(&format!(r#"{{"{key}": "\"Recipe\""}}"#))).unwrap();
    let before = listing(p.dir.path());
    let a = get_blocks(&data, &p).await;
    assert_eq!(a.status, 500, "{}", a.body);
    assert_eq!(
        a.body["error"],
        format!(
            "{} holds the key '{key}', which is not taken: a JSON reader may read its object as \
             another value, so what would be read is not the file's text",
            path.display()
        )
    );
    assert!(a.event.is_none());
    assert_eq!(listing(p.dir.path()), before, "nothing written");
    std::fs::write(&path, file(r#""Recipe""#)).unwrap();
    let a = get_blocks(&data, &p).await;
    assert_eq!(a.status, 200, "{}", a.body);
    assert_eq!(a.body["blocks"][0]["name"], "Recipe", "{}", a.body);
}

// -----------------------------------------------------------------------------
// A block typed by a function block of the library (ADR-014 §2.6)
// -----------------------------------------------------------------------------

/// A library source the data module could not compile if it tried: `Scale` is declared
/// nowhere it reads (in the logic module it would come from a package).
const MOTORS: &str = "FUNCTION_BLOCK Motor
VAR_INPUT start : BOOL; stop : BOOL; END_VAR
VAR_OUTPUT running : BOOL; speed : REAL; END_VAR
IF start THEN running := TRUE; END_IF;
IF stop THEN running := FALSE; END_IF;
speed := Scale(running);
END_FUNCTION_BLOCK

FUNCTION Twice : INT
VAR_INPUT x : INT; END_VAR
Twice := x * 2;
END_FUNCTION
";

/// The project's library directory, the logic module's: `<project>/logic/library`.
fn library_dir(p: &Project) -> PathBuf {
    p.data.parent().unwrap().join("logic").join("library")
}

fn write_library(p: &Project, file: &str, text: &str) {
    std::fs::create_dir_all(library_dir(p)).unwrap();
    std::fs::write(library_dir(p).join(file), text).unwrap();
}

#[tokio::test]
async fn a_block_typed_by_a_function_block_of_the_library_is_an_instance_without_a_layout() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    write_library(&p, "Motors.st", MOTORS);
    let logic_before = listing(&p.data.parent().unwrap().join("logic"));

    let a = put_block(&data, &p, "Motor1", "Motor", true).await;
    let body = ok(&a);
    assert_eq!(body["created"], true);
    // Listed as any new block is, though its layout is not this module's to know.
    assert_eq!(body["changed"], json!(["Motor1"]));
    assert_eq!(
        body["blocks"][1],
        json!({ "name": "Motor1", "type": "Motor", "retain": true, "instance": { "source": "Motors" } })
    );
    // The structure block beside it keeps its layout, and is not said to be an instance.
    assert_eq!(
        keys(&body["blocks"][0]),
        BTreeSet::from(["layout", "members", "name", "retain", "size", "type"])
    );
    assert_eq!(
        a.event,
        Some(json!({ "project": "plant", "what": "block", "name": "Motor1", "change": "saved" }))
    );
    assert_eq!(
        std::fs::read_to_string(p.data.join("blocks.json")).unwrap(),
        r#"{
  "blocks": [
    { "name": "Recipe", "type": "RecipeData", "retain": false },
    { "name": "Motor1", "type": "Motor", "retain": true }
  ]
}
"#
    );

    let listed = get_blocks(&data, &p).await;
    let listed = ok(&listed);
    assert_eq!(listed["ok"], true, "{listed}");
    assert_eq!(listed["blocks"], body["blocks"]);
    // What a block's type may be besides a type of the project: the function blocks alone,
    // never the function beside them.
    assert_eq!(
        listed["function_blocks"],
        json!([{ "name": "Motor", "source": "Motors" }])
    );
    assert!(listed.get("library_problem").is_none(), "{listed}");

    // Names are compared without regard to case, as everywhere.
    let other = put_block(&data, &p, "Motor2", "MOTOR", false).await;
    assert_eq!(
        ok(&other)["blocks"][2],
        json!({ "name": "Motor2", "type": "MOTOR", "retain": false, "instance": { "source": "Motors" } })
    );

    // The library was read and nothing else: no file of the logic module was made or changed.
    assert_eq!(
        listing(&p.data.parent().unwrap().join("logic")),
        logic_before
    );
    assert_eq!(
        std::fs::read_to_string(library_dir(&p).join("Motors.st")).unwrap(),
        MOTORS
    );
}

#[tokio::test]
async fn what_is_not_a_function_block_of_the_library_is_refused_as_a_blocks_type() {
    let (data, p) = (Data::default(), project());
    write_library(&p, "Motors.st", MOTORS);
    // Outside the library's file rule: none of these is a library source.
    write_library(
        &p,
        "notes.txt",
        "FUNCTION_BLOCK Noted\nEND_FUNCTION_BLOCK\n",
    );
    write_library(&p, "1x.st", "FUNCTION_BLOCK Digit\nEND_FUNCTION_BLOCK\n");
    write_library(&p, "Upper.ST", "FUNCTION_BLOCK Upper\nEND_FUNCTION_BLOCK\n");
    write_library(&p, "CON.st", "FUNCTION_BLOCK Device\nEND_FUNCTION_BLOCK\n");
    std::fs::create_dir_all(library_dir(&p).join("Folder.st")).unwrap();
    // Nothing outside the rule is offered, and nothing is said to be unknown for it.
    let listed = get_blocks(&data, &p).await;
    assert_eq!(
        ok(&listed)["function_blocks"],
        json!([{ "name": "Motor", "source": "Motors" }])
    );
    assert!(
        listed.body.get("library_problem").is_none(),
        "{}",
        listed.body
    );

    let table = [
        // A function of the library is no function block.
        ("B", "Twice", "data block 'B': there is no type Twice"),
        ("B", "Noted", "data block 'B': there is no type Noted"),
        ("B", "Digit", "data block 'B': there is no type Digit"),
        ("B", "Upper", "data block 'B': there is no type Upper"),
        ("B", "Device", "data block 'B': there is no type Device"),
        // A block needs a name of its own, also against the function block it is an instance of.
        ("Motor", "Motor", "data block 'Motor': Motor is also the name of a type or POU of the project; a data block needs its own"),
        ("IF", "Motor", "data block 'IF': IF is a keyword of IEC 61131-3 and cannot be used as a name"),
        // The standard library's are not taken yet, and that is said.
        ("B", "TON", "data block 'B' is a TON; a data block is an instance of a structure type or of a function block type (a function block of the standard library is not taken as a data block's type yet)"),
    ];
    for (name, ty, message) in table {
        let a = put_block(&data, &p, name, ty, false).await;
        assert_eq!(a.status, 400, "{name} {ty}: {}", a.body);
        assert!(
            messages(&a.body).contains(&message.to_string()),
            "{name} {ty}: {}",
            a.body
        );
        assert!(!p.data.join("blocks.json").exists(), "{name} {ty}");
    }
    // The same name twice is one block too many, whatever its type is.
    ok(&put_block(&data, &p, "Motor1", "Motor", false).await);
    let twice = put_block(&data, &p, "motor1", "Motor", false).await;
    assert_eq!(twice.status, 409, "{}", twice.body);
}

#[tokio::test]
async fn a_type_of_the_project_comes_before_a_function_block_of_the_same_name() {
    let (data, p) = (Data::default(), project());
    write_library(&p, "Motors.st", MOTORS);
    ok(&put_block(&data, &p, "Motor1", "Motor", false).await);
    let as_type = "TYPE Motor : STRUCT rpm : INT; END_STRUCT; END_TYPE\n";

    // A type of that name would make Motor1 an instance of the type: refused, nothing written.
    let said = "'Motor' is a function block of the library and the type of data block 'Motor1': a type of that name would change what those blocks are; delete them or give them another type first";
    let a = put_type(&data, &p, "Motor", as_type).await;
    assert_eq!(
        (a.status, a.body["error"].as_str()),
        (409, Some(said)),
        "{}",
        a.body
    );
    assert_eq!(a.event, None);
    assert!(!p.data.join("types").join("Motor.st").exists());
    let draft = call(
        &data,
        &p,
        "POST",
        "/check",
        &[],
        Some(json!({ "type": "Motor", "source": as_type })),
    )
    .await;
    assert_eq!(
        (draft.status, draft.body["error"].as_str()),
        (409, Some(said)),
        "{}",
        draft.body
    );

    // With no instance of the function block the type is saved, and a block of that type is
    // then an instance of the type, laid out here.
    ok(&call(
        &data,
        &p,
        "DELETE",
        "/blocks/:block",
        &[("block", "Motor1")],
        None,
    )
    .await);
    ok(&put_type(&data, &p, "Motor", as_type).await);
    let b = put_block(&data, &p, "Motor1", "Motor", false).await;
    let block = &ok(&b)["blocks"][0];
    assert_eq!(
        keys(block),
        BTreeSet::from(["layout", "members", "name", "retain", "size", "type"])
    );
    assert_eq!(block["members"][0]["name"], "rpm");
    assert_eq!(ok(&b)["changed"], json!(["Motor1"]));
}

#[tokio::test]
async fn an_instance_whose_function_block_is_gone_does_not_check_and_can_be_deleted() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    write_library(&p, "Motors.st", MOTORS);
    ok(&put_block(&data, &p, "Motor1", "Motor", false).await);

    // The logic module's library no longer declares Motor.
    write_library(&p, "Motors.st", "FUNCTION_BLOCK Pump\nEND_FUNCTION_BLOCK\n");
    let listed = get_blocks(&data, &p).await;
    let listed = ok(&listed);
    assert_eq!(listed["ok"], false);
    assert_eq!(
        messages(listed),
        ["data block 'Motor1': there is no type Motor"]
    );
    // No block has a layout then, and Motor1 is no longer said to be an instance.
    assert_eq!(
        listed["blocks"],
        json!([
            { "name": "Recipe", "type": "RecipeData", "retain": false },
            { "name": "Motor1", "type": "Motor", "retain": false },
        ])
    );
    // It is mended by deleting the block, or by giving it a type that is there.
    let mended = put_block(&data, &p, "Motor1", "Pump", false).await;
    assert_eq!(
        ok(&mended)["blocks"][1],
        json!({ "name": "Motor1", "type": "Pump", "retain": false, "instance": { "source": "Motors" } })
    );
    write_library(&p, "Motors.st", "");
    let deleted = call(
        &data,
        &p,
        "DELETE",
        "/blocks/:block",
        &[("block", "Motor1")],
        None,
    )
    .await;
    assert_eq!(ok(&deleted)["deleted"], "Motor1");
    assert_eq!(ok(&get_blocks(&data, &p).await)["ok"], true);
}

/// A file where the library's directory is: listing it fails, and that is the reason given.
/// Unix only: what Windows answers for listing a file as a directory is NOT MEASURED here.
#[cfg(unix)]
#[tokio::test]
async fn a_library_that_cannot_be_listed_is_why_a_block_of_no_project_type_does_not_check() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    std::fs::create_dir_all(library_dir(&p).parent().unwrap()).unwrap();
    std::fs::write(library_dir(&p), "not a directory").unwrap();

    let a = put_block(&data, &p, "Motor1", "Motor", false).await;
    assert_eq!(a.status, 400, "{}", a.body);
    let said = messages(&a.body);
    assert_eq!(said.len(), 1, "{said:?}");
    assert!(
        said[0].starts_with("data block 'Motor1' is a Motor, which is no type of the project; whether it is a function block of the library is not known: logic/library cannot be read ("),
        "{said:?}"
    );
    assert!(!p.data.join("blocks.json").exists());
    // Which function blocks there are is not known, and the list says so with why.
    let listed = get_blocks(&data, &p).await;
    let listed = ok(&listed);
    assert_eq!(listed["function_blocks"], Value::Null, "{listed}");
    assert!(
        listed["library_problem"]
            .as_str()
            .unwrap()
            .starts_with("logic/library cannot be read ("),
        "{listed}"
    );
    // A block of a type of the project needs nothing of the library.
    let b = put_block(&data, &p, "Recipe", "RecipeData", false).await;
    assert_eq!(
        keys(&ok(&b)["blocks"][0]),
        BTreeSet::from(["layout", "members", "name", "retain", "size", "type"])
    );
}

#[tokio::test]
async fn what_a_library_source_that_cannot_be_read_declares_is_not_known_and_said_so() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    write_library(&p, "Motors.st", MOTORS);
    // Not text: what it declares cannot be read.
    std::fs::write(
        library_dir(&p).join("Latin.st"),
        b"FUNCTION_BLOCK Pump (* caf\xe9 *)\nEND_FUNCTION_BLOCK\n",
    )
    .unwrap();
    let why = "logic/library/Latin.st cannot be read (stream did not contain valid UTF-8)";

    // The list is what the sources that could be read declare, and it says that it is not all.
    let listed = get_blocks(&data, &p).await;
    let listed = ok(&listed);
    assert_eq!(
        listed["function_blocks"],
        json!([{ "name": "Motor", "source": "Motors" }])
    );
    assert_eq!(listed["library_problem"], why, "{listed}");
    assert_eq!(listed["ok"], true, "{listed}");

    // A type that is neither a type of the project nor a function block that was read: not
    // "there is no type Pump", which nobody knows.
    let a = put_block(&data, &p, "P1", "Pump", false).await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        messages(&a.body),
        [format!("data block 'P1' is a Pump, which is no type of the project; whether it is a function block of the library is not known: {why}")]
    );
    assert!(!p.data.join("blocks.json").exists());
    // What was read is taken as ever, and so is a type of the project.
    let m = put_block(&data, &p, "Motor1", "Motor", false).await;
    assert_eq!(
        ok(&m)["blocks"][0]["instance"],
        json!({ "source": "Motors" })
    );
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
    let checked = call(&data, &p, "POST", "/check", &[], None).await;
    assert_eq!(ok(&checked)["library_problem"], why);
    assert_eq!(checked.body["ok"], true, "{}", checked.body);
}

#[tokio::test]
async fn the_function_blocks_listed_are_the_ones_a_block_can_be_an_instance_of() {
    let (data, p) = (Data::default(), project());
    // A type of the project hides the function block of its name.
    ok(&put_type(
        &data,
        &p,
        "Pump",
        "TYPE Pump : STRUCT flow : REAL; END_STRUCT; END_TYPE\n",
    )
    .await);
    write_library(&p, "A.st", "FUNCTION_BLOCK Motor\nEND_FUNCTION_BLOCK\n");
    // Declared again, twice, in another spelling: the first declaration is the one.
    write_library(
        &p,
        "B.st",
        "FUNCTION_BLOCK motor\nEND_FUNCTION_BLOCK\nFUNCTION_BLOCK MOTOR\nEND_FUNCTION_BLOCK\nFUNCTION_BLOCK Valve\nEND_FUNCTION_BLOCK\n",
    );
    // Names no block's type can be: the standard's, an elementary type, a keyword.
    write_library(
        &p,
        "Odd.st",
        "FUNCTION_BLOCK Pump\nEND_FUNCTION_BLOCK\n\nFUNCTION_BLOCK TON\nEND_FUNCTION_BLOCK\nFUNCTION_BLOCK INT\nEND_FUNCTION_BLOCK\nFUNCTION_BLOCK BY\nEND_FUNCTION_BLOCK\n",
    );

    let want = json!([
        { "name": "Motor", "source": "A" },
        { "name": "Valve", "source": "B" },
    ]);
    let listed = get_blocks(&data, &p).await;
    assert_eq!(ok(&listed)["function_blocks"], want, "{}", listed.body);
    assert!(listed.body.get("library_problem").is_none());
    let checked = call(&data, &p, "POST", "/check", &[], None).await;
    assert_eq!(ok(&checked)["function_blocks"], want);

    // The source answered for a block is the one listed for its function block.
    let a = put_block(&data, &p, "M1", "motor", false).await;
    assert_eq!(ok(&a)["blocks"][0]["instance"], json!({ "source": "A" }));
    // A block of the hidden name is an instance of the type, with a layout.
    let b = put_block(&data, &p, "P1", "Pump", false).await;
    assert!(ok(&b)["blocks"][1].get("instance").is_none(), "{}", b.body);
    assert!(b.body["blocks"][1]["layout"].is_string(), "{}", b.body);

    // What is not listed is refused, and the refusal is said of the whole library source: the
    // module compiled a stand-in, whose lines are not the source's.
    let t = put_block(&data, &p, "T1", "TON", false).await;
    assert_eq!(t.status, 400, "{}", t.body);
    let found: Vec<&Value> = t.body["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|d| d.get("source").is_some())
        .collect();
    assert_eq!(found.len(), 1, "{}", t.body);
    assert_eq!(
        *found[0],
        json!({
            "source": "logic/library/Odd.st",
            "message": "TON is a name of the standard; choose another",
            "line": 0, "col": 0, "end_line": 0, "end_col": 0,
        }),
        "{}",
        t.body
    );
}

#[tokio::test]
async fn a_block_that_becomes_an_instance_or_stops_being_one_is_said_to_have_changed() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    write_library(
        &p,
        "Motors.st",
        &format!("{MOTORS}FUNCTION_BLOCK Valve\nEND_FUNCTION_BLOCK\n"),
    );
    ok(&put_block(&data, &p, "Keep", "RecipeData", false).await);
    ok(&put_block(&data, &p, "R", "RecipeData", false).await);

    // Laid out before, an instance now: what programs built with it hold is no longer it.
    let a = put_block(&data, &p, "R", "Motor", false).await;
    assert_eq!(ok(&a)["changed"], json!(["R"]), "{}", a.body);
    assert_eq!(a.body["created"], false);
    // The same instance saved again, in another spelling and retained: nothing changed.
    let b = put_block(&data, &p, "R", "MOTOR", true).await;
    assert_eq!(ok(&b)["changed"], json!([]), "{}", b.body);
    // An instance of another function block.
    let c = put_block(&data, &p, "R", "Valve", true).await;
    assert_eq!(ok(&c)["changed"], json!(["R"]), "{}", c.body);
    // And back to a structure.
    let d = put_block(&data, &p, "R", "RecipeData", true).await;
    assert_eq!(ok(&d)["changed"], json!(["R"]), "{}", d.body);
    // A type saved as it is changes no block, an instance among them or not.
    ok(&put_block(&data, &p, "M", "Motor", false).await);
    let e = put_type(&data, &p, "RecipeData", RECIPE).await;
    assert_eq!(ok(&e)["changed"], json!([]), "{}", e.body);
}

#[tokio::test]
async fn a_block_named_as_a_function_block_of_the_library_is_refused_whoever_uses_it() {
    let (data, p) = (Data::default(), project());
    ok(&put_type(&data, &p, "RecipeData", RECIPE).await);
    write_library(&p, "Motors.st", MOTORS);
    // No block is an instance of Motor: the name is the library's all the same, and the
    // logic module would refuse the project for it.
    let a = put_block(&data, &p, "motor", "RecipeData", false).await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        messages(&a.body),
        ["data block 'motor': motor is also the name of a type or POU of the project; a data block needs its own"]
    );
    assert!(!p.data.join("blocks.json").exists());
    // A function of the library is not known here: the logic module tells that one.
    ok(&put_block(&data, &p, "Recipe", "RecipeData", false).await);
}

#[tokio::test]
async fn a_graphical_library_function_block_is_offered_as_an_instance_without_a_layout() {
    const GRAPHIC: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous>
    <pou name="Valve" pouType="functionBlock">
      <interface><inputVars><variable name="Enable"><type><BOOL/></type></variable></inputVars><outputVars><variable name="Active"><type><BOOL/></type></variable></outputVars></interface>
      <body><FBD><inVariable localId="1"><position x="0" y="0"/><connectionPointOut/><expression>Enable</expression></inVariable><outVariable localId="2"><position x="200" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><expression>Active</expression></outVariable></FBD></body>
    </pou>
  </pous></types>
</project>"#;
    let (data, p) = (Data::default(), project());
    write_library(&p, "Visual.xml", GRAPHIC);

    let answer = put_block(&data, &p, "Valve1", "Valve", false).await;
    let created = ok(&answer);
    assert_eq!(
        created["blocks"][0],
        json!({"name": "Valve1", "type": "Valve", "retain": false, "instance": {"source": "Visual"}})
    );
    assert_eq!(created["changed"], json!(["Valve1"]));
}

#[test]
fn a_library_source_is_a_file_named_by_the_logic_modules_rule() {
    for (file, stem) in [
        ("Motors.st", Some("Motors")),
        ("a_b9.st", Some("a_b9")),
        ("a__b.st", Some("a__b")),
        ("_a.st", None),
        ("1x.st", None),
        ("Motors.ST", None),
        ("Motors.txt", None),
        ("Motors", None),
        (".st", None),
        ("CON.st", None),
        ("lpt1.st", None),
        ("é.st", None),
    ] {
        assert_eq!(library_source_stem(file), stem, "{file}");
    }
    assert_eq!(
        library_source_stem(&format!("{}.st", "a".repeat(64))),
        Some("a".repeat(64).as_str())
    );
    assert_eq!(library_source_stem(&format!("{}.st", "a".repeat(65))), None);
}
