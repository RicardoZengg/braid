//! File identity adapter (`dev:ino:birth:mtime:ctime:size`) required by `braid_core::retention::Engine`.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// Compute stable file identities for a batch of candidate artifact paths.
pub fn identities(files: &[PathBuf]) -> io::Result<Vec<String>> {
    files.iter().map(|path| identity(path)).collect()
}

#[cfg(unix)]
fn identity(path: &Path) -> io::Result<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() {
        return Err(io::Error::other("unsafe_path"));
    }
    let ns = |s: i64, n: i64| i128::from(s) * 1_000_000_000 + i128::from(n);
    let birth = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    Ok(format!(
        "{}:{}:{birth}:{}:{}:{}",
        meta.dev(),
        meta.ino(),
        ns(meta.mtime(), meta.mtime_nsec()),
        ns(meta.ctime(), meta.ctime_nsec()),
        meta.len()
    ))
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn identity(path: &Path) -> io::Result<String> {
    use std::os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, RawHandle},
    };

    #[repr(C)]
    #[derive(Default)]
    struct HandleInfo {
        attributes: u32,
        times: [u32; 6],
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct BasicInfo {
        creation: i64,
        access: i64,
        write: i64,
        change: i64,
        attributes: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(h: RawHandle, info: *mut HandleInfo) -> i32;
        fn GetFileInformationByHandleEx(
            h: RawHandle,
            class: u32,
            info: *mut BasicInfo,
            size: u32,
        ) -> i32;
    }

    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let handle = file.as_raw_handle();
    let mut info = HandleInfo::default();
    let mut basic = BasicInfo::default();
    // SAFETY: both output buffers are the documented C layouts, and the borrowed file
    // handle stays open for the whole query. Class 0 is FileBasicInfo (change time).
    unsafe {
        if GetFileInformationByHandle(handle, &mut info) == 0
            || GetFileInformationByHandleEx(handle, 0, &mut basic, size_of::<BasicInfo>() as u32)
                == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    if info.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || !file.metadata()?.is_file() {
        return Err(io::Error::other("unsafe_path"));
    }
    let ns = |t: i64| (i128::from(t) - 116_444_736_000_000_000) * 100;
    let join = |hi: u32, lo: u32| (u64::from(hi) << 32) | u64::from(lo);
    Ok(format!(
        "{}:{}:{}:{}:{}:{}",
        info.volume,
        join(info.index_high, info.index_low),
        ns(basic.creation),
        ns(basic.write),
        ns(basic.change),
        join(info.size_high, info.size_low)
    ))
}
