#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
compile_error!("Support supports Windows, macOS, and Linux desktop targets.");

mod about;
mod ai_service;
mod audio;
mod backup;
mod commands;
mod core;
mod domain;
mod error;
mod handoff;
mod knowledge;
mod models;
mod native_locale;
mod recording;
mod secrets;
mod storage;
mod telephony;
mod telephony_commands;
mod workbench;
mod workbench_commands;

use crate::core::AppCore;
use std::sync::{Arc, atomic::Ordering};
use tauri::{
    Emitter, Manager,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Menu items with this prefix are commands of the page, which receives the rest of the identifier.
const MENU_COMMAND: &str = "menu:";

/// Windows and Linux have no menu bar, so the tray offers About as well.
fn about_item(app: &tauri::AppHandle, locale: &str) -> tauri::Result<MenuItem<tauri::Wry>> {
    let title = native_locale::text(locale, "about").replace("{name}", &app.package_info().name);
    MenuItem::with_id(
        app,
        format!("{MENU_COMMAND}about"),
        title,
        true,
        None::<&str>,
    )
}

fn tray_menu(app: &tauri::AppHandle, locale: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let labels = ["trayOpen", "trayRecord", "quit"].map(|key| native_locale::text(locale, key));
    let show = MenuItem::with_id(app, "show", labels[0].as_str(), true, None::<&str>)?;
    let record = MenuItem::with_id(app, "record", labels[1].as_str(), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", labels[2].as_str(), true, None::<&str>)?;
    Menu::with_items(app, &[&show, &record, &about_item(app, locale)?, &quit])
}

#[cfg(target_os = "macos")]
fn main_menu(app: &tauri::AppHandle, locale: &str) -> tauri::Result<Menu<tauri::Wry>> {
    use tauri::menu::{HELP_SUBMENU_ID, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID};

    let label = |key: &str| native_locale::text(locale, key);
    // The predefined macOS Quit item calls NSApplication.terminate directly,
    // bypassing ExitRequested. Keep native editing/window menus, but send Quit
    // through the same draft and active-job checks as the tray and window.
    let quit = MenuItem::with_id(app, "app-quit", label("quit"), true, Some("CmdOrCtrl+Q"))?;
    // These have the shortcuts of the page. The page also handles them on Windows and Linux, which have no menu bar.
    let command = |id: &str, key: &str, shortcut: Option<&str>| {
        MenuItem::with_id(
            app,
            format!("{MENU_COMMAND}{id}"),
            label(key),
            true,
            shortcut,
        )
    };
    // The same menus as Menu::default, which has English titles only.
    Menu::with_items(
        app,
        &[
            &Submenu::with_id_and_items(
                app,
                "support-app",
                &app.package_info().name,
                true,
                &[
                    &about_item(app, locale)?,
                    &PredefinedMenuItem::separator(app)?,
                    &command("settings", "menuSettings", Some("CmdOrCtrl+,"))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::services(app, Some(&label("menuServices")))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, Some(&label("menuHide")))?,
                    &PredefinedMenuItem::hide_others(app, Some(&label("menuHideOthers")))?,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?,
            &Submenu::with_items(
                app,
                label("menuFile"),
                true,
                &[
                    &command("new-note", "newNote", Some("CmdOrCtrl+N"))?,
                    &command("import", "importText", None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::close_window(app, Some(&label("menuCloseWindow")))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                label("menuEdit"),
                true,
                &[
                    &PredefinedMenuItem::undo(app, Some(&label("menuUndo")))?,
                    &PredefinedMenuItem::redo(app, Some(&label("menuRedo")))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, Some(&label("menuCut")))?,
                    &PredefinedMenuItem::copy(app, Some(&label("menuCopy")))?,
                    &PredefinedMenuItem::paste(app, Some(&label("menuPaste")))?,
                    &PredefinedMenuItem::select_all(app, Some(&label("menuSelectAll")))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                label("menuView"),
                true,
                &[
                    &command("search", "quickSearch", Some("CmdOrCtrl+K"))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::fullscreen(app, Some(&label("menuFullScreen")))?,
                ],
            )?,
            &Submenu::with_id_and_items(
                app,
                WINDOW_SUBMENU_ID,
                label("menuWindow"),
                true,
                &[
                    &PredefinedMenuItem::minimize(app, Some(&label("menuMinimize")))?,
                    &PredefinedMenuItem::maximize(app, Some(&label("menuZoom")))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::close_window(app, Some(&label("menuCloseWindow")))?,
                ],
            )?,
            &Submenu::with_id_and_items(app, HELP_SUBMENU_ID, label("menuHelp"), true, &[])?,
        ],
    )
}

/// Shows the tray and the menu bar in the language of a new preference, or again of the known one if there is none.
pub(crate) fn update_tray_language(app: &tauri::AppHandle, preference: Option<&str>) {
    let core = app.state::<Arc<AppCore>>();
    let Ok(mut state) = core.menu_language.lock() else {
        return;
    };
    if let Some(preference) = preference {
        state.0 = preference.into();
    }
    let locale = native_locale::language(&state.0);
    if state.1 == locale {
        return;
    }
    state.1 = locale;
    // Menus are changed on the main thread, which must not have to wait for this lock.
    drop(state);
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("support"), tray_menu(app, locale)) {
        let _ = tray.set_menu(Some(menu));
    }
    #[cfg(target_os = "macos")]
    if let Ok(menu) = main_menu(app, locale) {
        let _ = app.set_menu(menu);
    }
}

pub(crate) fn publish_system_language(app: &tauri::AppHandle) {
    let _ = app.emit_to(
        "main",
        "support:system-language",
        native_locale::language(domain::AUTOMATIC_LOCALE),
    );
}

pub fn run() {
    // rsipstack diagnostics can include complete SIP headers. Never install an
    // environment-configured subscriber or expose dependency events.
    let _ = tracing::subscriber::set_global_default(tracing::subscriber::NoSubscriber::default());
    // rustls has no implicit default when more than one provider is linked. rsipstack
    // builds its own client configuration when it redials a closed TLS connection.
    // aws-lc-rs offers hybrid post-quantum key exchange (X25519MLKEM768) first.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    // GTK names every window after the program. The desktop finds the menu entry of a window by this name, so it has to
    // be the identifier. enableGTKAppId alone does not reach the window.
    #[cfg(target_os = "linux")]
    glib::set_prgname(Some("com.support.desktop"));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main(app)
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        recording::toggle_from_desktop(app);
                    }
                })
                .build(),
        )
        .setup(|app| {
            #[cfg(not(all(debug_assertions, feature = "isolated-workspace")))]
            let root = app.path().app_data_dir()?;
            #[cfg(all(debug_assertions, feature = "isolated-workspace"))]
            let root = {
                let path = std::env::temp_dir().join("support-isolated-workspace");
                secrets::isolate_debug_vault(&path);
                path
            };
            let core = AppCore::new(root);
            app.manage(core.clone());
            // The saved preference is encrypted, so the system language applies until the workspace opens.
            let locale = native_locale::language(domain::AUTOMATIC_LOCALE);
            if let Ok(mut state) = core.menu_language.lock() {
                state.1 = locale;
            }
            #[cfg(target_os = "macos")]
            app.set_menu(main_menu(app.handle(), locale)?)?;
            telephony::start_worker(core.clone());
            handoff::start_worker(core.clone(), app.handle().clone())?;
            core.shortcut_available.store(
                app.global_shortcut()
                    .register(domain::RECORDING_SHORTCUT)
                    .is_ok(),
                Ordering::Relaxed,
            );
            let mut tray = TrayIconBuilder::with_id("support")
                .tooltip("Support")
                .menu(&tray_menu(app.handle(), locale)?)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main(app),
                    "record" => recording::toggle_from_desktop(app),
                    "quit" => {
                        show_main(app);
                        let _ = app.emit_to("main", "support:close-requested", true);
                    }
                    _ => (),
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main(tray.app_handle());
                    }
                });
            // A menu bar extra is a template image, so macOS can tint it for the bar.
            #[cfg(target_os = "macos")]
            {
                tray = tray.icon_templated(tauri::include_image!("icons/tray-template.png"));
            }
            #[cfg(not(target_os = "macos"))]
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id.as_ref() == "app-quit" {
                show_main(app);
                let _ = app.emit_to("main", "support:close-requested", true);
            } else if let Some(command) = event.id.as_ref().strip_prefix(MENU_COMMAND) {
                show_main(app);
                let _ = app.emit_to("main", "support:menu", command);
            }
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.emit("support:close-requested", false);
            }
            // The system languages can only have changed while another program was in front.
            tauri::WindowEvent::Focused(true) => {
                let app = window.app_handle().clone();
                tauri::async_runtime::spawn_blocking(move || {
                    update_tray_language(&app, None);
                    publish_system_language(&app);
                });
            }
            _ => (),
        })
        .invoke_handler(tauri::generate_handler![
            telephony_commands::telephony_profiles,
            telephony_commands::telephony_snapshot,
            telephony_commands::telephony_check,
            telephony_commands::telephony_cancel,
            telephony_commands::telephony_commit,
            telephony_commands::telephony_disable,
            telephony_commands::phone_normalize,
            telephony_commands::phone_save,
            telephony_commands::phone_remove,
            telephony_commands::phone_import_preview,
            telephony_commands::phone_import_commit,
            about::about,
            commands::bootstrap,
            commands::system_language,
            commands::save_settings,
            commands::create_note,
            commands::save_note,
            commands::delete_note,
            commands::export_note,
            commands::audio_devices,
            commands::import_model,
            commands::delete_model,
            commands::save_provider_key,
            commands::remove_provider_key,
            commands::start_recording,
            commands::stop_recording,
            commands::process_note,
            commands::cancel_ai,
            commands::finish_close,
            workbench_commands::workbench_snapshot,
            workbench_commands::create_ticket,
            workbench_commands::review_ticket,
            workbench_commands::queue_ticket,
            workbench_commands::save_integrations,
            workbench_commands::save_smtp_secret,
            workbench_commands::test_smtp,
            workbench_commands::delivery_action,
            workbench_commands::import_text,
            workbench_commands::search_knowledge,
            workbench_commands::knowledge_action,
            workbench_commands::set_note_flags,
            workbench_commands::delete_ticket,
            backup::export_backup,
            backup::restore_backup,
        ])
        .build(tauri::generate_context!())
        .expect("Support could not initialize the desktop runtime");
    app.run(|app, event| match event {
        tauri::RunEvent::ExitRequested { api, .. } => {
            let core = app.state::<Arc<AppCore>>();
            if !core.quitting.load(Ordering::Acquire) {
                api.prevent_exit();
                show_main(app);
                let _ = app.emit_to("main", "support:close-requested", true);
            }
        }
        // Also reached without a request, when the system ends the app.
        tauri::RunEvent::Exit => {
            let core = app.state::<Arc<AppCore>>();
            core.quitting.store(true, Ordering::Release);
            telephony::finish(&core);
        }
        // A click in the Dock, or opening the app again, while the closed window keeps it running.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => show_main(app),
        _ => (),
    });
}
