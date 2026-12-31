use mythos_hmi_runtime_core::{
    screen::{Kind, LoadError, Screen, MAX_BYTES},
    Quality, Value,
};

const IMAGE: &[u8] = include_bytes!("fixtures/boiler.mhmi");

#[test]
fn released_screen_preserves_layout_text_and_quality_without_granting_writes() {
    let screen = Screen::decode(IMAGE).unwrap();
    assert_eq!(
        (screen.project, screen.id, screen.name),
        ("plant_a", "screen_1", "Boiler")
    );
    assert_eq!((screen.width, screen.height), (320, 240));
    assert!(screen.released && screen.is_root);
    let elements: Vec<_> = screen.elements().collect();
    assert_eq!(elements.len(), 3);
    assert_eq!(
        (elements[0].kind, elements[0].caption),
        (Kind::Text, "Boiler 1")
    );
    let input = elements[1];
    assert_eq!(
        (
            input.id,
            input.kind,
            input.x,
            input.y,
            input.width,
            input.height
        ),
        ("temperature", Kind::IoField, 8, 48, 200, 56)
    );
    let field = input.fields().next().unwrap();
    assert_eq!(
        (input.caption, field.unit, field.uri),
        ("Steam", "°C", "Line.Steam")
    );
    assert_eq!(elements[2].fields().next().unwrap().uri, "");
    assert!(matches!(
        screen.load::<1>(|_| None),
        Err(LoadError::Unresolved("Line.Steam"))
    ));
    assert!(matches!(
        screen.load::<0>(|_| Some(11)),
        Err(LoadError::Capacity)
    ));
    let mut runtime = screen
        .load::<1>(|uri| (uri == "Line.Steam").then_some(11))
        .unwrap();
    let initial = runtime.widget(0).unwrap();
    assert_eq!(
        (initial.tag_id, initial.quality, initial.value),
        (11, Quality::Unknown, None)
    );
    runtime.sample(11, Value::I32(5), Quality::Good);
    assert!(!runtime.request_write(11, Value::I32(9)));
    runtime.sample(11, Value::I32(8), Quality::Forced);
    assert!(runtime.widget(0).unwrap().forced);
    assert_eq!(runtime.take_intent(), None);
}

#[test]
fn incomplete_corrupt_oversize_and_extra_data_are_rejected() {
    for i in 0..IMAGE.len() {
        assert!(Screen::decode(&IMAGE[..i]).is_err());
        let mut modified = IMAGE.to_vec();
        modified[i] ^= 1;
        assert!(Screen::decode(&modified).is_err(), "byte {i}");
    }
    assert!(Screen::decode(&[IMAGE, &[0]].concat()).is_err());
    assert!(Screen::decode(&vec![0; MAX_BYTES + 1]).is_err());
}

#[test]
fn a_good_crc_cannot_make_invalid_geometry_or_unknown_widgets_valid() {
    let mut reader = minicbor::Decoder::new(IMAGE);
    reader.array().unwrap();
    reader.str().unwrap();
    reader.u16().unwrap();
    let payload = reader.bytes().unwrap();
    let mut item = minicbor::Decoder::new(payload);
    item.array().unwrap();
    for _ in 0..7 {
        item.skip().unwrap();
    }
    let items = item.position();
    item.array().unwrap();
    item.array().unwrap();
    item.str().unwrap();
    let x = item.position();
    item.u16().unwrap();
    item.u16().unwrap();
    item.u16().unwrap();
    let height = item.position();
    item.u16().unwrap();
    let kind = item.position();
    for (offset, byte) in [
        (items, 0x9f),
        (items, 0x82),
        (x, 0x20),
        (height + 1, 0),
        (kind, 9),
        (kind, 1),
    ] {
        let mut body = payload.to_vec();
        body[offset] = byte;
        let mut buf = [0u8; 512];
        let mut enc = minicbor::Encoder::new(&mut buf[..]);
        enc.array(4)
            .unwrap()
            .str("MHMI")
            .unwrap()
            .u16(1)
            .unwrap()
            .bytes(&body)
            .unwrap()
            .u32(crc32fast::hash(&body))
            .unwrap();
        let remaining = enc.into_writer().len();
        assert!(
            Screen::decode(&buf[..buf.len() - remaining]).is_err(),
            "offset {offset}"
        );
    }
}
