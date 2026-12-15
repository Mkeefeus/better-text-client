// The Rust side only hosts the webview, except for one job the webview cannot do: running
// Universal Tracker's logic through the user's Archipelago install (logic.rs).
mod logic;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(logic::Logic::default())
        .invoke_handler(tauri::generate_handler![
            logic::logic_find,
            logic::logic_check,
            logic::logic_start,
            logic::logic_send,
            logic::logic_stop
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<logic::Logic>().stop(); // the helper also ends on its own once its input closes
            }
        });
}
