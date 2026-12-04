// Hide the console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod access;
mod files;
#[cfg(target_os = "macos")]
mod mac;

use access::{normalize, Access};
use files::{file_args, percent_decode};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_window_state::StateFlags;

/// Error text the UI recognises: the path wasn't chosen by the user.
const NOT_ALLOWED: &str = "Bento isn't allowed to use that file — open or save it with the dialog";

type AccessState = Mutex<Access>;

/// The path to use for a file the page asked for, or an error if it may not.
/// Always use the returned path: it's the one that was checked.
fn check(state: &AccessState, path: &Path) -> Result<PathBuf, String> {
    state.lock().unwrap().resolve(path).ok_or_else(|| NOT_ALLOWED.into())
}

/// Read a file and hand the raw bytes to the UI (decoding happens there).
#[tauri::command]
fn read_file(state: tauri::State<'_, AccessState>, path: String) -> Result<Response, String> {
    let real = check(&state, Path::new(&path))?;
    std::fs::read(&real)
        .map(Response::new)
        .map_err(|e| format!("Couldn't open {}: {}", path, e))
}

/// Write raw bytes sent from the UI. The target path travels in the
/// `x-path` header (percent-encoded). Writes to a temp file first, flushes
/// it to disk, then swaps it in — so neither a failed save nor a power cut
/// leaves a half-written file behind.
#[tauri::command]
fn write_file(state: tauri::State<'_, AccessState>, request: Request<'_>) -> Result<(), String> {
    let raw = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .ok_or("Missing file path")?;
    let path = percent_decode(raw)?;
    let real = check(&state, Path::new(&path))?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected file contents".into());
    };
    files::atomic_write(&real, bytes).map_err(|e| format!("Couldn't save {}: {}", path, e))
}

/// Only .bento files get Finder treatment (preview icon, hidden extension).
fn bento_only(path: &Path) -> Result<(), String> {
    let ok = path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("bento"));
    if ok { Ok(()) } else { Err("Only .bento files get a preview".into()) }
}

/// Give a saved .bento a picture of its sheet as its Finder icon, as a Numbers
/// file has (PNG bytes as the body, the path in `x-path`). Nothing elsewhere.
#[tauri::command]
fn set_file_preview(state: tauri::State<'_, AccessState>, request: Request<'_>) -> Result<(), String> {
    let raw = request.headers().get("x-path").and_then(|v| v.to_str().ok()).ok_or("Missing file path")?;
    let real = check(&state, Path::new(&percent_decode(raw)?))?;
    bento_only(&real)?;
    let InvokeBody::Raw(png) = request.body() else {
        return Err("Expected a picture".into());
    };
    #[cfg(target_os = "macos")]
    mac::set_file_icon(&real, png);
    #[cfg(not(target_os = "macos"))]
    let _ = png;
    Ok(())
}

/// Hide a newly saved .bento's extension in Finder, as Numbers does.
#[tauri::command]
fn hide_file_extension(state: tauri::State<'_, AccessState>, path: String) -> Result<(), String> {
    let real = check(&state, Path::new(&path))?;
    bento_only(&real)?;
    #[cfg(target_os = "macos")]
    mac::hide_extension(&real);
    Ok(())
}

/// Bento's private folder for crash-recovery copies (created if missing).
fn make_recovery_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?.join("recovery");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

#[tauri::command]
fn recovery_dir(app: tauri::AppHandle) -> Result<String, String> {
    make_recovery_dir(&app)
        .map(|d| d.to_string_lossy().into_owned())
        .ok_or_else(|| "No recovery folder".into())
}

/// Names of the files in the recovery folder.
#[tauri::command]
fn list_recovery(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = make_recovery_dir(&app).ok_or("No recovery folder")?;
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            out.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    Ok(out)
}

