use crate::{dialogs, shared, windows::known_path};
use anyhow::{anyhow, bail, Context, Result};
use std::{
    env,
    ffi::{OsStr, OsString},
    fs::{self, File, OpenOptions},
    os::windows::{ffi::{OsStrExt, OsStringExt}, fs::MetadataExt},
    path::{Component, Path, PathBuf, Prefix},
};
use velopack::{
    bundle::{BundleZip, Manifest},
    locator::{auto_locate_app_manifest, LocationContext, VelopackLocator},
    wide_strings::wide_to_os_string,
};
use windows::{
    core::{BOOL, HRESULT, PCWSTR},
    Win32::{
        Globalization::GetUserDefaultUILanguage,
        Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT},
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        },
        UI::{
            Controls::{
                TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOG_BUTTON, TDCBF_CANCEL_BUTTON,
                TDF_ALLOW_DIALOG_CANCELLATION, TDF_SIZE_TO_CONTENT, TDF_VERIFICATION_FLAG_CHECKED,
            },
            Shell::{FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, SIGDN_FILESYSPATH},
        },
    },
};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const MAX_INSTALLED_PATH: usize = 259;
const DRIVE_FIXED: u32 = 3;
const ACCEPT: i32 = 100;
const BROWSE: i32 = 101;
const OPEN: i32 = 102;

pub struct InstallOptions {
    pub root: PathBuf,
    pub desktop: bool,
    /// The root holds this program, whole or damaged: it moves aside before the new files go in.
    pub replace: bool,
    _lock: File,
}

fn words<'a>(english: &'a str, chinese: &'a str) -> &'a str {
    if unsafe { GetUserDefaultUILanguage() } & 0x3ff == 4 { chinese } else { english }
}

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(Some(0)).collect()
}

fn prompt(
    title: &str, heading: &str, body: &str, actions: &[(i32, &str)], checkbox: Option<(&str, bool)>,
) -> Result<(i32, bool)> {
    let title = wide(title);
    let heading = wide(heading);
    let body = wide(body);
    let labels: Vec<_> = actions.iter().map(|(_, label)| wide(label)).collect();
    let buttons: Vec<_> = actions.iter().zip(&labels).map(|((id, _), label)| TASKDIALOG_BUTTON {
        nButtonID: *id,
        pszButtonText: PCWSTR(label.as_ptr()),
    }).collect();
    let check_label = checkbox.map(|(label, _)| wide(label));
    let mut flags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_SIZE_TO_CONTENT;
    if checkbox.is_some_and(|(_, checked)| checked) {
        flags |= TDF_VERIFICATION_FLAG_CHECKED;
    }
    let config = TASKDIALOGCONFIG {
        cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
        dwFlags: flags,
        dwCommonButtons: TDCBF_CANCEL_BUTTON,
        pszWindowTitle: PCWSTR(title.as_ptr()),
        pszMainInstruction: PCWSTR(heading.as_ptr()),
        pszContent: PCWSTR(body.as_ptr()),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: actions[0].0,
        pszVerificationText: check_label.as_ref().map_or(PCWSTR::null(), |label| PCWSTR(label.as_ptr())),
        ..Default::default()
    };
    let mut button = 0;
    let mut checked = BOOL::default();
    unsafe { TaskDialogIndirect(&config, Some(&mut button), None, Some(&mut checked))? };
    Ok((button, checked.as_bool()))
}

fn browse() -> Result<Option<PathBuf>> {
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE).ok()?;
        let result = (|| {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            dialog.SetOptions(dialog.GetOptions()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM)?;
            match dialog.Show(None) {
                Ok(()) => (),
                Err(error) if error.code() == HRESULT(0x800704c7_u32 as i32) => return Ok(None),
                Err(error) => return Err(error.into()),
            }
            let raw = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = PathBuf::from(wide_to_os_string(raw));
            CoTaskMemFree(Some(raw.0.cast()));
            Ok(Some(path))
        })();
        CoUninitialize();
        result
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    a.as_os_str().to_string_lossy().to_lowercase() == b.as_os_str().to_string_lossy().to_lowercase()
}

fn within(path: &Path, parent: &Path) -> bool {
    path.ancestors().any(|candidate| same_path(candidate, parent))
}

