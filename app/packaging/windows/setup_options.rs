use crate::{dialogs, shared, windows::known_path};
use anyhow::{anyhow, bail, Context, Result};
use semver::Version;
use std::{
    env,
    ffi::{OsStr, OsString},
    fs::{self, DirEntry, File, Metadata, OpenOptions},
    os::windows::{ffi::{OsStrExt, OsStringExt}, fs::{MetadataExt, OpenOptionsExt}},
    path::{Component, Path, PathBuf, Prefix},
};
use velopack::{
    bundle::{read_manifest_from_string, BundleZip, Manifest},
    locator::{auto_locate_app_manifest, LocationContext},
    wide_strings::wide_to_os_string,
};
use windows::{
    core::{BOOL, HRESULT, PCWSTR},
    Win32::{
        Globalization::GetUserDefaultUILanguage,
        Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_DELETE_ON_CLOSE},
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
/// The folder of the speech recognition model, which versions up to 0.3.0 kept in the default root's "models".
const SPEECH_MODEL: &str = "sensevoice-c71f0ce0";

pub struct InstallOptions {
    pub root: PathBuf,
    pub desktop: bool,
    /// The root holds this program: it moves aside before the new files go in.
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

pub fn words<'a>(english: &'a str, chinese: &'a str, japanese: &'a str) -> &'a str {
    match unsafe { GetUserDefaultUILanguage() } & 0x3ff {
        0x04 => chinese,
        0x11 => japanese,
        _ => english,
    }
}

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(Some(0)).collect()
}

fn prompt(
    title: &str, heading: &str, body: &str, actions: &[(i32, &str)], check: Option<(&str, bool)>,
) -> Result<(i32, bool)> {
    let title = wide(title);
    let heading = wide(heading);
    let body = wide(body);
    let labels: Vec<_> = actions.iter().map(|(_, label)| wide(label)).collect();
    let buttons: Vec<_> = actions.iter().zip(&labels).map(|((id, _), label)| TASKDIALOG_BUTTON {
        nButtonID: *id,
        pszButtonText: PCWSTR(label.as_ptr()),
    }).collect();
    let (check_label, checked) = check.map_or((None, false), |(label, checked)| (Some(wide(label)), checked));
    let mut flags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_SIZE_TO_CONTENT;
    if checked {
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
        pszVerificationText: PCWSTR(check_label.as_ref().map_or(std::ptr::null(), |label| label.as_ptr())),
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

/// Where the folder really is, its links and short names followed as far as it exists, and its nearest folder that exists.
fn resolve(root: &Path) -> Result<(PathBuf, PathBuf)> {
    let existing = root.ancestors().find(|path| path.exists())
        .context(words("The installation drive is unavailable.", "安装所在的磁盘不可用。",
                       "インストール先のドライブが利用できません。"))?;
    let real = existing.canonicalize()?;
    let real = PathBuf::from(OsString::from_wide(&real.as_os_str().encode_wide().skip(4).collect::<Vec<_>>()));
    // By components: joining nothing would leave a separator at the end, which same_path tells apart.
    Ok((real.components().chain(root.strip_prefix(existing)?.components()).collect(), existing.to_owned()))
}

fn too_long(root: &Path, longest: usize) -> bool {
    root.as_os_str().encode_wide().count() + "\\current\\".len() + longest > MAX_INSTALLED_PATH
}

/// Whether a new installation may go to the folder. Returns its nearest folder that exists.
fn validate_new(root: &Path, default: &Path, longest: usize) -> Result<PathBuf> {
    let mut parts = root.components();
    if !matches!(parts.next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)))
        || !matches!(parts.next(), Some(Component::RootDir)) || parts.clone().next().is_none()
        || !parts.all(|p| matches!(p, Component::Normal(name) if !name.to_string_lossy().ends_with([' ', '.'])
            && !name.to_string_lossy().contains(':')))
    {
        bail!("{}", words("Choose a folder on a local fixed drive.", "请选择本机固定磁盘上的文件夹。",
                          "このPCの固定ドライブ上のフォルダを選んでください。"));
    }
    let (real, existing) = resolve(root)?;
    let drive = wide(real.ancestors().last().unwrap_or(&real));
    if unsafe { GetDriveTypeW(PCWSTR(drive.as_ptr())) } != DRIVE_FIXED {
        bail!("{}", words("Choose a folder on a local fixed drive.", "请选择本机固定磁盘上的文件夹。",
                          "このPCの固定ドライブ上のフォルダを選んでください。"));
    }
    let mut protected = ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
        "ProgramData", "OneDrive", "OneDriveCommercial", "OneDriveConsumer"].into_iter().filter_map(env::var_os).map(PathBuf::from)
        .chain([known_path::get_local_app_data()?, known_path::get_roaming_app_data()?]);
    if !same_path(root, default) && protected.any(|folder| resolve(&folder).is_ok_and(|(folder, _)| within(&real, &folder))) {
        bail!("{}", words("Choose a folder outside system, app data and sync folders.",
                          "请选择系统目录、应用数据目录及同步目录以外的文件夹。",
                          "システム、アプリデータ、同期用のフォルダ以外の場所を選んでください。"));
    }
    if too_long(root, longest) {
        bail!("{}", words("This location is too long. Choose a shorter path.", "此位置的路径太长。请选择更短的路径。",
                          "この場所はパスが長すぎます。短いパスを選んでください。"));
    }
    let used = || -> Result<bool> {
        for entry in fs::read_dir(root)? {
            if !holds_speech_model(&entry?)? { return Ok(true); }
        }
        Ok(false)
    };
    if fs::symlink_metadata(root).is_ok_and(|m| is_link(&m)) || root.exists() && used()? {
        bail!("{}\n{}", words("Choose an empty folder.", "请选择空文件夹。", "空のフォルダを選んでください。"), root.display());
    }
    Ok(existing)
}