/// Delete a recovery copy. Missing files are fine. Nothing outside the
/// recovery folder can be deleted.
#[tauri::command]
fn remove_file(state: tauri::State<'_, AccessState>, path: String) -> Result<(), String> {
    let real = {
        let a = state.lock().unwrap();
        match normalize(Path::new(&path)) {
            Some(n) if a.in_recovery(&n) => n,
            _ => return Err(NOT_ALLOWED.into()),
        }
    };
    match std::fs::remove_file(&real) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/* ------------------------------ dialogs ------------------------------ */

/// The Open dialog. Whatever the user picks becomes readable (and writable).
#[tauri::command]
async fn pick_open(app: tauri::AppHandle, state: tauri::State<'_, AccessState>) -> Result<Vec<String>, String> {
    let mut d = app
        .dialog()
        .file()
        .add_filter("Sheets", &["bento", "csv", "tsv", "txt", "tab"])
        .add_filter("All files", &["*"]);
    if let Some(w) = app.get_webview_window("main") {
        d = d.set_parent(&w);
    }
    let picked = d.blocking_pick_files().unwrap_or_default();
    let mut access = state.lock().unwrap();
    Ok(picked
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .filter_map(|p| access.grant(&p))
        .collect())
}

/// The Save dialog. `kind` is "bento" or "csv"; the right extension is added
/// if the user leaves it off. The chosen path becomes writable.
#[tauri::command]
async fn pick_save(
    app: tauri::AppHandle,
    state: tauri::State<'_, AccessState>,
    suggested: String,
    kind: String,
) -> Result<Option<String>, String> {
    let mut d = app.dialog().file();
    d = if kind == "bento" {
        d.add_filter("Bento sheet", &["bento"])
    } else {
        d.add_filter("CSV", &["csv"]).add_filter("TSV", &["tsv"])
    };
    let s = Path::new(&suggested);
    if let Some(name) = s.file_name() {
        d = d.set_file_name(name.to_string_lossy());
    }
    if let Some(dir) = s.parent().filter(|p| p.is_dir()) {
        d = d.set_directory(dir);
    }
    if let Some(w) = app.get_webview_window("main") {
        d = d.set_parent(&w);
    }
    let Some(picked) = d.blocking_save_file() else { return Ok(None) };
    let mut path = picked.into_path().map_err(|e| e.to_string())?;
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let ok = if kind == "bento" { ext == "bento" } else { matches!(ext.as_str(), "csv" | "tsv" | "txt") };
    if !ok {
        let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
        name.push(if kind == "bento" { ".bento" } else { ".csv" });
        path.set_file_name(name);
    }
    Ok(state.lock().unwrap().grant(&path))
}

/* ---------------------------- recent files ---------------------------- */

fn recent_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    Some(app.path().app_local_data_dir().ok()?.join("recent.json"))
}

fn save_recent(app: &tauri::AppHandle, access: &Access) {
    if let Some(f) = recent_file(app) {
        if let Ok(json) = serde_json::to_string(&access.recent()) {
            let _ = std::fs::create_dir_all(f.parent().unwrap());
            let _ = std::fs::write(f, json);
        }
    }
}

#[tauri::command]
fn recent_files(state: tauri::State<'_, AccessState>) -> Vec<String> {
    state.lock().unwrap().recent()
}

#[tauri::command]
fn note_recent(app: tauri::AppHandle, state: tauri::State<'_, AccessState>, path: String) -> bool {
    let mut a = state.lock().unwrap();
    let ok = a.note_recent(Path::new(&path));
    if ok {
        save_recent(&app, &a);
    }
    ok
}

#[tauri::command]
fn forget_recent(app: tauri::AppHandle, state: tauri::State<'_, AccessState>, path: String) {
    let mut a = state.lock().unwrap();
    a.forget_recent(Path::new(&path));
    save_recent(&app, &a);
}

/// Print the window (a Words document's print stylesheet leaves only the
/// page). The system print dialog also saves as PDF.
#[tauri::command]
fn print_page(window: tauri::WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    // The document's paper, in CSS pixels (96 to the inch).
    if !(width.is_finite() && height.is_finite() && (100.0..=10_000.0).contains(&width) && (100.0..=10_000.0).contains(&height)) {
        return Err("bad paper size".into());
    }
    #[cfg(target_os = "macos")]
    {
        mac_print(&window, width, height)
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.print().map_err(|e| e.to_string())
    }
}