fn existing_ancestor(root: &Path) -> Result<PathBuf> {
    let mut current = PathBuf::new();
    let mut existing = None;
    for component in root.components() {
        current.push(component);
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.is_dir() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0 => {
                existing = Some(current.clone());
            }
            Ok(_) => bail!("{}", words("Choose a regular folder. Redirected folders are unavailable.",
                                       "请选择普通文件夹。此处无法使用重定向文件夹。")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(e.into()),
        }
    }
    let existing = existing.context("The installation drive is unavailable.")?;
    let resolved = existing.canonicalize()?;
    let resolved = OsString::from_wide(&resolved.as_os_str().encode_wide().skip(4).collect::<Vec<_>>());
    if !same_path(&existing, Path::new(&resolved)) {
        bail!("{}", words("Choose the full folder name, without aliases.", "请选择完整的文件夹路径。"));
    }
    Ok(existing)
}

fn validate_root(root: &Path, default: &Path, title: &str, longest: usize) -> Result<PathBuf> {
    let mut parts = root.components();
    let disk = matches!(parts.next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)));
    if !disk || !matches!(parts.next(), Some(Component::RootDir)) || parts.clone().next().is_none()
        || !parts.all(|p| matches!(p, Component::Normal(name) if !name.to_string_lossy().ends_with([' ', '.'])
            && !name.to_string_lossy().contains(':')))
    {
        bail!("{}", words("Choose a folder on a local fixed drive.", "请选择本机固定磁盘上的文件夹。"));
    }
    let existing = existing_ancestor(root)?;
    let drive = root.ancestors().last().context("The installation drive is unavailable.")?;
    let drive = wide(drive);
    if unsafe { GetDriveTypeW(PCWSTR(drive.as_ptr())) } != DRIVE_FIXED {
        bail!("{}", words("Choose a folder on a local fixed drive.", "请选择本机固定磁盘上的文件夹。"));
    }
    let local = known_path::get_local_app_data()?;
    let roaming = known_path::get_roaming_app_data()?;
    let profile = known_path::get_user_profile()?;
    let protected: Vec<PathBuf> = ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
        "ProgramData", "OneDrive", "OneDriveCommercial", "OneDriveConsumer"]
        .into_iter().filter_map(env::var_os).map(PathBuf::from).collect();
    if (!same_path(root, default) && [local.as_path(), roaming.as_path()].iter()
         .any(|p| within(root, p) || within(p, root)))
        || [local.join(title), roaming.join(title)].iter().any(|p| within(root, p) || within(p, root))
        || within(&profile, root) || protected.iter().any(|p| within(root, p) || within(p, root))
    {
        bail!("{}", words("Choose a folder outside system, app data and sync folders.",
                          "请选择系统目录、应用数据目录及同步目录以外的文件夹。"));
    }
    if root.as_os_str().encode_wide().count() + "\\current\\".len() + longest > MAX_INSTALLED_PATH {
        bail!("{}", words("This location is too long. Choose a shorter path.", "此位置的路径太长。请选择更短的路径。"));
    }
    Ok(existing)
}

fn read_registration(id: &str) -> Result<Option<PathBuf>> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = format!("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{id}");
    let key = match hkcu.open_subkey(key) {
        Ok(key) => key,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let location: OsString = key.get_value("InstallLocation")
        .context(words("The existing installation has no location. Repair its Windows uninstall entry first.",
                       "已有安装缺少位置记录。请先修复 Windows 卸载记录。"))?;
    Ok(Some(location.into()))
}

fn matching_install(root: &Path, id: &str) -> Option<VelopackLocator> {
    auto_locate_app_manifest(LocationContext::FromSpecifiedRootDir(root.to_owned(), None))
        .ok().filter(|found| found.get_manifest_id() == id && !found.get_is_portable()
            && !found.get_is_msi_install() && found.get_update_path().is_file())
}

fn owned_install(root: &Path, id: &str) -> Result<Option<VelopackLocator>> {
    let mut entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if entries.next().transpose()?.is_none() {
        return Ok(None);
    }
    matching_install(root, id).map(Some).ok_or_else(|| anyhow!("{}\n{}", words(
        "This folder already contains files. Choose an empty folder, or remove the existing installation through Windows Settings.",
        "此文件夹已有文件。请选择空文件夹，或通过 Windows 设置卸载已有安装。"), root.display()))
}