fn read_registration(id: &str) -> Option<PathBuf> {
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(format!("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{id}")).ok()?;
    key.get_value::<OsString, _>("InstallLocation").ok().map(PathBuf::from)
}

/// The version of this program in the folder, None inside when it cannot be read; None when the folder is not this program's.
/// Only the registered folder is known by its updater alone: another program's folder has one too.
fn installed(root: &Path, app: &Manifest, registered: bool) -> Option<Option<Version>> {
    if root.join(".portable").exists() {
        return None;
    }
    match fs::read_to_string(root.join("current").join("sq.version")).ok().and_then(|xml| read_manifest_from_string(&xml).ok()) {
        Some(found) => (found.id == app.id).then_some(Some(found.version)),
        None => (registered && root.join("Update.exe").is_file()).then_some(None),
    }
}

/// Whether an install leaves an entry of this name in its root as a folder, and as a file.
fn installed_names(name: &OsStr, app: &Manifest) -> (bool, bool) {
    let named = |names: &[&str]| names.iter().any(|ours| name.eq_ignore_ascii_case(ours));
    (named(&["current", "packages", "staging"]), named(&["Update.exe", ".portable", &app.main_exe]))
}

fn is_link(metadata: &Metadata) -> bool {
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
}

/// Whether an entry of a root is the "models" folder with nothing but SPEECH_MODEL in it.
fn holds_speech_model(entry: &DirEntry) -> Result<bool> {
    let folder = |entry: &DirEntry| entry.metadata().map(|metadata| metadata.is_dir() && !is_link(&metadata));
    if !entry.file_name().eq_ignore_ascii_case("models") || !folder(entry)? {
        return Ok(false);
    }
    for model in fs::read_dir(entry.path())? {
        let model = model?;
        if model.file_name() != SPEECH_MODEL || !folder(&model)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Moves SPEECH_MODEL out of the root to where the app keeps it now, under local, the user's LocalAppData. The root's copy
/// goes when there is one already.
pub fn move_speech_model(root: &Path, local: &Path) -> Result<()> {
    let models = root.join("models");
    if !models.is_dir() {
        return Ok(());
    }
    let (old, new) = (models.join(SPEECH_MODEL), local.join("Agentic Complex").join("voice-models").join(SPEECH_MODEL));
    if new.exists() && old.exists() {
        remove_dir_all::remove_dir_all(&old)?;
    } else if old.exists() {
        fs::create_dir_all(new.parent().unwrap())?;
        shared::retry_io(|| fs::rename(&old, &new))?;
    }
    Ok(fs::remove_dir(&models)?)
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

/// The entries of the folder that an install does not leave in it: other names, and its names with another type or as links.
/// Anything else there is the user's and stays.
fn foreign_entries(root: &Path, app: &Manifest) -> Result<Vec<String>> {
    let mut foreign = vec![];
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let (name, metadata) = (entry.file_name(), entry.metadata()?);
        let (folder, file) = installed_names(&name, app);
        if is_link(&metadata) || !(metadata.is_dir() && folder || metadata.is_file() && file || holds_speech_model(&entry)?) {
            foreign.push(name.to_string_lossy().into_owned());
        }
    }
    Ok(foreign)
}

/// Moving the folder aside and deleting it would take the user's files with it, or only a link to the program.
fn refuse_foreign(root: &Path, app: &Manifest) -> Result<()> {
    if is_link(&fs::symlink_metadata(root)?) {
        bail!("{}\n{}", words("The program folder is a link. Delete the link, or move the program back in its place, and retry.",
                              "程序文件夹是一个链接。请删除该链接，或将程序移回原处后重试。",
                              "プログラムフォルダがリンクになっています。リンクを削除するか、プログラムを元の場所に戻してから、もう一度お試しください。"),
              root.display());
    }
    let mut foreign = foreign_entries(root, app)?;
    if foreign.len() > 10 {
        foreign.truncate(10);
        foreign.push("…".into());
    }
    if !foreign.is_empty() {
        bail!("{}\n{}\n{}", words(
            "The program folder holds files or links that Setup did not put there. Move them out of it and retry.",
            "程序文件夹里有不是安装程序放入的文件或链接。请将它们移出后重试。",
            "プログラムフォルダに、インストーラーが置いたものではないファイルやリンクがあります。外へ移してから、もう一度お試しください。"),
            root.display(), foreign.join("\n"));
    }
    Ok(())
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
            && fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir() && !is_link(&m))
            && foreign_entries(&path, app).is_ok_and(|foreign| foreign.is_empty());
        if old {
            if let Err(error) = shared::retry_io(|| remove_dir_all::remove_dir_all(&path)) {
                warn!("Failed to remove old program directory {:?}: {}", path, error);
            }
        }
    }
}

