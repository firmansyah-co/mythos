//! Sign three revisions on the host, then run the same recovery sequence on the
//! host and in QEMU. Only the public key and the signed messages enter the image.
//! See scripts/logic-vm-on-emulators.sh. There is no flash or device I/O here.
#![cfg_attr(target_os = "none", no_std, no_main)]

use mythos_logic_runtime_core::{
    banks::{verify, Banks, Target, Verified},
    RunError, Runtime,
};
use mythos_logic_vm::{crc32, Fault};

fn scan(image: &Verified<'_>) -> Result<(u32, u32), RunError> {
    let message = image.message();
    let (mut vm, info) =
        Runtime::<256, 64, 16>::load_envelope(message.envelope, message.info.target_profile)
            .unwrap();
    vm.start().unwrap();
    let report = vm.scan(0, info.cycle_budget)?;
    let mut snapshot = [0u8; 256];
    let used = &mut snapshot[..vm.memory_size()];
    vm.snapshot(used).unwrap();
    Ok((report.instructions, crc32(used)))
}

fn recovery(target: Target, fixture: &[u8]) -> (u32, u32) {
    let (public, records) = fixture.split_at(32);
    let key = public.try_into().unwrap();
    // The three messages for this one program have identical lengths.
    let mut entries = records.chunks_exact(records.len() / 3);
    let mut next = || {
        let (signature, bytes) = entries.next().unwrap().split_at(64);
        assert!(verify(bytes, target, key, &[0; 64]).is_err());
        verify(bytes, target, key, signature.try_into().unwrap()).unwrap()
    };
    let mut banks = Banks::default();
    let first = next();
    let a = banks.stage(&first).unwrap();
    banks.begin_trial(1).unwrap();
    let expected = scan(&first).unwrap();
    banks.confirm(&first).unwrap();

    let failed = next();
    banks.stage(&failed).unwrap();
    banks.begin_trial(2).unwrap();
    assert_eq!(scan(&failed), Err(RunError::Fault(Fault::BudgetExceeded)));
    banks.discard();
    assert_eq!(banks.active(), Some(a));

    let third = next();
    banks.stage(&third).unwrap();
    banks.begin_trial(3).unwrap();
    assert_eq!(scan(&third).unwrap(), expected);
    banks.confirm(&third).unwrap();
    assert_eq!(banks.other().unwrap().1, a);
    let recovered = scan(&first).unwrap();
    assert_eq!(recovered, expected);
    banks.confirm(&first).unwrap();
    assert_eq!(banks.active(), Some(a));
    assert!(banks.stage(&third).is_err());
    recovered
}

#[cfg(not(target_os = "none"))]
fn main() {
    use ed25519_dalek::{Signer, SigningKey};
    use mythos_logic_runtime_core::{banks::AUTH_DOMAIN, envelope_size, write_envelope};
    let mut args = std::env::args().skip(1);
    let target = match args.next().as_deref() {
        Some("rp2040") => Target::Rp2040,
        Some("esp32") => Target::Esp32,
        _ => panic!("expected rp2040 or esp32 and a fixture output path"),
    };
    let code = include_bytes!(
        "../../mythos-logic-compiler/tests/fixtures/format1/integers_and_control.mlbc"
    );
    let test_key = SigningKey::from_bytes(&[12; 32]);
    let mut fixture = test_key.verifying_key().to_bytes().to_vec();
    for (revision, budget) in [(1u64, 100_000), (2, 1), (3, 100_000)] {
        let mut envelope = vec![0; envelope_size(code.len()).unwrap()];
        write_envelope(&mut envelope, code, target.id(), target.limits(), budget).unwrap();
        let mut message = AUTH_DOMAIN.to_vec();
        message.extend(target.id().to_le_bytes());
        message.push(1);
        message.extend(revision.to_le_bytes());
        for field in [b"Counter".as_slice(), b"test", &envelope] {
            message.extend((field.len() as u64).to_le_bytes());
            message.extend(field);
        }
        fixture.extend(test_key.sign(&message).to_bytes());
        fixture.extend(message);
    }
    let (instructions, checksum) = recovery(target, &fixture);
    std::fs::write(args.next().expect("fixture path"), fixture).unwrap();
    println!("{instructions:08x} {checksum:08x}");
}

#[cfg(target_os = "none")]
include!("../../mythos-logic-vm/examples/on_target/machines.rs");

#[cfg(target_os = "none")]
fn run() -> ! {
    #[cfg(target_arch = "arm")]
    let target = Target::Rp2040;
    #[cfg(target_arch = "riscv32")]
    let target = Target::Esp32;
    let (instructions, checksum) = recovery(target, include_bytes!(env!("MYTHOS_SLOT_FIXTURE")));
    for (value, separator) in [(instructions, b' '), (checksum, b'\n')] {
        for shift in (0..8).rev() {
            machine::put(b"0123456789abcdef"[((value >> (shift * 4)) & 15) as usize]);
        }
        machine::put(separator);
    }
    machine::exit(true)
}

#[cfg(target_os = "none")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    machine::exit(false)
}