/// Whether the folder is missing or holds only what an install leaves in it. Anything else there is the user's and stays.
fn only_ours(root: &Path, app: &Manifest) -> Result<bool> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(e) => return Err(e.into()),
    };
    for entry in entries {
        let name = entry?.file_name();
        if !["current", "packages", "staging", "Update.exe", &app.main_exe].iter().any(|ours| name.eq_ignore_ascii_case(ours)) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Removes the old program folders an earlier Setup moved aside beside root and could not delete then, because a file
/// in them was held: real folders named `<root's name>.<16 letters or digits>` that hold only what an install leaves.
pub fn remove_old_roots(root: &Path, app: &Manifest) {
    let (Some(parent), Some(base)) = (root.parent(), root.file_name().and_then(OsStr::to_str)) else { return };
    let Ok(entries) = fs::read_dir(parent) else { return };
    for path in entries.flatten().map(|entry| entry.path()) {
        let name = path.file_name().and_then(OsStr::to_str).unwrap_or_default();
        let old = name.len() == base.len() + 17 && name.is_char_boundary(base.len())
            && name[..base.len()].eq_ignore_ascii_case(base) && name.as_bytes()[base.len()] == b'.'
            && name.bytes().skip(base.len() + 1).all(|b| b.is_ascii_alphanumeric())
            && fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir() && m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0)
            && only_ours(&path, app).unwrap_or(false);
        if old {
            if let Err(error) = shared::retry_io(|| remove_dir_all::remove_dir_all(&path)) {
                warn!("Failed to remove old program directory {:?}: {}", path, error);
            }
        }
    }
}

fn initial_root(app: &Manifest, default: &Path, registered: Option<PathBuf>, requested: Option<&PathBuf>, longest: usize)
    -> Result<(PathBuf, Option<VelopackLocator>, bool)>
{
    if let Some(registered) = registered {
        validate_root(&registered, default, &app.title, longest)?;
        // A registered folder without a working program is repaired: its own uninstaller fails too. One that holds other files
        // is left alone, and the program goes to a new place.
        let previous = matching_install(&registered, &app.id);
        let damaged = previous.is_none() && only_ours(&registered, app)?;
        let ours = damaged || previous.is_some();
        if ours && !same_path(&registered, default) && matching_install(default, &app.id).is_some() {
            bail!("{}", words("Two installation folders were found. Resolve this in Windows Settings before continuing.",
                              "找到两个安装目录。请先在 Windows 设置中处理安装冲突。"));
        }
        if ours && requested.is_some_and(|path| !same_path(path, &registered)) {
            bail!("{}", words("Uninstall the current copy before changing its location.", "更换位置前请先卸载当前安装。"));
        }
        if ours {
            return Ok((registered, previous, damaged));
        }
    }
    if let Some(previous) = matching_install(default, &app.id) {
        validate_root(default, default, &app.title, longest)?;
        if requested.is_some_and(|path| !same_path(path, default)) {
            bail!("{}", words("Uninstall the current copy before changing its location.", "更换位置前请先卸载当前安装。"));
        }
        return Ok((default.to_owned(), Some(previous), false));
    }
    let root = requested.map_or_else(|| default.to_owned(), Clone::clone);
    let previous = if requested.is_some() {
        validate_root(&root, default, &app.title, longest)?;
        owned_install(&root, &app.id)?
    } else { None };
    Ok((root, previous, false))
}

fn check_space_and_access(root: &Path, existing: &Path, needed: u64) -> Result<()> {
    let path = wide(existing);
    let mut available = 0;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(path.as_ptr()), Some(&mut available), None, None)? };
    if available < needed {
        let deficit_mb = (needed - available).div_ceil(1_000_000);
        bail!("{}: {} MB ({})", words("Free additional disk space", "请额外腾出磁盘空间"), deficit_mb, root.display());
    }
    // Check access before asking Velopack to create the new root or rename the existing one.
    let probe = existing.join(format!(".setup-write-{}", shared::random_string(16)));
    let file = OpenOptions::new().write(true).create_new(true).open(&probe)
        .with_context(|| format!("{}: {}", words("Cannot write to this folder", "无法写入此文件夹"), existing.display()))?;
    drop(file);
    fs::remove_file(probe)?;
    Ok(())
}