/// The folder holds a newer version of this program, which Setup leaves as it is.
#[derive(Debug)]
struct Newer {
    root: PathBuf,
    version: Version,
}

impl std::error::Error for Newer {}

impl std::fmt::Display for Newer {
    fn fmt(&self, out: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(out, "{}{}\n{}", words("A newer version is installed: ", "已安装更高版本：", "より新しいバージョンがインストールされています："),
               self.version, words("Run the Setup of that version or newer.", "请运行该版本或更高版本的安装程序。",
                                   "そのバージョン以降のインストーラーを実行してください。"))
    }
}

/// Offers to open the newer version. False when it cannot start, or nobody is there to ask.
fn offer_to_open(app: &Manifest, newer: &Newer) -> Result<bool> {
    let Ok(program) = auto_locate_app_manifest(LocationContext::FromSpecifiedRootDir(newer.root.clone(), None)) else {
        return Ok(false);
    };
    if dialogs::get_silent() || !program.get_main_exe_path().is_file() {
        return Ok(false);
    }
    let body = format!("{}: {}\n{}: {}\n{}: {}", words("Installed version", "已安装版本", "インストール済みのバージョン"), newer.version,
        words("Setup version", "安装程序版本", "インストーラーのバージョン"), app.version,
        words("Program location", "程序位置", "インストール先"), newer.root.display());
    let open = words(&format!("Open {}", app.title), &format!("打开 {}", app.title), &format!("{} を開く", app.title)).to_owned();
    let heading = words("A newer version is installed", "已安装更高版本", "より新しいバージョンがインストールされています");
    if prompt(&app.title, heading, &body, &[(ACCEPT, &open)], None)?.0 == ACCEPT {
        shared::start_package(&program, None, None)?;
    }
    Ok(true)
}

