use crate::{dialogs, shared, windows::known_path};
use anyhow::{anyhow, bail, Context, Result};
use std::{
    env,
    ffi::{OsStr, OsString},
    fs::{self, File, Metadata, OpenOptions},
    os::windows::{ffi::{OsStrExt, OsStringExt}, fs::MetadataExt},
    path::{Component, Path, PathBuf, Prefix},
};
use velopack::{
    bundle::{read_manifest_from_string, BundleZip, Manifest},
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
    /// The registered folder the program leaves for root. Its shortcuts are this program's.
    pub old_root: Option<PathBuf>,
    _lock: File,
}

impl InstallOptions {
    /// Tells whether a shortcut's target is this program, in root or in the old root.
    pub fn shortcut_owner(&self, app: &Manifest) -> impl Fn(&Path) -> bool + Send + 'static {
        let targets: Vec<PathBuf> = [Some(&self.root), self.old_root.as_ref()].into_iter().flatten()
            .flat_map(|root| [root.join(format!("{}.exe", app.title)), root.join("current").join(&app.main_exe)]).collect();
        move |target| targets.iter().any(|own| same_path(own, target))
    }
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
    let existing = existing.context(words("The installation drive is unavailable.", "安装所在的磁盘不可用。"))?;
    let resolved = existing.canonicalize()?;
    let resolved = OsString::from_wide(&resolved.as_os_str().encode_wide().skip(4).collect::<Vec<_>>());
    if !same_path(&existing, Path::new(&resolved)) {
        bail!("{}", words("Choose the full folder name, without aliases.", "请选择完整的文件夹路径。"));
    }
    Ok(existing)
}

fn too_long(root: &Path, longest: usize) -> bool {
    root.as_os_str().encode_wide().count() + "\\current\\".len() + longest > MAX_INSTALLED_PATH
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
    let drive = root.ancestors().last().context(words("The installation drive is unavailable.", "安装所在的磁盘不可用。"))?;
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
    if too_long(root, longest) {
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
        "This folder already contains files. Choose an empty folder or move them elsewhere; remove an existing installation through Windows Settings first.",
        "此文件夹已有文件。请选择空文件夹，或把这些文件移走；如有旧安装，先在 Windows 设置里卸载。"), root.display()))
}

/// Whether an install leaves an entry of this name in its root as a folder, and as a file.
fn installed_names(name: &OsStr, app: &Manifest) -> (bool, bool) {
    let named = |names: &[&str]| names.iter().any(|ours| name.eq_ignore_ascii_case(ours));
    (named(&["current", "packages", "staging"]), named(&["Update.exe", ".portable", &app.main_exe]))
}

fn is_link(metadata: &Metadata) -> bool {
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
}

/// Deletes what an install leaves in the root and returns what of it is held: the running Update.exe. Anything else in the
/// root is the user's and stays.
pub fn remove_program(root: &Path, app: &Manifest) -> Result<Vec<PathBuf>> {
    let mut held = vec![];
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let (path, metadata, (folder, file)) = (entry.path(), entry.metadata()?, installed_names(&entry.file_name(), app));
        let removed = match (is_link(&metadata), metadata.is_dir()) {
            (false, true) if folder => remove_dir_all::remove_dir_all(&path),
            (false, false) if file => fs::remove_file(&path),
            _ => continue,
        };
        if let Err(error) = removed {
            warn!("Not removed yet: {:?}: {}", path, error);
            held.push(path);
        }
    }
    Ok(held)
}

/// The entries of the folder that an install does not leave in it: other names, and its names with another type or as links,
/// which are marked. Anything else there is the user's and stays.
fn foreign_entries(root: &Path, app: &Manifest) -> Result<Vec<String>> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.into()),
    };
    let mut foreign = vec![];
    for entry in entries {
        let entry = entry?;
        let (name, metadata) = (entry.file_name(), entry.metadata()?);
        let (folder, file) = installed_names(&name, app);
        let link = is_link(&metadata);
        if link || !(metadata.is_dir() && folder || metadata.is_file() && file) {
            let name = name.to_string_lossy();
            foreign.push(if link { format!("{name} ({})", words("link", "链接")) }
                else if metadata.is_dir() && file { format!("{name} ({})", words("folder, expected a file", "文件夹，应为文件")) }
                else if !metadata.is_dir() && folder { format!("{name} ({})", words("file, expected a folder", "文件，应为文件夹")) }
                else { name.into_owned() });
        }
    }
    Ok(foreign)
}