/// Print on a Mac with the print dialog set up for the document's own paper
/// (in points, with no margins: the page draws its own), so the pages come
/// out as they're laid out on screen. As wry's print, otherwise.
#[cfg(target_os = "macos")]
fn mac_print(window: &tauri::WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    window
        .with_webview(move |wv| {
            use objc2::rc::Retained;
            use objc2::runtime::AnyObject;
            use objc2::{msg_send, sel};
            use objc2_app_kit::{NSPaperOrientation, NSPrintInfo, NSPrintOperation, NSPrintingPaginationMode, NSWindow};
            use objc2_foundation::NSSize;
            // SAFETY: Tauri runs this on the main thread with the live WKWebView
            // and its window; printOperationWithPrintInfo: is WKWebView's own
            // (macOS 11+, checked below) and returns a new print operation.
            unsafe {
                let webview = wv.inner() as *mut AnyObject;
                let ns_window = wv.ns_window() as *const NSWindow;
                if webview.is_null() || ns_window.is_null() {
                    return;
                }
                let webview = &*webview;
                let can: bool = msg_send![webview, respondsToSelector: sel!(printOperationWithPrintInfo:)];
                if !can {
                    return;
                }
                let info = NSPrintInfo::sharedPrintInfo();
                info.setOrientation(if width > height { NSPaperOrientation::Landscape } else { NSPaperOrientation::Portrait });
                info.setPaperSize(NSSize::new(width * 0.75, height * 0.75));
                info.setTopMargin(0.0);
                info.setBottomMargin(0.0);
                info.setLeftMargin(0.0);
                info.setRightMargin(0.0);
                info.setHorizontallyCentered(false);
                info.setVerticallyCentered(false);
                info.setHorizontalPagination(NSPrintingPaginationMode::Clip);
                info.setVerticalPagination(NSPrintingPaginationMode::Automatic);
                let op: Retained<NSPrintOperation> = msg_send![webview, printOperationWithPrintInfo: &*info];
                op.setCanSpawnSeparateThread(true);
                op.runOperationModalForWindow_delegate_didRunSelector_contextInfo(&*ns_window, None, None, std::ptr::null_mut());
            }
        })
        .map_err(|e| e.to_string())
}