/// The folder this program is in, with its version, or the one to offer for a new installation.
fn locate(app: &Manifest, default: &Path, registered: Option<&PathBuf>, requested: Option<&PathBuf>, longest: usize)
    -> Result<(PathBuf, Option<Option<Version>>)>
{
    let known = registered.map(|path| (path, true)).into_iter()
        .chain(requested.map(|path| (path, false))).chain([(&default.to_owned(), false)])
        .find_map(|(path, registered)| installed(path, app, registered).map(|version| (path.clone(), version)));
    if let Some((root, version)) = known {
        if requested.is_some_and(|path| !same_path(path, &root)) {
            bail!("{}", words("Uninstall the current copy before changing its location.", "更换位置前请先卸载当前程序。",
                              "場所を変えるには、先に現在のプログラムをアンインストールしてください。"));
        }
        if too_long(&root, longest) {
            bail!("{}", words("This version needs a shorter location. Uninstall it in Windows Settings, then run Setup again.",
                              "此版本需要更短的安装位置。请在 Windows 设置中卸载后再运行安装程序。",
                              "このバージョンでは、インストール先のパスを短くする必要があります。Windows の設定でアンインストールしてから、\
                               インストーラーをもう一度実行してください。"));
        }
        if let Some(newer) = version.as_ref().filter(|version| **version > app.version) {
            return Err(Newer { root, version: newer.clone() }.into());
        }
        refuse_foreign(&root, app)?;
        return Ok((root, Some(version)));
    }
    let root = requested.or(registered.filter(|path| validate_new(path, default, longest).is_ok()));
    Ok((root.map_or_else(|| default.to_owned(), Clone::clone), None))
}

fn check_space_and_access(root: &Path, existing: &Path, needed: u64) -> Result<()> {
    let path = wide(existing);
    let mut available = 0;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(path.as_ptr()), Some(&mut available), None, None)? };
    if available < needed {
        let deficit_mb = (needed - available).div_ceil(1_000_000);
        bail!("{}: {} MB ({})", words("Free additional disk space", "请额外腾出磁盘空间", "ディスクの空き容量がさらに必要です"),
              deficit_mb, root.display());
    }
    // Velopack creates the new root here or renames the existing one, which takes the right to add a folder: a drive's root
    // gives every user that one but not the right to add a file.
    let probe = existing.join(format!(".setup-write-{}", shared::random_string(16)));
    fs::create_dir(&probe)
        .with_context(|| format!("{}: {}", words("Cannot write to this folder", "无法写入此文件夹", "このフォルダに書き込めません"),
                                 existing.display()))?;
    fs::remove_dir(probe)?;
    Ok(())
}

