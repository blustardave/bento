//! Finder niceties for .bento files on a Mac, as Numbers does for its own:
//! a picture of the sheet as the file's icon, and the extension hidden.

use std::path::Path;

/// Set a file's Finder icon from PNG bytes (a picture of the sheet). Returns
/// false if macOS wouldn't take it. Finder shows it in place of the generic
/// document icon, like a Numbers file's preview.
pub fn set_file_icon(path: &Path, png: &[u8]) -> bool {
    use objc2::AllocAnyThread;
    use objc2_app_kit::{NSImage, NSWorkspace, NSWorkspaceIconCreationOptions};
    use objc2_foundation::{NSData, NSString};
    let data = NSData::with_bytes(png);
    let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else { return false };
    let file = NSString::from_str(&path.to_string_lossy());
    NSWorkspace::sharedWorkspace().setIcon_forFile_options(Some(&image), &file, NSWorkspaceIconCreationOptions::empty())
}

/// Hide the file's extension in Finder ("server" rather than "server.bento"),
/// as Numbers does when saving. Finder's "Show all filename extensions"
/// setting still wins.
pub fn hide_extension(path: &Path) -> bool {
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSDictionary, NSFileExtensionHidden, NSFileManager, NSNumber, NSString};
    let yes = NSNumber::new_bool(true);
    let value: &AnyObject = &yes;
    // SAFETY: NSFileExtensionHidden is a constant NSString exported by Foundation.
    let key = unsafe { NSFileExtensionHidden };
    let attrs = NSDictionary::<NSString, AnyObject>::from_slices(&[key], &[value]);
    let file = NSString::from_str(&path.to_string_lossy());
    // SAFETY: the dictionary holds a file attribute key and an NSNumber, as the API expects.
    unsafe { NSFileManager::defaultManager().setAttributes_ofItemAtPath_error(&attrs, &file) }.is_ok()
}

/// The frosted title bar (Preferences ▸ Appearance): the desktop shows through
/// the bar, heavily blurred, as in a Finder sidebar. A blur view goes behind
/// the web view, and the web view stops painting its own background so the
/// page's see-through bar lets it show. Off puts both back, so the window is
/// exactly as before (nothing see-through costs anything while scrolling).
pub fn set_glass(w: &tauri::WebviewWindow, on: bool) -> bool {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSNumber, NSString};
    use window_vibrancy::{apply_vibrancy, clear_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};
    let _ = clear_vibrancy(w);
    let ok = on && apply_vibrancy(w, NSVisualEffectMaterial::Sidebar, Some(NSVisualEffectState::FollowsWindowActiveState), None).is_ok();
    let draws = !ok;
    let _ = w.with_webview(move |wv| {
        // SAFETY: inner() is the window's WKWebView, alive while the window is;
        // with_webview runs this on the main thread. "drawsBackground" is the
        // key WebKit reads for whether to paint a background behind the page.
        unsafe {
            let view: &AnyObject = &*(wv.inner() as *const AnyObject);
            let value = NSNumber::new_bool(draws);
            let key = NSString::from_str("drawsBackground");
            let _: () = msg_send![view, setValue: &*value, forKey: &*key];
        }
    });
    ok
}