/// Open a link from a Words document in the default browser or mail app.
/// Only web and mail links: never a file, an app's own scheme, or anything
/// that could start with a dash and be read as an option.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let ok_scheme = ["http://", "https://", "mailto:"].iter().any(|p| url.len() > p.len() && url[..p.len()].eq_ignore_ascii_case(p));
    if !ok_scheme || url.len() > 2048 || url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"') {
        return Err("That link can't be opened.".into());
    }
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("/usr/bin/open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut cmd = std::process::Command::new("xdg-open");
    let mut child = cmd.arg(&url).spawn().map_err(|e| e.to_string())?;
    // Reap it once it's handed the link over (it exits right away).
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Restart after an update has been installed (on Windows the installer
/// restarts Bento itself; elsewhere it's up to us).
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    // On a Mac, `restart()` starts the new binary directly while this copy is
    // still running: single-instance hands it off to us and it never shows a
    // window, and a process started that way isn't brought to the front. So
    // wait for this copy to exit, then reopen the app bundle through
    // LaunchServices (`open`), exactly as if it had been clicked in the Dock.
    #[cfg(target_os = "macos")]
    {
        let bundle = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.ancestors().nth(3).map(|p| p.to_path_buf()))
            .filter(|p| p.extension().is_some_and(|e| e == "app"));
        if let Some(bundle) = bundle {
            let pid = std::process::id().to_string();
            let spawned = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(r#"while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open "$2""#)
                .arg("sh")
                .arg(pid)
                .arg(bundle)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
            if spawned.is_ok() {
                app.exit(0);
                return;
            }
        }
    }
    app.restart();
}

/// Why the window is "shown but see-through" at launch on a Mac:
///
/// macOS brings an app to the front once, when it finishes launching, and
/// tao (Tauri's windowing layer) uses that moment to order the app's
/// *visible* windows in front (`window_activation_hack` in tao's app_state).
/// Bento used to create its window hidden and show it later, once the page
/// had painted, so at that moment there was nothing to bring forward. By the
/// time the window appeared, the launch activation had been spent, and since
/// macOS 14 an app can't pull itself in front of the one you're using
/// (activation is cooperative), so it opened behind.
///
/// So on a Mac the window is shown during setup, before launch finishes,
/// with its alpha at 0: it's a real, ordered-front, key window when macOS
/// activates Bento, but you can't see it half-drawn. The page then calls
/// `reveal_window`, which just makes it opaque. Elsewhere the window is
/// simply shown then.
/// A Mac window's buttons, laid out by macOS itself: an empty toolbar in the
/// compact unified style gives the title bar the height of Bento's tab bar,
/// and AppKit centres the buttons in it at their true size. (Moving them with
/// Tauri's `trafficLightPosition` stretches the system's title bar view to a
/// height it isn't drawn for, which squashes the buttons on recent macOS.)
#[cfg(target_os = "macos")]
fn fit_window_buttons(w: &tauri::WebviewWindow) {
    use objc2::MainThreadOnly;
    use objc2_app_kit::{NSToolbar, NSWindowToolbarStyle};
    use objc2_foundation::NSString;
    let Some(mtm) = objc2::MainThreadMarker::new() else { return };
    let Ok(ptr) = w.ns_window() else { return };
    // SAFETY: as in set_window_alpha; setup runs on the main thread.
    let ns: &objc2_app_kit::NSWindow = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
    let toolbar = NSToolbar::initWithIdentifier(NSToolbar::alloc(mtm), &NSString::from_str("bento.titlebar"));
    #[allow(deprecated)]
    toolbar.setShowsBaselineSeparator(false);
    ns.setToolbar(Some(&toolbar));
    ns.setToolbarStyle(NSWindowToolbarStyle::UnifiedCompact);
}

#[cfg(target_os = "macos")]
fn set_window_alpha(w: &tauri::WebviewWindow, alpha: f64) {
    let apply = move |w: &tauri::WebviewWindow| {
        if let Ok(ptr) = w.ns_window() {
            // SAFETY: Tauri hands out the window's NSWindow pointer, valid while
            // the window lives; this only runs on the main thread, as AppKit requires.
            let ns: &objc2_app_kit::NSWindow = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
            ns.setAlphaValue(alpha);
        }
    };
    // During setup we're already on the main thread and must act right away
    // (before launch finishes); from a command, hop over to it.
    if objc2::MainThreadMarker::new().is_some() {
        apply(w);
    } else {
        let w2 = w.clone();
        let _ = w.run_on_main_thread(move || apply(&w2));
    }
}

/// Send AppKit's `paste:` action to whatever has focus (the web view), as
/// Edit ▸ Paste does. Menu events arrive on the main thread.
#[cfg(target_os = "macos")]
fn send_native_paste() {
    use objc2::runtime::AnyObject;
    use objc2::{msg_send, sel, MainThreadMarker};
    let Some(mtm) = MainThreadMarker::new() else { return };
    let ns_app = objc2_app_kit::NSApplication::sharedApplication(mtm);
    let nil: *const AnyObject = std::ptr::null();
    let _: bool = unsafe { msg_send![&*ns_app, sendAction: sel!(paste:), to: nil, from: nil] };
}

/// Set once the page has asked to be seen.
static REVEALED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The page is painted: let the window be seen (see `set_window_alpha`).
#[tauri::command]
fn reveal_window(app: tauri::AppHandle) {
    REVEALED.store(true, std::sync::atomic::Ordering::SeqCst);
    if let Some(w) = app.get_webview_window("main") {
        #[cfg(target_os = "macos")]
        set_window_alpha(&w, 1.0);
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/* ---------------------------- launching ---------------------------- */

/// Files the OS asked us to open before the UI was listening. On Windows
/// they come on the command line; on a Mac, Finder sends them as events.
#[derive(Default)]
struct Launch {
    ready: std::sync::atomic::AtomicBool,
    pending: Mutex<Vec<String>>,
}

/// Files passed on the command line (e.g. via "Open with" / double-click).
#[tauri::command]
fn launch_files(state: tauri::State<'_, Launch>, access: tauri::State<'_, AccessState>) -> Vec<String> {
    // Take the pending list and flip `ready` under the same lock, so a file
    // Finder sends in between can't fall through the gap. Files Finder sent
    // before the app was set up are granted here, now that access exists.
    let mut pending = state.pending.lock().unwrap();
    let mut paths = file_args(std::env::args().collect(), None);
    paths.append(&mut pending);
    let files = grant_all(&access, paths);
    state.ready.store(true, std::sync::atomic::Ordering::SeqCst);
    files
}

fn grant_all(access: &AccessState, paths: Vec<String>) -> Vec<String> {
    let mut a = access.lock().unwrap();
    paths.iter().filter_map(|p| a.grant(Path::new(p))).collect()
}

/// The Mac menu bar. Copy/paste live here so they work in text boxes
/// (and fire the page's copy/paste events on the grid); Quit goes through
/// the window's close so unsaved changes still get asked about.
#[cfg(target_os = "macos")]
fn mac_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
    let quit = MenuItem::with_id(app, "quit", "Quit Bento", true, Some("CmdOrCtrl+Q"))?;
    // Items the page carries out: their ids reach it as a "menu" event (see
    // the on_menu_event below), and it runs the same code as the shortcut.
    let cmd = |id: &str, label: &str, key: Option<&str>| MenuItem::with_id(app, id, label, true, key);
    let bento = Submenu::with_items(app, "Bento", true, &[
        &cmd("about", "About Bento", None)?,
        &PredefinedMenuItem::separator(app)?,
        &cmd("preferences", "Settings…", Some("CmdOrCtrl+,"))?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::hide(app, None)?,
        &PredefinedMenuItem::hide_others(app, None)?,
        &PredefinedMenuItem::show_all(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &quit,
    ])?;
    let file = Submenu::with_items(app, "File", true, &[
        &cmd("new-sheet", "New Numbers", Some("CmdOrCtrl+N"))?,
        &cmd("new-page", "New Words", Some("CmdOrCtrl+Shift+N"))?,
        &cmd("open", "Open…", Some("CmdOrCtrl+O"))?,
        &PredefinedMenuItem::separator(app)?,
        &cmd("save", "Save", Some("CmdOrCtrl+S"))?,
        &cmd("save-as", "Save As…", Some("CmdOrCtrl+Shift+S"))?,
        &cmd("export-csv", "Export as CSV…", Some("CmdOrCtrl+E"))?,
        &cmd("print", "Print or Save as PDF…", Some("CmdOrCtrl+P"))?,
        &cmd("reopen-csv", "Reopen CSV with Other Settings…", None)?,
        &PredefinedMenuItem::separator(app)?,
        &cmd("close-tab", "Close Tab", Some("CmdOrCtrl+W"))?,
    ])?;
    let edit = Submenu::with_items(app, "Edit", true, &[
        &PredefinedMenuItem::undo(app, None)?,
        &PredefinedMenuItem::redo(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::cut(app, None)?,
        &PredefinedMenuItem::copy(app, None)?,
        &PredefinedMenuItem::paste(app, None)?,
        &MenuItem::with_id(app, "paste-plain", "Paste without Formatting", true, Some("CmdOrCtrl+Shift+V"))?,
        // Without this, ⌘A does nothing in text boxes (the formula bar, Find…).
        &PredefinedMenuItem::select_all(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &cmd("find", "Find…", Some("CmdOrCtrl+F"))?,
        &cmd("find-replace", "Find and Replace…", Some("CmdOrCtrl+Shift+H"))?,
    ])?;
    let view = Submenu::with_items(app, "View", true, &[
        &cmd("toggle-toolbar", "Show or Hide Toolbar", Some("CmdOrCtrl+J"))?,
        &PredefinedMenuItem::separator(app)?,
        &cmd("unfreeze", "Unfreeze Rows and Columns", None)?,
        &cmd("clear-filters", "Clear All Filters", None)?,
        &cmd("unhide-columns", "Unhide All Columns", None)?,
    ])?;
    let help = Submenu::with_items(app, "Help", true, &[
        &cmd("shortcuts", "Keyboard Shortcuts", Some("F1"))?,
    ])?;
    let window = Submenu::with_items(app, "Window", true, &[
        &PredefinedMenuItem::minimize(app, None)?,
        &PredefinedMenuItem::maximize(app, None)?,
        &PredefinedMenuItem::fullscreen(app, None)?,
    ])?;
    Menu::with_items(app, &[&bento, &file, &edit, &view, &window, &help])
}

fn main() {
    let builder = tauri::Builder::default().manage(Launch::default());
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(mac_menu)
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "quit" {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.close();
                }
            } else if event.id().as_ref() == "paste-plain" {
                // A Mac only lets a page read the clipboard through a real
                // paste, so this sends the same `paste:` action Cmd+V does; the
                // page has already seen Cmd+Shift+V and drops the formatting.
                send_native_paste();
            } else {
                let _ = app.emit("menu", event.id().as_ref());
            }
        });
    builder
        // A second launch (double-clicking another CSV) opens it in the
        // existing window instead of starting a new copy of the app.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let files = grant_all(&app.state::<AccessState>(), file_args(argv, Some(&cwd)));
            let _ = app.emit("open-files", files);
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Reopen at the size/position (and maximised state) it was closed at.
        // Visibility isn't restored: the window starts hidden and the UI shows
        // it once it's in place and painted, so it never jumps or flashes.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
                .build(),
        )
        // Dropping files on the window counts as choosing them.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let state = window.state::<AccessState>();
                let mut a = state.lock().unwrap();
                for p in paths {
                    a.grant(p);
                }
            }
        })
        .setup(|app| {
            let handle = app.handle();
            let recent = recent_file(handle)
                .and_then(|f| std::fs::read_to_string(f).ok())
                .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok());
            app.manage::<AccessState>(Mutex::new(Access::new(make_recovery_dir(handle), recent)));
            if let Some(w) = app.get_webview_window("main") {
                // On a Mac, put the window on screen now, invisible, so it's
                // there when macOS brings Bento to the front (see set_window_alpha).
                #[cfg(target_os = "macos")]
                {
                    fit_window_buttons(&w);
                    set_window_alpha(&w, 0.0);
                    let _ = w.show();
                }
                // Safety net: if the UI somehow never loads, show the window anyway.
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(4));
                    if !REVEALED.load(std::sync::atomic::Ordering::SeqCst) {
                        reveal_window(w.app_handle().clone());
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_url,
            read_file,
            set_file_preview,
            hide_file_extension,
            write_file,
            launch_files,
            reveal_window,
            recovery_dir,
            list_recovery,
            remove_file,
            pick_open,
            pick_save,
            recent_files,
            note_recent,
            forget_recent,
            restart_app,
            print_page
        ])
        .build(tauri::generate_context!())
        .expect("error while running Bento")
        .run(|_app, _event| {
            match _event {
                // Finder double-click / "Open With" on a Mac.
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Opened { urls } => {
                    let paths: Vec<String> = urls
                        .iter()
                        .filter_map(|u| u.to_file_path().ok())
                        .map(|p| p.to_string_lossy().into_owned())
                        .collect();
                    let state = _app.state::<Launch>();
                    let mut pending = state.pending.lock().unwrap();
                    // Launching Bento by opening a file, macOS can send this before
                    // `setup` has made the access state: asking for it then would
                    // crash. Until the page is ready, the paths just wait (and are
                    // granted in `launch_files`).
                    if state.ready.load(std::sync::atomic::Ordering::SeqCst) {
                        drop(pending);
                        let Some(access) = _app.try_state::<AccessState>() else { return };
                        let files = grant_all(&access, paths);
                        let _ = _app.emit("open-files", files);
                        if let Some(w) = _app.get_webview_window("main") {
                            let _ = w.set_focus();
                        }
                    } else {
                        pending.extend(paths);
                    }
                }
                // Quitting from the Dock, or logging out, on a Mac: go through
                // the window's close so unsaved changes are asked about.
                #[cfg(target_os = "macos")]
                tauri::RunEvent::ExitRequested { api, code: None, .. } => {
                    if let Some(w) = _app.get_webview_window("main") {
                        api.prevent_exit();
                        let _ = w.close();
                    }
                }
                // Clicking the Dock icon with no window showing brings it back.
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { has_visible_windows: false, .. } => {
                    if let Some(w) = _app.get_webview_window("main") {
                        let _ = w.unminimize();
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
                _ => {}
            }
        });
}