pub fn plan(pkg: &BundleZip, app: &Manifest, requested: Option<&PathBuf>) -> Result<Option<InstallOptions>> {
    let local = known_path::get_local_app_data()?;
    let default = local.join(&app.id);
    // Deleted when Setup ends, which needs the DELETE right beside read and write. Once one Setup has ended, the file cannot
    // be opened until every other has.
    let lock = OpenOptions::new().write(true).create(true).truncate(false)
        .access_mode(0xc001_0000).custom_flags(FILE_FLAG_DELETE_ON_CLOSE.0)
        .open(local.join(format!(".{}-setup.lock", app.id)))
        .and_then(|lock| lock.try_lock().map(|_| lock).map_err(Into::into))
        .map_err(|error| anyhow!("{} ({error})", words(
        "Setup is already open. Return to its window.",
        "安装程序已打开。请返回原安装窗口。",
        "インストーラーはすでに開いています。そのウィンドウに戻ってください。")))?;
    let longest = pkg.get_file_names()?.iter()
        .filter_map(|name| name.splitn(3, ['/', '\\']).nth(2))
        .map(|name| name.encode_utf16().count()).max().unwrap_or(0);
    let registered = read_registration(&app.id);
    let (mut root, version) = match locate(app, &default, registered.as_ref(), requested, longest) {
        Ok(found) => found,
        Err(error) => return match error.downcast_ref::<Newer>() {
            Some(newer) if offer_to_open(app, newer)? => Ok(None),
            _ => Err(error),
        },
    };
    let (compressed, extracted) = pkg.calculate_size();
    let needed = compressed + extracted + 50_000_000;
    let mut desktop = false;
    if let Some(version) = &version {
        if !dialogs::show_overwrite_repair_dialog(&app.title, &app.version, &root, version.as_ref()) {
            return Ok(None);
        }
        refuse_foreign(&root, app)?;
        check_space_and_access(&root, root.parent().unwrap_or(&root), needed)?;
    } else {
        let mut problem = validate_new(&root, &default, longest).err();
        loop {
            if !dialogs::get_silent() {
                let heading = words(&format!("Install {}", app.title), &format!("安装 {}", app.title),
                    &format!("{} をインストール", app.title)).to_owned();
                let mut body = format!("{}: {}\n{}: {}\n{}: {} MB", words("Version", "版本", "バージョン"), app.version,
                    words("Program location", "程序位置", "インストール先"), root.display(),
                    words("Required space", "所需空间", "必要な容量"), needed.div_ceil(1_000_000));
                if let Some(error) = problem.take() { body.push_str(&format!("\n\n{error}")); }
                let actions = [(ACCEPT, words("Install", "安装", "インストール")),
                    (BROWSE, words("Choose location…", "选择位置…", "場所を選択…"))];
                let (action, checked) = prompt(&app.title, &heading, &body, &actions,
                    Some((words("Create a desktop shortcut", "创建桌面快捷方式", "デスクトップにショートカットを作成"), desktop)))?;
                desktop = checked;
                match action {
                    ACCEPT => (),
                    BROWSE => {
                        match browse() {
                            Ok(Some(parent)) => {
                                let named = parent.file_name().is_some_and(|name| name.eq_ignore_ascii_case(&app.id));
                                root = if named { parent } else { parent.join(&app.id) };
                                problem = validate_new(&root, &default, longest).err();
                            }
                            Ok(None) => (),
                            Err(error) => problem = Some(error),
                        }
                        continue;
                    }
                    _ => return Ok(None),
                }
            }
            match validate_new(&root, &default, longest).and_then(|existing| check_space_and_access(&root, &existing, needed)) {
                Ok(()) => break,
                Err(error) if dialogs::get_silent() => return Err(error),
                Err(error) => problem = Some(error),
            }
        }
    }
    let old_root = registered.filter(|path| !same_path(path, &root));
    Ok(Some(InstallOptions { old_root, root, desktop, replace: version.is_some(), _lock: lock }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn program() -> Manifest {
        Manifest { id: "AgenticComplex".into(), title: "Agentic Complex".into(), main_exe: "Agentic Complex.exe".into(),
                   version: Version::new(1, 0, 0), ..Default::default() }
    }

    fn write_install(root: &Path, id: &str, version: &str) {
        fs::create_dir_all(root.join("current")).unwrap();
        fs::write(root.join("current").join("sq.version"), format!("<package><metadata><id>{id}</id>\
            <version>{version}</version><mainExe>Agentic Complex.exe</mainExe></metadata></package>")).unwrap();
        fs::write(root.join("Update.exe"), "").unwrap();
    }

    fn refused(root: &Path, line: &str) -> bool {
        locate(&program(), root, Some(&root.to_owned()), None, 100).err()
            .is_some_and(|error| error.to_string().lines().any(|found| found.starts_with(line)))
    }

    #[test]
    fn the_program_is_found_where_it_is_and_only_there() {
        let parent = env::temp_dir().join(format!("setup-locate-{}", shared::random_string(16)));
        let app = program();
        let [default, here, other, broken, portable] = ["default", "here", "other", "broken", "portable"].map(|name| parent.join(name));
        write_install(&here, "AgenticComplex", "0.9.0");
        write_install(&other, "Another", "1.0.0");
        write_install(&portable, "AgenticComplex", "0.9.0");
        fs::write(portable.join(".portable"), "").unwrap();
        fs::create_dir_all(&broken).unwrap();
        fs::write(broken.join("Update.exe"), "").unwrap();
        let find = |registered: Option<&PathBuf>, requested: Option<&PathBuf>| locate(&app, &default, registered, requested, 100);
        let found = [find(Some(&here), None), find(None, Some(&here)), find(Some(&broken), None), find(None, Some(&broken)),
                     find(None, Some(&other)), find(Some(&portable), None), find(None, None)].map(|result| result.unwrap());
        let moved = find(Some(&here), Some(&other));
        let long = locate(&app, &default, Some(&here), None, 250);
        fs::remove_dir_all(&parent).unwrap();
        let old = || Some(Some(Version::new(0, 9, 0)));
        assert_eq!(found, [(here.clone(), old()), (here.clone(), old()), (broken.clone(), Some(None)), (broken.clone(), None),
                           (other.clone(), None), (default.clone(), None), (default.clone(), None)]);
        assert!(moved.is_err() && long.is_err());
    }

    #[test]
    fn a_new_installation_goes_only_to_an_empty_folder_of_its_own() {
        let parent = env::temp_dir().join(format!("setup-new-{}", shared::random_string(16)));
        let (empty, used, target) = (parent.join("empty"), parent.join("used"), parent.join("target"));
        for dir in [&empty, &used, &target] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(used.join("notes.txt"), "mine").unwrap();
        let link = |from: &Path| std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(from).arg(&target).output().unwrap();
        let (root_link, through) = (parent.join("root-link"), parent.join("through"));
        let made = [link(&root_link), link(&through)];
        let windows = PathBuf::from(env::var_os("SystemRoot").unwrap());
        let to_windows = parent.join("to-windows");
        let made_windows = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&to_windows).arg(&windows).output().unwrap();
        // A sync folder the user moved to another drive behind a link.
        let (synced, to_synced) = (parent.join("synced"), parent.join("OneDrive"));
        fs::create_dir_all(&synced).unwrap();
        let made_synced = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&to_synced).arg(&synced).output().unwrap();
        let before = env::var_os("OneDriveConsumer");
        env::set_var("OneDriveConsumer", &to_synced);
        let ok = |root: PathBuf| validate_new(&root, &parent.join("default"), 100).is_ok();
        let allowed = [empty.clone(), parent.join("a").join("b"), through.join("AgenticComplex")].map(ok);
        let refused = [used.clone(), root_link.clone(), windows.join("AgenticComplex"), to_windows.join("AgenticComplex"),
                       synced.join("AgenticComplex"), to_synced.join("AgenticComplex"), parent.join("x".repeat(220)), PathBuf::from("\\\\server\\share\\AgenticComplex"), PathBuf::from("D:\\"),
                       known_path::get_local_app_data().unwrap().join("Agentic Complex")].map(ok);
        match before {
            Some(value) => env::set_var("OneDriveConsumer", value),
            None => env::remove_var("OneDriveConsumer"),
        }
        for path in [&root_link, &through, &to_windows, &to_synced] {
            let _ = fs::remove_dir(path);
        }
        fs::remove_dir_all(&parent).unwrap();
        assert!(made.iter().chain([&made_windows, &made_synced]).all(|made| made.status.success()));
        assert_eq!(allowed, [true; 3]);
        assert_eq!(refused, [false; 10]);
    }

    #[test]
    fn a_folder_holding_anything_an_install_does_not_leave_is_not_replaced() {
        let parent = env::temp_dir().join(format!("setup-foreign-{}", shared::random_string(16)));
        let [whole, file, linked, target] = ["whole", "file", "linked", "target"].map(|name| parent.join(name));
        write_install(&whole, "AgenticComplex", "1.0.0");
        fs::write(whole.join("notes.txt"), "mine").unwrap();
        for dir in [&file, &linked, &target] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("Update.exe"), "").unwrap();
        }
        fs::write(file.join("current"), "").unwrap();
        let junction = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(linked.join("packages")).arg(&target)
            .output().unwrap();
        let program = parent.join("program");
        write_install(&program, "AgenticComplex", "1.0.0");
        let to_program = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(parent.join("moved")).arg(&program)
            .output().unwrap();
        let refused = [refused(&whole, "notes.txt"), refused(&file, "current"), refused(&linked, "packages"),
                       ["The program folder is a link", "程序文件夹是一个链接", "プログラムフォルダがリンクになっています"]
                           .iter().any(|line| refused(&parent.join("moved"), line))];
        let _ = fs::remove_dir(linked.join("packages"));
        let _ = fs::remove_dir(parent.join("moved"));
        fs::remove_dir_all(&parent).unwrap();
        assert!(junction.status.success() && to_program.status.success());
        assert_eq!(refused, [true; 4]);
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

    fn write_speech_model(root: &Path) {
        fs::create_dir_all(root.join("models").join("sensevoice-c71f0ce0")).unwrap();
        fs::write(root.join("models").join("sensevoice-c71f0ce0").join("tokens.txt"), "tokens").unwrap();
    }

    #[test]
    fn the_speech_model_an_earlier_version_kept_in_the_root_does_not_stop_setup() {
        let parent = env::temp_dir().join(format!("setup-speech-{}", shared::random_string(16)));
        let [here, left, mixed, mixed_left] = ["here", "left", "mixed", "mixed-left"].map(|name| parent.join(name));
        for root in [&here, &mixed] { write_install(root, "AgenticComplex", "0.9.0"); }
        for root in [&here, &left, &mixed, &mixed_left] { write_speech_model(root); }
        for root in [&mixed, &mixed_left] { fs::write(root.join("models").join("mine.onnx"), "mine").unwrap(); }
        let replaced = locate(&program(), &here, None, None, 100).map(|(root, _)| root);
        let again = validate_new(&left, &left, 100);
        let refusals = [refused(&mixed, "models"), validate_new(&mixed_left, &mixed_left, 100).is_err()];
        fs::remove_dir_all(&parent).unwrap();
        assert_eq!(replaced.unwrap(), here);
        assert!(again.is_ok(), "{again:?}");
        assert_eq!(refusals, [true; 2]);
    }

    #[test]
    fn the_speech_model_moves_to_the_apps_data_and_the_root_is_empty_after_it() {
        let parent = env::temp_dir().join(format!("setup-move-{}", shared::random_string(16)));
        let (root, local) = (parent.join("root"), parent.join("local"));
        let model = local.join("Agentic Complex").join("voice-models").join(SPEECH_MODEL).join("tokens.txt");
        write_speech_model(&root);
        let first = move_speech_model(&root, &local);
        let moved = (fs::read_to_string(&model).ok(), shared::is_dir_empty(&root));
        fs::write(&model, "newer").unwrap();
        write_speech_model(&root);
        let second = move_speech_model(&root, &local);
        let kept = (fs::read_to_string(&model).ok(), shared::is_dir_empty(&root));
        fs::remove_dir_all(&parent).unwrap();
        first.unwrap();
        second.unwrap();
        assert_eq!(moved, (Some("tokens".into()), true));
        assert_eq!(kept, (Some("newer".into()), true));
    }

    #[test]
    fn an_older_version_is_not_put_over_a_newer_one() {
        let root = env::temp_dir().join(format!("setup-newer-{}", shared::random_string(16)));
        write_install(&root, "AgenticComplex", "2.0.0");
        let whole = locate(&program(), &root, Some(&root), None, 100);
        fs::remove_file(root.join("Update.exe")).unwrap();
        let damaged = locate(&program(), &root, None, None, 100);
        fs::remove_dir_all(&root).unwrap();
        assert!([whole, damaged].iter().all(|result| result.as_ref().is_err_and(|error| error.to_string().contains("2.0.0"))));
    }

    #[test]
    fn a_registration_that_leads_nowhere_is_offered_again_only_when_it_can_be_used() {
        let root = env::temp_dir().join(format!("setup-stale-{}", shared::random_string(16)));
        let drive = (b'D'..=b'Z').rev().map(|letter| PathBuf::from(format!("{}:\\", letter as char))).find(|drive| !drive.exists());
        let gone = locate(&program(), &root, Some(&drive.unwrap().join("AgenticComplex")), None, 30).unwrap();
        let long = locate(&program(), &root, Some(&root.join("x".repeat(220))), None, 30).unwrap();
        let missing = locate(&program(), &root, Some(&root.with_extension("before")), None, 30).unwrap();
        assert_eq!([gone, long, missing], [(root.clone(), None), (root.clone(), None), (root.with_extension("before"), None)]);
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