fn only_ours(root: &Path, app: &Manifest) -> Result<bool> {
    Ok(foreign_entries(root, app)?.is_empty())
}

/// Moving the folder aside and deleting it would take the user's files with it.
fn refuse_foreign(root: &Path, app: &Manifest) -> Result<()> {
    let foreign = foreign_entries(root, app)?;
    if !foreign.is_empty() {
        const SHOWN: usize = 10;
        let mut names = foreign[..foreign.len().min(SHOWN)].join("\n");
        if foreign.len() > SHOWN {
            names.push_str(&format!("\n{} {} {}", words("and", "以及另外"), foreign.len() - SHOWN, words("more", "项")));
        }
        bail!("{}\n{}\n{names}", words(
            "The program folder holds files or links that Setup did not put there. Move them out of it and retry.",
            "程序文件夹里有不是安装程序放入的文件或链接。请将它们移出后重试。"), root.display());
    }
    Ok(())
}

/// Whether the folder without a working program is what Velopack leaves of this one: nothing, its manifest, or its updater.
fn damaged_install(root: &Path, app: &Manifest) -> Result<bool> {
    let written = fs::read_to_string(root.join("current").join("sq.version")).ok()
        .and_then(|xml| read_manifest_from_string(&xml).ok());
    let velopack = match &written {
        Some(found) => found.id == app.id,
        None => !root.exists() || fs::symlink_metadata(root.join("Update.exe")).is_ok_and(|m| m.is_file()),
    };
    if velopack {
        if let Some(found) = written.filter(|found| found.version > app.version) {
            bail!("{}{}\n{}", words("A newer version is installed: ", "已安装更高版本："), found.version,
                  words("Run the Setup of that version or newer.", "请运行该版本或更高版本的安装程序。"));
        }
        refuse_foreign(root, app)?;
    }
    Ok(velopack)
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

fn drive_gone(path: &Path) -> bool {
    !path.ancestors().last().is_some_and(Path::exists)
}

/// What the dialogs and the log say of a registered folder on a drive that is gone.
fn left_behind(registered: Option<&PathBuf>) -> Option<String> {
    registered.filter(|path| drive_gone(path)).map(|path| format!("{}\n{}", words(
        "The earlier location is unavailable and was left as it is. Its shortcuts will open the new copy.",
        "原安装位置不可用，已保持原样。原有快捷方式将改为打开新安装。"), path.display()))
}

fn initial_root(app: &Manifest, default: &Path, registered: Option<PathBuf>, requested: Option<&PathBuf>, longest: usize)
    -> Result<(PathBuf, Option<VelopackLocator>, bool)>
{
    // A registration on a drive that is gone, or too long for this version without a working program there, is stale: the
    // install writes a new one.
    if registered.as_ref().is_some_and(|path| !drive_gone(path) && too_long(path, longest) && matching_install(path, &app.id).is_some()) {
        bail!("{}", words("This version needs a shorter location. Uninstall it in Windows Settings, then run Setup again.",
                          "此版本需要更短的安装位置。请在 Windows 设置中卸载后再运行安装程序。"));
    }
    let registered = registered.filter(|path| !drive_gone(path) && !too_long(path, longest));
    if let Some(registered) = registered {
        validate_root(&registered, default, &app.title, longest)?;
        // A registered folder without a working program is repaired: its own uninstaller fails too. One that Velopack did not
        // write is left alone, and the program goes to a new place.
        let previous = matching_install(&registered, &app.id);
        if previous.is_some() {
            refuse_foreign(&registered, app)?;
        }
        let damaged = previous.is_none() && damaged_install(&registered, app)?;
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
        refuse_foreign(default, app)?;
        if requested.is_some_and(|path| !same_path(path, default)) {
            bail!("{}", words("Uninstall the current copy before changing its location.", "更换位置前请先卸载当前安装。"));
        }
        return Ok((default.to_owned(), Some(previous), false));
    }
    let root = requested.map_or_else(|| default.to_owned(), Clone::clone);
    let previous = if requested.is_some() {
        validate_root(&root, default, &app.title, longest)?;
        let previous = owned_install(&root, &app.id)?;
        if previous.is_some() {
            refuse_foreign(&root, app)?;
        }
        previous
    } else { None };
    Ok((root, previous, false))
}

/// Whether the root still holds what the plan found there before the prompts.
fn unchanged(root: &Path, app: &Manifest, previous: Option<&VelopackLocator>, damaged: bool) -> Result<bool> {
    Ok(if damaged { matching_install(root, &app.id).is_none() && damaged_install(root, app)? } else {
        owned_install(root, &app.id)?.as_ref().map(VelopackLocator::get_manifest_version)
            == previous.map(VelopackLocator::get_manifest_version)
    })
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
    let registered = read_registration(&app.id)?;
    let (mut root, previous, damaged) = initial_root(app, &default, registered.clone(), requested, longest)?;
    let left = left_behind(registered.as_ref()).map(|note| format!("\n\n{note}")).unwrap_or_default();
    if !left.is_empty() {
        warn!("{}", left.trim());
    }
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
            let body = format!("{}: {current}\n{}: {}\n{}: {}{left}",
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
            let mut body = format!("{}: {}\n{}: {}\n{}: {} MB{left}", words("Version", "版本"), app.version,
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
                    match check { Ok(()) => return Ok(Some(InstallOptions {
                                      old_root: registered.filter(|path| !same_path(path, &root)), root, desktop,
                                      replace: false, _lock: lock })),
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
    if !unchanged(&root, app, previous.as_ref(), damaged)? {
        bail!("{}", words("The installation changed. Close Setup and retry.", "安装状态已变化。请关闭安装程序后重试。"));
    }
    let replace = previous.is_some() || damaged && root.exists();
    if replace {
        refuse_foreign(&root, app)?;
    }
    Ok(Some(InstallOptions { old_root: registered.filter(|path| !same_path(path, &root)), root, desktop, replace, _lock: lock }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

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
        fs::write(root.join("Update.exe"), "").unwrap();
        let partial = damaged(Some(root.clone()));
        let unregistered = initial_root(&app, &root, None, Some(&root), 100);
        fs::write(root.join("notes.txt"), "mine").unwrap();
        let shared = initial_root(&app, &root, Some(root.clone()), None, 100);
        let refused = owned_install(&root, &app.id).err().map(|error| error.to_string());
        fs::remove_file(root.join("Update.exe")).unwrap();
        let elsewhere = initial_root(&app, &root, Some(root.clone()), Some(&root.with_extension("new")), 100);
        let kept = fs::read_to_string(root.join("notes.txt"));
        fs::remove_dir_all(&root).unwrap();
        assert!(missing.unwrap());
        assert!(partial.unwrap());
        assert!(unregistered.is_err());
        assert!(listed(&shared, "notes.txt"));
        assert!(refused.unwrap().contains(root.to_str().unwrap()));
        assert!(same_path(&elsewhere.unwrap().0, &root.with_extension("new")));
        assert_eq!(kept.unwrap(), "mine");
    }

    fn write_install(root: &Path, version: &str) {
        fs::create_dir_all(root.join("current")).unwrap();
        fs::write(root.join("current").join("sq.version"), format!("<package><metadata><id>AgenticComplex</id>\
            <version>{version}</version><mainExe>Agentic Complex.exe</mainExe></metadata></package>")).unwrap();
        fs::write(root.join("Update.exe"), "").unwrap();
    }

    fn listed(result: &Result<(PathBuf, Option<VelopackLocator>, bool)>, start: &str) -> bool {
        result.as_ref().err().is_some_and(|error| error.to_string().lines().any(|line| line.starts_with(start)))
    }

    #[test]
    fn a_folder_holding_anything_an_install_does_not_leave_is_not_replaced() {
        let parent = env::temp_dir().join(format!("setup-foreign-{}", shared::random_string(16)));
        let app = Manifest { id: "AgenticComplex".into(), title: "Agentic Complex".into(), main_exe: "Agentic Complex.exe".into(),
                             version: semver::Version::new(1, 0, 0), ..Default::default() };
        let (whole, file, linked, unproven, target) = (parent.join("whole"), parent.join("file"), parent.join("linked"),
                                                       parent.join("unproven"), parent.join("target"));
        let many = parent.join("many");
        write_install(&many, "1.0.0");
        for index in 0..12 {
            fs::write(many.join(format!("mine-{index}.txt")), "mine").unwrap();
        }
        write_install(&whole, "1.0.0");
        fs::write(whole.join("notes.txt"), "mine").unwrap();
        for dir in [&file, &linked, &unproven.join("packages"), &target] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(file.join("current"), "").unwrap();
        fs::write(file.join("Update.exe"), "").unwrap();
        fs::write(linked.join("Update.exe"), "").unwrap();
        fs::write(target.join("mine.txt"), "mine").unwrap();
        let junction = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(linked.join("packages")).arg(&target)
            .output().unwrap();
        fs::write(unproven.join("packages").join("mine.txt"), "mine").unwrap();
        let located = |root: &PathBuf| initial_root(&app, root, Some(root.clone()), None, 100);
        let (whole_result, file_result, linked_result) = (located(&whole), located(&file), located(&linked));
        let many_lines: Vec<String> = located(&many).err().map(|error| error.to_string().lines().map(str::to_owned).collect())
            .unwrap_or_default();
        let unproven_result = located(&unproven).map(|(path, previous, damaged)| same_path(&path, &unproven) && previous.is_none() && damaged);
        let unproven_refused = owned_install(&unproven, &app.id).is_err();
        let kept = [whole.join("notes.txt"), target.join("mine.txt"), unproven.join("packages").join("mine.txt")]
            .map(|path| fs::read_to_string(path).is_ok_and(|text| text == "mine"));
        let _ = fs::remove_dir(linked.join("packages"));
        fs::remove_dir_all(&parent).unwrap();
        assert!(junction.status.success());
        assert!(listed(&whole_result, "notes.txt"));
        assert!(listed(&file_result, "current ("));
        assert!(listed(&linked_result, "packages ("));
        assert_eq!(many_lines.len(), 2 + 10 + 1);
        assert!(many_lines[2..12].iter().all(|line| line.starts_with("mine-")) && many_lines[12].contains(" 2 "));
        assert!(!unproven_result.unwrap() && unproven_refused);
        assert_eq!(kept, [true; 3]);
    }

    #[test]
    fn an_uninstall_deletes_the_program_and_nothing_else_in_its_folder() {
        let parent = env::temp_dir().join(format!("setup-uninstall-{}", shared::random_string(16)));
        let app = Manifest { main_exe: "Agentic Complex.exe".into(), ..Default::default() };
        let (root, target) = (parent.join("AgenticComplex"), parent.join("target"));
        for dir in ["current", "packages", "my photos"].map(|name| root.join(name)).iter().chain([&target]) {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("a.txt"), "a").unwrap();
        }
        for name in ["Update.exe", "Agentic Complex.exe", "notes.txt"] {
            fs::write(root.join(name), "").unwrap();
        }
        let junction = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(root.join("staging")).arg(&target)
            .output().unwrap();
        let running = OpenOptions::new().read(true).share_mode(1).open(root.join("Update.exe")).unwrap();
        let held = remove_program(&root, &app);
        drop(running);
        let after = remove_program(&root, &app);
        let mut left: Vec<String> = fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        let kept = [root.join("my photos").join("a.txt"), target.join("a.txt")].map(|path| path.is_file());
        let _ = fs::remove_dir(root.join("staging"));
        fs::remove_dir_all(&parent).unwrap();
        assert!(junction.status.success());
        assert_eq!(held.unwrap(), [root.join("Update.exe")]);
        assert!(after.unwrap().is_empty());
        assert_eq!(left, ["my photos", "notes.txt", "staging"]);
        assert_eq!(kept, [true; 2]);
    }

    #[test]
    fn a_damaged_newer_version_is_not_replaced_by_an_older_one() {
        let root = env::temp_dir().join(format!("setup-newer-{}", shared::random_string(16)));
        let app = Manifest { id: "AgenticComplex".into(), title: "Agentic Complex".into(), main_exe: "Agentic Complex.exe".into(),
                             version: semver::Version::new(1, 0, 0), ..Default::default() };
        write_install(&root, "2.0.0");
        fs::remove_file(root.join("Update.exe")).unwrap();
        let newer = initial_root(&app, &root, Some(root.clone()), None, 100).map(|(_, _, damaged)| damaged);
        write_install(&root, "1.0.0");
        fs::remove_file(root.join("Update.exe")).unwrap();
        let same = initial_root(&app, &root, Some(root.clone()), None, 100).map(|(_, _, damaged)| damaged);
        let kept = root.join("current").join("sq.version").is_file();
        fs::remove_dir_all(&root).unwrap();
        assert!(newer.err().is_some_and(|error| error.to_string().contains("2.0.0")));
        assert!(same.unwrap());
        assert!(kept);
    }

    #[test]
    fn a_damaged_install_that_works_again_or_got_newer_is_not_repaired() {
        let root = env::temp_dir().join(format!("setup-recheck-{}", shared::random_string(16)));
        let app = Manifest { id: "AgenticComplex".into(), title: "Agentic Complex".into(), main_exe: "Agentic Complex.exe".into(),
                             version: semver::Version::new(1, 0, 0), ..Default::default() };
        fs::create_dir_all(root.join("current")).unwrap();
        fs::write(root.join("Update.exe"), "").unwrap();
        let damaged = initial_root(&app, &root, Some(root.clone()), None, 100).map(|(_, _, damaged)| damaged);
        let still = unchanged(&root, &app, None, true);
        write_install(&root, "1.0.0");
        let working = unchanged(&root, &app, None, true);
        write_install(&root, "2.0.0");
        fs::remove_file(root.join("Update.exe")).unwrap();
        let newer = unchanged(&root, &app, None, true);
        fs::remove_dir_all(&root).unwrap();
        assert!(damaged.unwrap() && still.unwrap());
        assert!(!working.unwrap());
        assert!(newer.is_err());
    }

    #[test]
    fn a_registration_on_a_missing_drive_or_under_too_long_a_path_is_stale() {
        let root = env::temp_dir().join(format!("setup-stale-{}", shared::random_string(16)));
        let app = Manifest { id: "AgenticComplex".into(), title: "Agentic Complex".into(), main_exe: "Agentic Complex.exe".into(),
                             ..Default::default() };
        let drive = (b'D'..=b'Z').rev().map(|letter| PathBuf::from(format!("{}:\\", letter as char))).find(|drive| !drive.exists());
        let gone = initial_root(&app, &root, Some(drive.clone().unwrap().join("AgenticComplex")), None, 30);
        let long = initial_root(&app, &root, Some(root.join("x".repeat(220))), None, 30);
        let working = root.with_extension("working");
        write_install(&working, "1.0.0");
        let working_long = initial_root(&app, &root, Some(working.clone()), None, 250);
        let note = left_behind(Some(&drive.unwrap().join("AgenticComplex")));
        let present = left_behind(Some(&working));
        fs::remove_dir_all(&working).unwrap();
        for result in [gone, long] {
            let (path, previous, damaged) = result.unwrap();
            assert!(same_path(&path, &root) && previous.is_none() && !damaged);
        }
        assert!(working_long.is_err());
        assert!(note.is_some_and(|note| note.ends_with("AgenticComplex")) && present.is_none());
    }

    #[test]
    fn shortcuts_to_the_program_here_or_in_the_folder_registered_before_are_its_own() {
        let lock = env::temp_dir().join(format!("setup-shortcuts-{}", shared::random_string(16)));
        let app = Manifest { title: "Agentic Complex".into(), main_exe: "Agentic Complex.exe".into(), ..Default::default() };
        let (root, old) = (PathBuf::from("D:\\Programs\\AgenticComplex"), PathBuf::from("E:\\Old\\AgenticComplex"));
        let options = InstallOptions { root: root.clone(), desktop: false, replace: false, old_root: Some(old.clone()),
                                       _lock: File::create(&lock).unwrap() };
        let owns = options.shortcut_owner(&app);
        let owned = [root.join("Agentic Complex.exe"), PathBuf::from("d:\\programs\\agenticcomplex\\CURRENT\\agentic complex.exe"),
                     old.join("Agentic Complex.exe"), old.join("current").join("Agentic Complex.exe")].map(|target| owns(&target));
        let others = [root.join("current").join("other.exe"), root.join("Update.exe"),
                      root.with_extension("new").join("Agentic Complex.exe")].map(|target| owns(&target));
        drop(options);
        fs::remove_file(&lock).unwrap();
        assert_eq!(owned, [true; 4]);
        assert_eq!(others, [false; 3]);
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
