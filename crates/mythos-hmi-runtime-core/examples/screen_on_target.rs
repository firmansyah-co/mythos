//! Exercise the same MHMI file checked against the compiler by the HMI module tests.
//! This QEMU fixture has a single telemetry slot. No display or hardware is required.
#![cfg_attr(target_os = "none", no_std, no_main)]

use mythos_hmi_runtime_core::{screen::Screen, Quality, Value};

fn check_screen() {
    let bytes = include_bytes!("../tests/fixtures/boiler.mhmi");
    let screen = Screen::decode(core::hint::black_box(bytes)).unwrap();
    assert!(screen.released);
    assert_eq!(screen.elements().count(), 3);
    let mut runtime = screen
        .load::<1>(|uri| (uri == "Line.Steam").then_some(7))
        .unwrap();
    let field = runtime.widget(0).unwrap();
    assert_eq!(field.quality, Quality::Unknown);
    assert_eq!(field.value, None);
    runtime.sample(7, Value::I32(42), Quality::Good);
    assert_eq!(runtime.widget(0).unwrap().value, Some(Value::I32(42)));
    assert!(!runtime.request_write(7, Value::I32(43)));
    runtime.sample(7, Value::I32(42), Quality::Stale);
    assert_eq!(runtime.widget(0).unwrap().quality, Quality::Stale);
}

#[cfg(not(target_os = "none"))]
fn main() {
    check_screen();
}

#[cfg(target_os = "none")]
include!("../../mythos-logic-vm/examples/on_target/machines.rs");

#[cfg(target_os = "none")]
fn run() -> ! {
    check_screen();
    for byte in b"MHMI OK\n" {
        machine::put(*byte);
    }
    machine::exit(true)
}

#[cfg(target_os = "none")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    machine::exit(false)
}
