//! WebView2 stores localStorage alongside the downloaded engine in Tauri's local data dir.
use std::{fs, io, path::Path};

#[cfg(windows)]
pub fn prepare(identifier: &str) -> io::Result<()> {
    let base = dirs::data_local_dir().ok_or_else(|| io::Error::other("LocalAppData unavailable"))?;
    let destination = base.join(identifier);
    // The old WebView2 process can hold locks briefly after the updater closes the app.
    for _ in 0..20 {
        match migrate(&destination) {
            Err(e) if matches!(e.raw_os_error(), Some(32 | 33)) => {
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            result => return result,
        }
    }
    migrate(&destination)
}

fn migrate(destination: &Path) -> io::Result<()> {
    let source = destination.with_file_name("com.quickcut.app");
    if destination.try_exists()? || !source.try_exists()? {
        return Ok(());
    }

    // Publish only a complete copy. On failure the next launch can try again, and
    // concurrent launches never overwrite a profile that has already been opened.
    let staging = tempfile::Builder::new()
        .prefix("clipster-profile-")
        .tempdir_in(destination.parent().unwrap())?;
    copy_tree(&source, staging.path())?;
    match fs::rename(staging.path(), destination) {
        Err(_) if destination.is_dir() => Ok(()),
        result => result,
    }
}

fn copy_tree(source: &Path, destination: &Path) -> io::Result<()> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = destination.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            fs::create_dir(&target)?;
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_profile_once_and_keeps_both_versions_independent() -> io::Result<()> {
        let base = tempfile::tempdir()?;
        let old = base.path().join("com.quickcut.app");
        let new = base.path().join("com.clipster.app");
        migrate(&new)?;
        assert!(!new.exists());
        let settings = "EBWebView/Default/Local Storage/leveldb/000003.log";
        fs::create_dir_all(old.join(settings).parent().unwrap())?;
        fs::write(old.join(settings), "original")?;
        migrate(&new)?;
        assert_eq!(fs::read_to_string(new.join(settings))?, "original");
        fs::write(new.join(settings), "edited")?;
        migrate(&new)?;
        assert_eq!(fs::read_to_string(old.join(settings))?, "original");
        assert_eq!(fs::read_to_string(new.join(settings))?, "edited");
        Ok(())
    }
}
