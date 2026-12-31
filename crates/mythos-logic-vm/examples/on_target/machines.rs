// QEMU entry points and output shared by the VM and signed slot recovery fixtures.
#[cfg(target_arch = "arm")]
mod machine {
    //! Arm semihosting: the debugger (here QEMU) serves the calls.
    use core::arch::asm;

    fn call(op: usize, arg: usize) -> usize {
        let result: usize;
        // SAFETY: the semihosting trap. QEMU handles it and returns in r0; no memory of
        // ours is touched beyond what `arg` points to, which the callers keep alive.
        unsafe {
            asm!("bkpt #0xAB", inout("r0") op => result, in("r1") arg, options(nostack));
        }
        result
    }
    pub fn put(byte: u8) {
        call(0x03, &byte as *const u8 as usize); // SYS_WRITEC
    }
    pub fn exit(ok: bool) -> ! {
        // SYS_EXIT with ADP_Stopped_ApplicationExit, or ADP_Stopped_RunTimeErrorUnknown.
        call(0x18, if ok { 0x20026 } else { 0x20023 });
        #[allow(clippy::empty_loop)]
        loop {}
    }

    /// The reset vector; the linker script puts the initial stack pointer before it.
    #[link_section = ".vector_table.reset"]
    #[no_mangle]
    pub static RESET_VECTOR: extern "C" fn() -> ! = reset;

    #[no_mangle]
    pub extern "C" fn reset() -> ! {
        super::run()
    }
}

#[cfg(target_arch = "riscv32")]
mod machine {
    //! QEMU's RISC-V `virt` machine: a 16550 UART and the SiFive test finisher.
    use core::arch::global_asm;
    use core::ptr::write_volatile;

    global_asm!(
        ".section .text.entry",
        ".globl _start",
        "_start:",
        "la sp, _stack_top",
        "call rust_main",
    );

    pub fn put(byte: u8) {
        // SAFETY: the UART's transmit register on this machine.
        unsafe { write_volatile(0x1000_0000 as *mut u8, byte) }
    }
    pub fn exit(ok: bool) -> ! {
        // SAFETY: the test finisher on this machine; 0x5555 passes, 0x3333 fails.
        unsafe { write_volatile(0x10_0000 as *mut u32, if ok { 0x5555 } else { 0x1_3333 }) }
        #[allow(clippy::empty_loop)]
        loop {}
    }

    #[no_mangle]
    pub extern "C" fn rust_main() -> ! {
        super::run()
    }
}
