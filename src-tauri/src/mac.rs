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
