#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The release checks start every finished program this way, because no test can read a version from a window.
    if std::env::args_os()
        .nth(1)
        .is_some_and(|argument| argument == "--version")
    {
        println!("Support {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    support_lib::run();
}
