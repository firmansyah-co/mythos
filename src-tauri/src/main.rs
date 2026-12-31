//! # MythOS Industrial Workbench - Tauri v2 Desktop Wrapper
//!
//! Hosts the runtime-free IDE shell, with an explicit local-controller opt-in for simulation,
//! and handles clean shutdown hooks.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() -> Result<(), Box<dyn std::error::Error>> {
    mythos_core::server::init_logging();
    mythos_desktop_lib::run()
}