pub fn plan(pkg: &BundleZip, app: &Manifest, requested: Option<&PathBuf>) -> Result<Option<InstallOptions>> {
    let local = known_path::get_local_app_data()?;
    let default = local.join(&app.id);
    let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(local.join(format!(".{}-setup.lock", app.id)))?;
    lock.try_lock().map_err(|error| anyhow!("{} ({error})", words(
        "This installer is already open. Return to its window.",
        "安装程序已打开。请返回原安装窗口。")))?;
    let longest = pkg.get_file_names()?.iter()
        .filter_map(|name| name.splitn(3, ['/', '\\']).nth(2))
        .map(|name| name.encode_utf16().count()).max().unwrap_or(0);
    let (mut root, previous, damaged) = initial_root(app, &default, read_registration(&app.id)?, requested, longest)?;
    let (compressed, extracted) = pkg.calculate_size();
    let needed = compressed + extracted + 50_000_000;
    let mut desktop = false;
    if let Some(installed) = &previous {
        let current = installed.get_manifest_version();
        if dialogs::get_silent() && current > app.version {
            bail!("{}", words("A newer version is installed.", "已安装更高版本。"));
        }
        if !dialogs::get_silent() {
            let (heading, action) = match current.cmp(&app.version) {
                std::cmp::Ordering::Less => (words("Update in place", "原位更新"), Some(words("Update", "更新"))),
                std::cmp::Ordering::Equal => (words("This version is already installed", "已安装此版本"), Some(words("Repair", "修复"))),
                std::cmp::Ordering::Greater => (words("A newer version is installed", "已安装更高版本"), None),
            };
            let body = format!("{}: {current}\n{}: {}\n{}: {}",
                words("Installed version", "已安装版本"), words("Setup version", "安装包版本"), app.version,
                words("Program location", "程序位置"), root.display());
            let open = (OPEN, words("Open Agentic Complex", "打开 Agentic Complex"));
            let actions = match action { Some(label) => vec![(ACCEPT, label), open], None => vec![open] };
            match prompt(&app.title, heading, &body, &actions, None)?.0 {
                ACCEPT => (),
                OPEN => { shared::start_package(installed, None, None)?; return Ok(None); }
                _ => return Ok(None),
            }
        }
    } else if damaged {
        if !dialogs::get_silent() {
            let body = format!("{}\n{}: {}\n{}: {}",
                words("Program files are missing or damaged. Repair replaces everything in the program folder. Your data is kept.",
                      "程序文件缺失或损坏。修复会替换程序文件夹里的全部内容，你的数据会保留。"),
                words("Setup version", "安装包版本"), app.version, words("Program location", "程序位置"), root.display());
            let heading = words("Repair the installation", "修复安装");
            if prompt(&app.title, heading, &body, &[(ACCEPT, words("Repair", "修复"))], None)?.0 != ACCEPT {
                return Ok(None);
            }
        }
    } else if !dialogs::get_silent() {
        let mut problem = owned_install(&root, &app.id).err().map(|error| error.to_string());
        loop {
            let heading = format!("{} {}", words("Install", "安装"), app.title);
            let mut body = format!("{}: {}\n{}: {}\n{}: {} MB", words("Version", "版本"), app.version,
                words("Program location", "程序位置"), root.display(),
                words("Required space", "所需空间"), needed.div_ceil(1_000_000));
            if let Some(message) = problem.take() { body.push_str(&format!("\n\n{message}")); }
            let actions = [(ACCEPT, words("Install", "安装")), (BROWSE, words("Choose location…", "选择位置…"))];
            let (action, checked) = prompt(&app.title, &heading, &body, &actions,
                Some((words("Create a desktop shortcut", "创建桌面快捷方式"), desktop)))?;
            desktop = checked;
            match action {
                ACCEPT => {
                    let check = validate_root(&root, &default, &app.title, longest).and_then(|existing| {
                        if owned_install(&root, &app.id)?.is_some() {
                            bail!("{}", words("An existing installation was found. Reopen Setup to repair it.",
                                              "发现已有安装。请重新打开安装程序进行修复。"));
                        }
                        check_space_and_access(&root, &existing, needed)
                    });
                    match check { Ok(()) => return Ok(Some(InstallOptions { root, desktop, replace: false, _lock: lock })),
                                  Err(error) => problem = Some(error.to_string()) }
                }
                BROWSE => match browse() {
                    Ok(Some(parent)) => {
                        let candidate = if parent.file_name().is_some_and(|name| name.eq_ignore_ascii_case(&app.id)) {
                            parent
                        } else { parent.join(&app.id) };
                        match validate_root(&candidate, &default, &app.title, longest)
                            .and_then(|_| owned_install(&candidate, &app.id))
                        {
                            Ok(None) => root = candidate,
                            Ok(Some(_)) => problem = Some(words("This location already has an installation.",
                                                                "该位置已有安装。").to_owned()),
                            Err(error) => problem = Some(error.to_string()),
                        }
                    }
                    Ok(None) => (),
                    Err(error) => problem = Some(error.to_string()),
                },
                _ => return Ok(None),
            }
        }
    }
    let existing = validate_root(&root, &default, &app.title, longest)?;
    check_space_and_access(&root, &existing, needed)?;
    let unchanged = if damaged { only_ours(&root, app)? } else {
        owned_install(&root, &app.id)?.as_ref().map(VelopackLocator::get_manifest_version)
            == previous.as_ref().map(VelopackLocator::get_manifest_version)
    };
    if !unchanged {
        bail!("{}", words("The installation changed. Close Setup and retry.", "安装状态已变化。请关闭安装程序后重试。"));
    }
    let replace = previous.is_some() || damaged && root.exists();
    Ok(Some(InstallOptions { root, desktop, replace, _lock: lock }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_registered_folder_of_the_program_alone_is_repaired() {
        let root = env::temp_dir().join(format!("setup-options-{}", shared::random_string(16)));
        let app = Manifest { id: "AgenticComplex".into(), title: "Agentic Complex".into(), main_exe: "Agentic Complex.exe".into(),
                             ..Default::default() };
        let damaged = |registered: Option<PathBuf>| initial_root(&app, &root, registered, None, 100).map(|(path, previous, damaged)| {
            assert!(same_path(&path, &root) && previous.is_none());
            damaged
        });
        let missing = damaged(Some(root.clone()));
        fs::create_dir_all(root.join("Current")).unwrap();
        fs::write(root.join("Agentic Complex.exe"), "").unwrap();
        let partial = damaged(Some(root.clone()));
        let unregistered = initial_root(&app, &root, None, Some(&root), 100);
        fs::write(root.join("notes.txt"), "mine").unwrap();
        let shared = damaged(Some(root.clone()));
        let refused = owned_install(&root, &app.id).err().map(|error| error.to_string());
        let elsewhere = initial_root(&app, &root, Some(root.clone()), Some(&root.with_extension("new")), 100);
        let kept = fs::read_to_string(root.join("notes.txt"));
        fs::remove_dir_all(&root).unwrap();
        assert!(missing.unwrap());
        assert!(partial.unwrap());
        assert!(unregistered.is_err());
        assert!(!shared.unwrap());
        assert!(refused.unwrap().contains(root.to_str().unwrap()));
        assert!(same_path(&elsewhere.unwrap().0, &root.with_extension("new")));
        assert_eq!(kept.unwrap(), "mine");
    }

    #[test]
    fn only_old_program_folders_beside_the_root_are_removed() {
        let parent = env::temp_dir().join(format!("setup-old-roots-{}", shared::random_string(16)));
        let app = Manifest { main_exe: "Agentic Complex.exe".into(), ..Default::default() };
        let old_name = |base: &str| parent.join(format!("{base}.{}", shared::random_string(16)));
        let root = parent.join("AgenticComplex");
        let (old, mine, linked, target) = (old_name("AgenticComplex"), old_name("AgenticComplex"),
                                           old_name("AgenticComplex"), parent.join("target"));
        let dotted = (parent.join("X.Y"), old_name("X"));
        let others = [root.clone(), root.with_extension("new"), old_name("Other"), dotted.0.clone(), dotted.1.clone()];
        for dir in others.iter().chain([&old, &mine, &target]) {
            fs::create_dir_all(dir.join("current")).unwrap();
        }
        fs::write(old.join("Update.exe"), "").unwrap();
        fs::write(mine.join("notes.txt"), "mine").unwrap();
        let junction = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&linked).arg(&target)
            .output().unwrap();
        remove_old_roots(&root, &app);
        remove_old_roots(&dotted.0, &app);
        let gone = !old.exists();
        let kept: Vec<bool> = others.iter().chain([&mine]).map(|dir| dir.join("current").is_dir()).collect();
        let notes = fs::read_to_string(mine.join("notes.txt"));
        let (link_kept, target_kept) = (fs::symlink_metadata(&linked).is_ok(), target.join("current").is_dir());
        let _ = fs::remove_dir(&linked);
        fs::remove_dir_all(&parent).unwrap();
        assert!(junction.status.success());
        assert!(gone);
        assert_eq!(kept, [true; 6]);
        assert_eq!(notes.unwrap(), "mine");
        assert!(link_kept && target_kept);
    }
}
