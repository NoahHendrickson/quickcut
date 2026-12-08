//! `quickcut.exe --refresh-icons`, which the installer runs after every install and update.
//!
//! Windows remembers the icon of an exe by its path, so after an update a taskbar pin kept
//! showing the old icon. The taskbar redraws a pin once it's told about the exe, the pin and
//! icons in general: any one of them alone did nothing, and neither did all three from the
//! 32-bit installer (tested on Windows Server 2025, which has Windows 11's taskbar).

use std::{env, ffi::c_void, fs, os::windows::ffi::OsStrExt, path::Path, ptr::null};

const SHCNE_UPDATEITEM: i32 = 0x2000;
const SHCNE_ASSOCCHANGED: i32 = 0x0800_0000;
const SHCNF_PATHW: u32 = 0x5;
const SHCNF_FLUSH: u32 = 0x1000;

#[link(name = "shell32")]
extern "system" {
    fn SHChangeNotify(event: i32, flags: u32, item1: *const c_void, item2: *const c_void);
}

fn updated(path: &Path) {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    unsafe { SHChangeNotify(SHCNE_UPDATEITEM, SHCNF_PATHW | SHCNF_FLUSH, wide.as_ptr().cast(), null()) }
}

pub fn refresh() {
    if let Ok(exe) = env::current_exe() {
        updated(&exe);
    }
    // Every pin, because a pin keeps the name it was made with (QuickCut or Clipster).
    if let Some(appdata) = env::var_os("APPDATA") {
        let pins = Path::new(&appdata).join(r"Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar");
        for pin in fs::read_dir(pins).into_iter().flatten().flatten() {
            updated(&pin.path());
        }
    }
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_FLUSH, null(), null()) }
}
