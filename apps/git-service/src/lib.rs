mod auto_fetch;
mod diff_cache;
mod diff_preview;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(windows)]
fn hide_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
}

const MAX_OUTPUT: usize = 16 * 1024 * 1024;
const PAGE_BYTES: usize = 128 * 1024;
const MAX_FILES: usize = 10_000;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Error {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub recovery: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}
impl Error {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable: matches!(code, "IO_ERROR" | "CONNECTION_FAILED" | "GIT_LOCKED"),
            recovery: match code {
                "STALE_VERSION" | "STALE_CURSOR" | "FILE_CHANGED" | "OUTCOME_UNKNOWN" => {
                    vec!["refresh".into()]
                }
                "GIT_AUTH_REQUIRED" => vec!["reauthenticate".into()],
                "GIT_NON_FAST_FORWARD" | "GIT_CONFLICT" => vec!["compare".into()],
                "GIT_NOT_FOUND" => vec!["openSettings".into()],
                _ => vec!["retry".into()],
            },
            details: None,
        }
    }
    fn details(mut self, value: Value) -> Self {
        self.details = Some(value);
        self
    }
}
type Result<T> = std::result::Result<T, Error>;
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::new("IO_ERROR", e.to_string())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub method: String,
    pub root: PathBuf,
    pub cache_dir: PathBuf,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub git_path: Option<PathBuf>,
}
struct Repo {
    root: PathBuf,
    cache: PathBuf,
    git: PathBuf,
    background: bool,
}
struct RepoLayout {
    index: PathBuf,
    git_dir: PathBuf,
    shallow: bool,
}
struct Output {
    bytes: Vec<u8>,
    truncated: bool,
}
fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data.as_ref()))
}
fn file_hash(path: &Path) -> Result<String> {
    if path.is_symlink() {
        return Ok(digest(fs::read_link(path)?.as_os_str().as_encoded_bytes()));
    }
    if !path.exists() {
        return Ok(digest([]));
    }
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}
fn disk_version(path: &Path) -> Result<String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_symlink() => Ok(format!("link:{}", file_hash(path)?)),
        Ok(m) if m.is_file() => Ok(format!("file:{}", file_hash(path)?)),
        Ok(_) => Ok("directory".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("missing".into()),
        Err(e) => Err(e.into()),
    }
}
fn text(v: &Value, key: &str) -> Result<String> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| Error::new("INVALID_ARGUMENT", format!("缺少 {key}")))
}
fn flag(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn safe_path(root: &Path, value: &str) -> Result<PathBuf> {
    let p = Path::new(value);
    if p.is_absolute()
        || p.components().any(|c| !matches!(c, Component::Normal(_)))
        || p.components().any(|c| c.as_os_str() == ".git")
    {
        return Err(Error::new(
            "PERMISSION_DENIED",
            "路径必须在项目内，且不能操作 .git",
        ));
    }
    let joined = root.join(p);
    // A symlink file may be staged, but traversing a symlink directory is forbidden.
    let mut parent = joined.parent();
    while let Some(path) = parent {
        if path == root {
            break;
        }
        if path.is_symlink() {
            return Err(Error::new(
                "PERMISSION_DENIED",
                "不允许通过符号链接目录操作仓库外文件",
            ));
        }
        parent = path.parent();
    }
    Ok(joined)
}
// Git reports index paths with '/' even when file IDs resolve to Windows paths.
// Never pass an empty path or let a NUL turn one requested file into two.
fn git_path(value: &Value) -> Result<String> {
    let path = value
        .as_str()
        .filter(|p| !p.is_empty() && !p.contains('\0'))
        .ok_or_else(|| Error::new("INVALID_ARGUMENT", "无效文件路径"))?;
    #[cfg(windows)]
    return Ok(path.replace('\\', "/"));
    #[cfg(not(windows))]
    Ok(path.to_owned())
}
fn request_path(p: &Value) -> Result<String> {
    git_path(&p["path"])
}
fn paths(v: &Value) -> Result<Vec<String>> {
    let p = v
        .get("paths")
        .and_then(Value::as_array)
        .ok_or_else(|| Error::new("INVALID_ARGUMENT", "缺少文件范围"))?;
    if p.is_empty() || p.len() > MAX_FILES {
        return Err(Error::new("INVALID_ARGUMENT", "请选择有效文件范围"));
    }
    p.iter().map(git_path).collect()
}
fn files_by_path(snapshot: &Value) -> HashMap<&str, &Value> {
    snapshot["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| (file["path"].as_str().unwrap(), file))
        .collect()
}
fn classify(stderr: &str) -> Error {
    let l = stderr.to_lowercase();
    let code = if l.contains("index.lock")
        || l.contains("could not lock")
        || l.contains("cannot lock ref")
    {
        "GIT_LOCKED"
    } else if l.contains("authentication")
        || l.contains("permission denied (publickey)")
        || l.contains("could not read username")
        || l.contains("could not read password")
        || l.contains("interactivity has been disabled")
        || l.contains("user interactivity is disabled")
        || l.contains("terminal prompts disabled")
    {
        "GIT_AUTH_REQUIRED"
    } else if l.contains("non-fast-forward")
        || l.contains("not possible to fast-forward")
        || l.contains("fetch first")
    {
        "GIT_NON_FAST_FORWARD"
    } else if l.contains("conflict") || l.contains("unmerged") {
        "GIT_CONFLICT"
    } else if l.contains("could not resolve host")
        || l.contains("connection")
        || l.contains("unable to access")
    {
        "CONNECTION_FAILED"
    } else {
        "GIT_COMMAND_FAILED"
    };
    // Keep Git's line breaks and spaces in file names while redacting credentials.
    let sanitized = stderr
        .split_inclusive(char::is_whitespace)
        .map(|s| {
            if s.contains("://") && s.contains('@') {
                "[远端地址已隐藏] "
            } else {
                s
            }
        })
        .collect::<String>();
    Error::new(code, sanitized.trim().chars().take(4000).collect::<String>())
}

// Git rewrites progress lines with CR. Collapse updates before the size limit
// so a long fetch can't crowd out the subsequent error and file list.
fn append_diagnostic(kept: &mut Vec<u8>, chunk: &[u8]) {
    for &byte in chunk {
        if kept.last() == Some(&b'\r') && byte != b'\n' {
            let start = kept.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
            kept.truncate(start);
        }
        if kept.len() >= 64 * 1024 {
            break;
        }
        kept.push(byte);
    }
}

#[test]
fn progress_does_not_hide_git_errors_or_change_paths() {
    let mut kept = Vec::new();
    append_diagnostic(&mut kept, b"From https://user:secret@example.org/repo\r\n");
    append_diagnostic(&mut kept, &b"Receiving objects: 50%\r".repeat(4000));
    append_diagnostic(&mut kept, b"error: would be overwritten by merge:\n\ta  b.txt\nAborting\n");
    let error = classify(&String::from_utf8_lossy(&kept));
    assert!(!error.message.contains("secret"));
    assert!(error.message.contains("error: would be overwritten by merge:\n\ta  b.txt\nAborting"));
}

impl Repo {
    fn command(&self, args: &[String], progress: bool) -> Result<Output> {
        self.command_with_input(args, progress, &[])
    }
    fn command_with_input(&self, args: &[String], progress: bool, input: &[u8]) -> Result<Output> {
        let mut command = Command::new(&self.git);
        command
            .current_dir(&self.root)
            .args([
                "--no-pager",
                "--literal-pathspecs",
                "-c",
                "core.quotepath=false",
                "-c",
                "color.ui=false",
            ])
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(if input.is_empty() { Stdio::null() } else { Stdio::piped() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if self.background {
            command.env("GCM_INTERACTIVE", "never")
                .env("GIT_ASKPASS", "")
                .env("SSH_ASKPASS", "")
                .env("SSH_ASKPASS_REQUIRE", "never");
        }
        #[cfg(windows)]
        hide_console(&mut command);
        let mut child = command.spawn().map_err(|e| {
            Error::new(
                if e.kind() == std::io::ErrorKind::NotFound {
                    "GIT_NOT_FOUND"
                } else {
                    "IO_ERROR"
                },
                e.to_string(),
            )
        })?;
        // Git may produce output before it has consumed a long list of paths.
        // Drain both streams while writing to avoid blocking on a full pipe.
        let writer = child.stdin.take().map(|mut stdin| {
            let input = input.to_owned();
            std::thread::spawn(move || stdin.write_all(&input))
        });
        let mut stderr = child.stderr.take().unwrap();
        let err_thread = std::thread::spawn(move || {
            let mut kept = Vec::new();
            let mut buf = [0; 4096];
            let mut last_update: Option<std::time::Instant> = None;
            loop {
                let n = stderr.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                append_diagnostic(&mut kept, &buf[..n]);
                if progress && !last_update.is_some_and(|t| t.elapsed().as_millis() < 100) {
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    let Some(phase) = chunk.trim().rsplit(['\r', '\n']).next()
                        .filter(|line| !line.is_empty() && !line.contains("://")) else { continue };
                    last_update = Some(std::time::Instant::now());
                    println!(
                        "{}",
                        json!({"type":"progress","phase":phase.chars().take(2000).collect::<String>()})
                    );
                    let _ = std::io::stdout().flush();
                }
            }
            kept
        });
        let mut stdout = child.stdout.take().unwrap();
        let mut bytes = Vec::new();
        let mut buf = [0; 8192];
        let mut truncated = false;
        loop {
            let n = stdout.read(&mut buf)?;
            if n == 0 {
                break;
            }
            let keep = n.min(MAX_OUTPUT.saturating_sub(bytes.len()));
            bytes.extend_from_slice(&buf[..keep]);
            truncated |= keep < n;
        }
        let status = child.wait()?;
        let stderr = err_thread.join().unwrap_or_default();
        let written = writer.map(|handle| handle.join());
        if !status.success() {
            let empty = stderr.is_empty() && bytes.is_empty();
            // With push --porcelain, ref rejections are on stdout.
            let mut error = if args.first().is_some_and(|arg| arg == "push") {
                classify(&format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&bytes),
                    String::from_utf8_lossy(&stderr)
                ))
            } else {
                classify(&String::from_utf8_lossy(if stderr.is_empty() { &bytes } else { &stderr }))
            };
            if error.message.is_empty() {
                error.message = format!(
                    "Git 命令失败（退出状态 {}）",
                    status
                        .code()
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| "进程终止".into())
                );
            }
            error.details = Some(json!({"exitCode":status.code(),"outputEmpty":empty}));
            return Err(error);
        }
        if let Some(written) = written {
            written.map_err(|_| Error::new("IO_ERROR", "写入 Git 输入失败"))??;
        }
        Ok(Output { bytes, truncated })
    }
    fn run(&self, args: &[&str]) -> Result<Output> {
        self.command(
            &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            false,
        )
    }
    fn string(&self, args: &[&str]) -> Result<String> {
        Ok(String::from_utf8_lossy(&self.run(args)?.bytes)
            .trim()
            .to_owned())
    }
    fn layout(&self) -> Result<RepoLayout> {
        // Resolve all paths in one Git process, including linked worktree indexes.
        let output = self
            .string(&[
                "rev-parse", "--show-toplevel", "--git-path", "index",
                "--absolute-git-dir", "--is-shallow-repository",
            ])
            .map_err(|e| {
                if e.code == "GIT_COMMAND_FAILED" {
                    Error::new("NOT_FOUND", "当前项目不是 Git 仓库；可单独添加仓库根目录")
                        .details(json!({"notRepository":true}))
                } else {
                    e
                }
            })?;
        let fields = output.lines().collect::<Vec<_>>();
        let [root, index, git_dir, shallow] = fields.as_slice() else {
            return Err(Error::new("IO_ERROR", "无法解析 Git 仓库路径"));
        };
        if fs::canonicalize(root)? != fs::canonicalize(&self.root)? {
            return Err(Error::new(
                "NOT_FOUND",
                "项目位于父仓库内。请单独添加仓库根目录，避免无提示提交父目录。",
            )
            .details(json!({"notRepository":true})));
        }
        Ok(RepoLayout {
            index: self.root.join(index),
            git_dir: PathBuf::from(git_dir),
            shallow: *shallow == "true",
        })
    }
    fn check_root(&self) -> Result<()> {
        self.layout().map(|_| ())
    }
    fn status(&self) -> Result<Value> {
        self.status_in(&self.layout()?)
    }
    fn status_after_write(&self) -> Result<Value> {
        // The root was verified before the write. Recheck layout (including
        // shallow state after fetch and hooks) while Git scans the worktree.
        // If the repository moved, do not start status in a parent repository.
        if !self.root.join(".git").exists() {
            return self.status();
        }
        std::thread::scope(|scope| {
            let layout = scope.spawn(|| self.layout());
            let output = self.status_output(None)?;
            let layout = layout.join().map_err(|_| Error::new("IO_ERROR", "读取仓库路径失败"))??;
            self.parse_status(&layout, None, output)
        })
    }
    fn status_in(&self, layout: &RepoLayout) -> Result<Value> {
        self.read_status(layout, None)
    }
    // Only a complete read may be published as a repository snapshot. A scoped
    // read is private to a file operation, including its per-file disk hashes.
    fn read_status(&self, layout: &RepoLayout, scope: Option<&[String]>) -> Result<Value> {
        let output = self.status_output(scope)?;
        self.parse_status(layout, scope, output)
    }
    fn status_output(&self, scope: Option<&[String]>) -> Result<Output> {
        let mut args = vec![
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=all",
        ];
        if let Some(paths) = scope {
            args.push("--");
            args.extend(paths.iter().map(String::as_str));
        }
        self.run(&args)
    }
    fn parse_status(&self, layout: &RepoLayout, scope: Option<&[String]>, output: Output) -> Result<Value> {
        let mut files = Vec::new();
        let mut records_for_files = Vec::new();
        let mut oid = None;
        let mut branch = None;
        let mut upstream = None;
        let (mut ahead, mut behind) = (None, None);
        let mut records = output.bytes.split(|b| *b == 0);
        while let Some(raw) = records.next() {
            let s = String::from_utf8_lossy(raw);
            if let Some(v) = s.strip_prefix("# branch.oid ") {
                if v != "(initial)" {
                    oid = Some(v.to_owned());
                }
            } else if let Some(v) = s.strip_prefix("# branch.head ") {
                if v != "(detached)" {
                    branch = Some(v.to_owned());
                }
            } else if let Some(v) = s.strip_prefix("# branch.upstream ") {
                upstream = Some(v.to_owned());
            } else if let Some(v) = s.strip_prefix("# branch.ab ") {
                let p = v.split_whitespace().collect::<Vec<_>>();
                ahead = p
                    .first()
                    .and_then(|s| s.trim_start_matches('+').parse::<i64>().ok());
                behind = p
                    .get(1)
                    .and_then(|s| s.trim_start_matches('-').parse::<i64>().ok());
            } else if s.starts_with("1 ") || s.starts_with("2 ") || s.starts_with("u ") {
                let kind = if s.starts_with("2 ") {
                    "rename"
                } else if s.starts_with("u ") {
                    "unmerged"
                } else {
                    "ordinary"
                };
                let n = if kind == "rename" {
                    10
                } else if kind == "unmerged" {
                    11
                } else {
                    9
                };
                let p = s.splitn(n, ' ').collect::<Vec<_>>();
                if p.len() == n {
                    let xy = p[1].as_bytes();
                    let mut f = json!({"path":p[n-1],"index":String::from_utf8_lossy(&xy[..1]),"worktree":String::from_utf8_lossy(&xy[1..2]),"kind":kind});
                    if kind == "rename" {
                        f["originalPath"] =
                            json!(String::from_utf8_lossy(records.next().unwrap_or_default()));
                    }
                    records_for_files.push(raw);
                    files.push(f);
                }
            } else if let Some(path) = s.strip_prefix("? ") {
                records_for_files.push(raw);
                files.push(json!({"path":path,"index":"?","worktree":"?","kind":"untracked"}));
            }
            if files.len() > MAX_FILES {
                break;
            }
        }
        let truncated = output.truncated || files.len() > MAX_FILES;
        files.truncate(MAX_FILES);
        let mut hash = Sha256::new();
        hash.update(self.root.as_os_str().as_encoded_bytes());
        hash.update(&output.bytes);
        // Git's index and changed disk content both participate in the write precondition.
        if scope.is_none() {
            if let Ok(bytes) = fs::read(&layout.index) {
                hash.update(bytes);
            }
        }
        for (f, raw) in files.iter_mut().zip(records_for_files) {
            let p = safe_path(&self.root, f["path"].as_str().unwrap())?;
            // The literal porcelain record includes the path, modes and HEAD/index
            // blob IDs. Hash the disk once, even when several views need a token.
            let disk = disk_version(&p)?;
            let mut version = Sha256::new();
            version.update(raw);
            version.update([0]);
            if let Some(original) = f["originalPath"].as_str() {
                version.update(original.as_bytes());
            }
            version.update([0]);
            version.update(&disk);
            // A rename needs both sides for Git's rename detection. Preserve this
            // hint inside the opaque token instead of accepting extra write paths.
            let prefix = if f["kind"] == "rename" { "R:" } else { "" };
            let token = format!("{prefix}{:x}", version.finalize());
            hash.update(&token);
            f["fileToken"] = json!(token);
            if scope.is_some() {
                f["beforeHash"] = json!(disk);
            }
        }
        let token = format!("{:x}", hash.finalize());
        let git_dir = &layout.git_dir;
        let operation = if git_dir.join("rebase-merge").exists()
            || git_dir.join("rebase-apply").exists()
        {
            Some("rebase")
        } else if git_dir.join("MERGE_HEAD").exists() {
            Some("merge")
        } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
            Some("cherry-pick")
        } else {
            None
        };
        let head = if oid.is_none() {
            json!({"state":"unborn","name":branch})
        } else if branch.is_none() {
            json!({"state":"detached","oid":oid})
        } else {
            json!({"state":"branch","name":branch,"oid":oid})
        };
        Ok(
            json!({"repoId":digest(self.root.as_os_str().as_encoded_bytes()),"generation":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,"repoToken":token,"head":head,"upstream":upstream.map(|name|json!({"name":name,"ahead":ahead,"behind":behind})),"files":files,"truncated":truncated,"operation":operation,"rootDisplayPath":self.root,"shallow":layout.shallow}),
        )
    }
    fn expected_in(&self, p: &Value, layout: &RepoLayout) -> Result<Value> {
        let s = self.status_in(layout)?;
        if let Some(t) = p.get("expectedRepoToken").and_then(Value::as_str) {
            if s["repoToken"] != t {
                return Err(Error::new(
                    "STALE_VERSION",
                    "仓库已变化，请刷新后重新审查操作范围",
                ));
            }
        }
        Ok(s)
    }
    fn revision(&self, input: &str) -> Result<String> {
        if input.starts_with('-') || input.contains('\0') {
            return Err(Error::new("INVALID_ARGUMENT", "无效 Git 引用"));
        }
        self.string(&[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{input}^{{commit}}"),
        ])
    }
    fn cache_write(&self, kind: &str, value: &Value) -> Result<String> {
        fs::create_dir_all(&self.cache)?;
        let encoded =
            serde_json::to_vec(value).map_err(|e| Error::new("IO_ERROR", e.to_string()))?;
        let id = digest(&encoded);
        fs::write(self.cache.join(format!("{kind}-{id}.json")), encoded)?;
        self.prune_cache(kind, &id)?;
        Ok(id)
    }
    fn open_cached(&self, name: &str, id: &str) -> Result<fs::File> {
        if id.len() != 64 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(Error::new("INVALID_ARGUMENT", "无效分页标识"));
        }
        let file = fs::File::open(self.cache.join(name))
            .map_err(|_| Error::new("STALE_CURSOR", "内容已过期，请重新读取"))?;
        if file.metadata()?.modified()?.elapsed().unwrap_or_default().as_secs() > 600 {
            return Err(Error::new("STALE_CURSOR", "内容已过期，请重新读取"));
        }
        Ok(file)
    }
    fn cache_read(&self, kind: &str, id: &str) -> Result<Value> {
        let file = self.open_cached(&format!("{kind}-{id}.json"), id)?;
        serde_json::from_reader(std::io::BufReader::new(file)).map_err(|e| Error::new("IO_ERROR", e.to_string()))
    }
    fn prune_cache(&self, kind: &str, current_id: &str) -> Result<()> {
        let mut entries = fs::read_dir(&self.cache)?
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                e.metadata()
                    .ok()
                    .map(|m| (e.path(), m.modified().ok(), m.len()))
            })
            .collect::<Vec<_>>();
        // Only prune this cache's completed files. Clone markers belong to
        // in-flight operations; diff paging must not invalidate a discard plan.
        let prefix = format!("{kind}-");
        entries.retain(|(path, modified, _)| {
            let Some(name) = path.file_name() else { return false };
            let name = name.to_string_lossy();
            if name.starts_with(".tmp") && modified.and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() > 600) {
                let _ = fs::remove_file(path);
            }
            name.starts_with(&prefix)
        });
        let current = format!("{prefix}{current_id}.");
        entries.sort_by_key(|(path, modified, _)| (
            path.file_name().is_some_and(|name| name.to_string_lossy().starts_with(&current)),
            *modified,
        ));
        let mut bytes = entries.iter().map(|e| e.2).sum::<u64>();
        let count = entries.len();
        for (i, (p, _, n)) in entries.into_iter().enumerate() {
            if count - i > 1 && (count - i > 20 || bytes > 32 * 1024 * 1024) {
                let _ = fs::remove_file(p);
                bytes = bytes.saturating_sub(n);
            } else {
                break;
            }
        }
        Ok(())
    }
}

pub fn dispatch(request: Request) -> Result<Value> {
    let repo = Repo {
        root: request.root,
        cache: request.cache_dir,
        git: request.git_path.unwrap_or_else(|| PathBuf::from("git")),
        background: request.method == "git_auto_fetch",
    };
    let p = &request.params;
    match request.method.as_str() {
        "git_auto_fetch" => auto_fetch::fetch(&repo, p),
        "git_status" if flag(p, "includeBranches") => status_with_branches(&repo),
        "git_status" => repo.status(),
        "git_diff" => diff(&repo, p),
        "git_diff_previews" => diff_preview::batch(&repo, p),
        "git_diff_page" => diff_page(&repo, p),
        "git_history" => history(&repo, p),
        "git_branches" if flag(p, "refsOnly") => {
            repo.check_root()?;
            read_branches(&repo)
        }
        "git_branches" => Ok(status_with_branches(&repo)?["branches"].take()),
        "git_compare" => compare(&repo, p),
        "git_conflict_get" => conflict_get(&repo, p),
        "git_blob_read" => blob_read(&repo, p),
        "git_conflict_resolve" => resolve_conflict(&repo, p),
        "git_mutate" => mutate(&repo, p),
        // Private host job. The desktop does not expose this as a client RPC.
        "git_maintenance" => {
            repo.check_root()?;
            // An explicit "maintenance run" bypasses maintenance.auto. Preserve
            // the user's opt-out and keep the job inside the host's process tree.
            if repo.string(&["config", "--bool", "--default", "true", "--get", "maintenance.auto"])? == "true" {
                repo.run(&[
                    "-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false",
                    "maintenance", "run", "--auto", "--quiet",
                ])?;
            }
            Ok(json!({}))
        }
        "git_discard_plan" => discard_plan(&repo, p),
        "git_clone" => clone_repo(&repo, p),
        "git_clone_cleanup" => clone_cleanup(&repo, p),
        "git_detect" => Ok(json!({"version":repo.string(&["--version"])?})),
        "git_identity" => {
            repo.check_root()?;
            let read = |key: &str| -> Result<Value> {
                match repo.string(&["config", "--show-origin", "--show-scope", "--get", key]) {
                    Ok(value) => {
                        let fields = value.splitn(3, '\t').collect::<Vec<_>>();
                        if fields.len() == 3 {
                            Ok(json!({"value":fields[2],"source":fields[0],"origin":fields[1]}))
                        } else {
                            Ok(json!({"value":value,"source":"unknown","origin":null}))
                        }
                    }
                    Err(error)
                        if error.code == "GIT_COMMAND_FAILED"
                            && error.details.as_ref().is_some_and(|d| {
                                d["exitCode"] == 1 && d["outputEmpty"] == true
                            }) =>
                    {
                        Ok(json!({"value":null,"source":"unset","origin":null}))
                    }
                    Err(error) => Err(error),
                }
            };
            Ok(json!({"name":read("user.name")?,"email":read("user.email")?}))
        }
        _ => Err(Error::new("NOT_FOUND", "未知 Git 方法")),
    }
}

// Both cat-file --batch and --batch-check emit an object header before each result.
fn object_header(line: &str) -> Result<(&str, &str, usize)> {
    let mut fields = line.split_whitespace();
    if let (Some(oid), Some(kind), Some(size), None) =
        (fields.next(), fields.next(), fields.next(), fields.next())
    {
        if (oid.len() == 40 || oid.len() == 64) && oid.bytes().all(|b| b.is_ascii_hexdigit()) {
            if let Ok(size) = size.parse() {
                return Ok((oid, kind, size));
            }
        }
    }
    Err(Error::new("GIT_COMMAND_FAILED", "无法读取 Git 对象信息"))
}

fn object_headers(repo: &Repo, input: &str) -> Result<String> {
    let out = repo.command_with_input(
        &["cat-file".into(), "--batch-check".into()], false, input.as_bytes(),
    )?;
    String::from_utf8(out.bytes).map_err(|_| Error::new("GIT_COMMAND_FAILED", "无效对象信息"))
}

// Resolve the exact pair in one process. A missing implicit first parent is
// valid for a root commit, but an explicit source must always resolve.
fn comparison_commits(repo: &Repo, target: &str, source: Option<&str>) -> Result<(String, Option<String>)> {
    for name in std::iter::once(target).chain(source) {
        if name.is_empty() || name.starts_with('-') || name.contains(['\0', '\n', '\r']) {
            return Err(Error::new("INVALID_ARGUMENT", "无效 Git 引用"));
        }
    }
    let parent = match source {
        Some(name) => format!("{name}^{{commit}}"),
        None => format!("{target}^{{commit}}^1"),
    };
    let raw = object_headers(repo, &format!("{target}^{{commit}}\n{parent}\n"))?;
    let commit = |line: &str| {
        let (oid, kind, _) = object_header(line)?;
        if kind != "commit" {
            return Err(Error::new("GIT_COMMAND_FAILED", "Git 引用未指向提交"));
        }
        Ok(oid.to_owned())
    };
    let mut lines = raw.lines();
    let oid = commit(lines.next().unwrap_or_default())?;
    let line = lines.next().unwrap_or_default();
    let parent = if source.is_none() && line.strip_suffix(" missing") == Some(&parent) {
        None
    } else {
        Some(commit(line)?)
    };
    Ok((oid, parent))
}

fn untracked_patch(repo: &Repo, path: &str) -> Result<Output> {
    let disk = safe_path(&repo.root, path)?;
    let mut bytes = Vec::new();
    if disk.is_symlink() {
        bytes = fs::read_link(disk)?.as_os_str().as_encoded_bytes().to_vec();
    } else {
        fs::File::open(disk)?
            .take(MAX_OUTPUT as u64 + 1)
            .read_to_end(&mut bytes)?;
    }
    let truncated = bytes.len() > MAX_OUTPUT;
    bytes.truncate(MAX_OUTPUT);
    Ok(if bytes.contains(&0) {
        Output {
            bytes: b"Binary files /dev/null and worktree differ\n".to_vec(),
            truncated,
        }
    } else {
        let text = String::from_utf8_lossy(&bytes);
        let mut patch = format!(
            "--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n",
            text.split_inclusive('\n').count()
        );
        for line in text.split_inclusive('\n') {
            patch.push('+');
            patch.push_str(line);
            if !line.ends_with('\n') {
                patch.push_str("\n\\ No newline at end of file\n");
            }
        }
        Output {
            bytes: patch.into_bytes(),
            truncated,
        }
    })
}

fn diff(repo: &Repo, p: &Value) -> Result<Value> {
    let path = request_path(p)?;
    safe_path(&repo.root, &path)?;
    let base = text(p, "base")?;
    let full_context = flag(p, "fullContext");
    // Compact/context requests always validate the whole repository. A full
    // editor read may instead validate the selected path against its snapshot.
    let file_token = p["expectedFileToken"].as_str().filter(|token| {
        full_context && matches!(base.as_str(), "indexToWorktree" | "headToIndex")
            && !token.starts_with("R:") && p["originalPath"].is_null()
            && p["expectedRepoToken"].is_string()
    });
    let layout = if file_token.is_none() { Some(repo.layout()?) } else { None };
    let mut args = vec![
        "diff".into(),
        "--no-ext-diff".into(),
        "--no-textconv".into(),
    ];
    let mut old_oid = None;
    let mut new_oid = None;
    match base.as_str() {
        "headToIndex" => args.push("--cached".into()),
        "indexToWorktree" => {}
        "commitToParent" => {
            let (oid, parent) = comparison_commits(repo, &text(p, "commitOid")?, p["parentOid"].as_str())?;
            args = if let Some(parent) = &parent {
                vec![
                    "diff".into(),
                    "--no-ext-diff".into(),
                    "--no-textconv".into(),
                    parent.clone(),
                    oid.clone(),
                ]
            } else {
                vec![
                    "diff-tree".into(),
                    "--root".into(),
                    "--no-commit-id".into(),
                    "-p".into(),
                    "--no-ext-diff".into(),
                    "--no-textconv".into(),
                    oid.clone(),
                ]
            };
            old_oid = parent;
            new_oid = Some(oid);
        }
        _ => return Err(Error::new("INVALID_ARGUMENT", "未知差异基线")),
    }
    args.insert(1, "--no-color".into());
    args.insert(1, "--find-renames".into());
    args.insert(
        1,
        if full_context {
            "--unified=2147483647".into()
        } else {
            "--unified=3".into()
        },
    );
    args.extend(["--".into(), path.clone()]);
    args.splice(0..0, ["--no-optional-locks".into(), "-c".into(), "diff.suppressBlankEmpty=false".into()]);
    let requested_original = p["originalPath"].as_str();
    if let Some(original) = requested_original {
        safe_path(&repo.root, original)?;
        if original != path {
            args.push(original.into());
        }
    }
    let (snapshot, patch) = if let Some(layout) = layout {
        std::thread::scope(|scope| -> Result<_> {
            let verify = scope.spawn(|| repo.expected_in(p, &layout));
            let patch = repo.command(&args, false);
            let snapshot = verify.join().map_err(|_| Error::new("IO_ERROR", "读取仓库状态失败"))??;
            Ok((snapshot, patch))
        })?
    } else {
        let (mut scoped, patch) = diff_preview::read(repo, std::slice::from_ref(&path), &args)?;
        let file = &scoped["files"][0];
        if scoped["truncated"] != false || file["path"] != path || file["fileToken"] != p["expectedFileToken"]
            || !matches!(file["kind"].as_str(), Some("ordinary" | "untracked"))
        {
            return Err(Error::new("STALE_VERSION", "当前文件已变化，请刷新差异"));
        }
        // This is the originating snapshot, never a newly computed repo token.
        scoped["repoToken"] = p["expectedRepoToken"].clone();
        (scoped, patch)
    };
    let original = requested_original.or_else(|| {
        snapshot["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["path"] == path && f["kind"] == "rename")
            .and_then(|f| f["originalPath"].as_str())
    });
    let untracked = base == "indexToWorktree"
        && snapshot["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["path"] == path && f["kind"] == "untracked");
    let mut output = if untracked {
        untracked_patch(repo, &path)?
    } else if let Some(original) = original.filter(|_| requested_original.is_none()) {
        // A caller without rename metadata needs the old path as well.
        safe_path(&repo.root, original)?;
        args.push(original.into());
        repo.command(&args, false)?
    } else {
        patch?
    };
    // Git omits text hunks for pure renames and mode-only changes.
    let needs_content = full_context && !output.truncated
        && !output.bytes.split(|&b| b == b'\n').any(|line| {
            line.starts_with(b"@@ ") || line.starts_with(b"Binary files ") || line == b"GIT binary patch"
        });
    if needs_content {
        let content = match base.as_str() {
            "headToIndex" => {
                let deleted = snapshot["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|file| file["path"] == path && file["index"] == "D");
                let revision = if deleted {
                    format!("HEAD:{}", original.unwrap_or(&path))
                } else {
                    format!(":0:{path}")
                };
                repo.run(&["cat-file", "blob", &revision])?
            }
            "indexToWorktree" => {
                let disk = safe_path(&repo.root, &path)?;
                match fs::symlink_metadata(&disk) {
                    Ok(metadata) => {
                        let mut bytes = Vec::new();
                        if metadata.file_type().is_symlink() {
                            bytes.extend_from_slice(fs::read_link(disk)?.as_os_str().as_encoded_bytes());
                        } else {
                            fs::File::open(disk)?
                                .take(MAX_OUTPUT as u64 + 1)
                                .read_to_end(&mut bytes)?;
                        }
                        let truncated = bytes.len() > MAX_OUTPUT;
                        bytes.truncate(MAX_OUTPUT);
                        Output { bytes, truncated }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        repo.run(&["cat-file", "blob", &format!(":0:{path}")])?
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            "commitToParent" => {
                let deleted = String::from_utf8_lossy(&output.bytes)
                    .lines()
                    .any(|line| line.starts_with("deleted file mode "));
                let revision = if deleted {
                    format!("{}:{}", old_oid.as_deref().unwrap_or("HEAD"), original.unwrap_or(&path))
                } else {
                    format!("{}:{path}", new_oid.as_deref().unwrap())
                };
                repo.run(&["cat-file", "blob", &revision])?
            }
            _ => unreachable!(),
        };
        if content.bytes.contains(&0) {
            output.bytes = b"Binary files original and modified differ\n".to_vec();
        } else {
            let text = String::from_utf8_lossy(&content.bytes);
            if output.bytes.is_empty() {
                output.bytes.extend_from_slice(format!("--- a/{path}\n+++ b/{path}\n").as_bytes());
            }
            let count = text.split_inclusive('\n').count();
            let first = usize::from(count > 0);
            output.bytes.extend_from_slice(format!("@@ -{first},{count} +{first},{count} @@\n").as_bytes());
            for line in text.split_inclusive('\n') {
                output.bytes.push(b' ');
                output.bytes.extend_from_slice(line.as_bytes());
                if !line.ends_with('\n') {
                    output.bytes.extend_from_slice(b"\n\\ No newline at end of file\n");
                }
            }
        }
        output.truncated |= content.truncated || output.bytes.len() > MAX_OUTPUT;
        output.bytes.truncate(MAX_OUTPUT);
    }
    if full_context && output.bytes.len() > MAX_OUTPUT {
        output.bytes.truncate(MAX_OUTPUT);
        output.truncated = true;
    }
    let patch = String::from_utf8_lossy(&output.bytes);
    let mut binary = false;
    let mut added = 0;
    let mut removed = 0;
    let mut in_hunk = false;
    for line in patch.lines() {
        if line.starts_with("Binary files ") || line == "GIT binary patch" {
            binary = true;
        } else if line.starts_with("@@ ") {
            in_hunk = true;
        } else if line.starts_with("diff --git ") {
            in_hunk = false;
        } else if in_hunk {
            added += usize::from(line.starts_with('+'));
            removed += usize::from(line.starts_with('-'));
        }
    }
    let mut record = json!({"repoId":snapshot["repoId"],"repoToken":snapshot["repoToken"],"base":base,"path":path,"byteLength":patch.len().to_string(),"binary":binary,"truncated":output.truncated,"oldOid":old_oid,"newOid":new_oid,"fullContext":full_context,"added":added,"removed":removed});
    if let Some(token) = file_token {
        record["fileToken"] = json!(token);
    }
    let (id, page, next) = diff_cache::store(repo, &record, &patch)?;
    let mut result = record;
    result["patch"] = json!(page);
    result["diffId"] = json!(id);
    result["nextCursor"] = json!(next);
    result["oldLine"] = json!(0);
    result["newLine"] = json!(0);
    result["startsMidLine"] = json!(false);
    Ok(result)
}
fn diff_page(repo: &Repo, p: &Value) -> Result<Value> {
    diff_cache::load(
        repo,
        &text(p, "diffId")?,
        &text(p, "cursor")?,
        flag(p, "throughFirstChange"),
    )
}
fn history_head(repo: &Repo) -> Result<Option<String>> {
    match repo.string(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) {
        Ok(oid) => Ok(Some(oid)),
        Err(error) if error.details.as_ref().is_some_and(|d| d["exitCode"] == 1 && d["outputEmpty"] == true) => {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}
fn history(repo: &Repo, p: &Value) -> Result<Value> {
    let shallow = repo.layout()?.shallow;
    // The first log record already contains HEAD. Only continuations need a
    // separate HEAD check to detect a cursor invalidated by another commit.
    let mut head = "HEAD".to_owned();
    let mut offset = 0;
    if let Some(c) = p["cursor"].as_str() {
        head = history_head(repo)?.ok_or_else(|| Error::new("STALE_CURSOR", "历史已变化，请重新加载"))?;
        let parts = c.split(':').collect::<Vec<_>>();
        if parts.len() != 2 || parts[0] != head {
            return Err(Error::new("STALE_CURSOR", "历史已变化，请重新加载"));
        }
        offset = parts[1]
            .parse::<usize>()
            .map_err(|_| Error::new("INVALID_ARGUMENT", "无效分页偏移"))?;
    }
    let limit = p["limit"].as_u64().unwrap_or(30).clamp(1, 100) as usize;
    let raw = match repo.string(&[
        "log",
        &head,
        &format!("--skip={offset}"),
        &format!("--max-count={}", limit + 1),
        "--format=%H%x00%P%x00%s%x00%an%x00%aI%x00",
        "--",
    ]) {
        Ok(raw) => raw,
        Err(_) if head == "HEAD" && history_head(repo)?.is_none() => {
            return Ok(json!({"items":[],"nextCursor":null,"shallow":shallow}));
        }
        Err(error) => return Err(error),
    };
    let fields = raw.split('\0').collect::<Vec<_>>();
    if head == "HEAD" {
        head = fields[0].trim().to_owned();
    }
    let mut items = Vec::new();
    for row in fields.chunks(5) {
        if row.len() == 5 {
            items.push(json!({"oid":row[0].trim(),"parents":row[1].split_whitespace().collect::<Vec<_>>(),"subject":row[2],"author":row[3],"time":row[4]}));
        }
    }
    let more = items.len() > limit;
    items.truncate(limit);
    Ok(
        json!({"items":items,"nextCursor":more.then(||format!("{head}:{}",offset+limit)),"shallow":shallow}),
    )
}
fn branch_name(reference: &str) -> &str {
    reference.strip_prefix("refs/heads/")
        .or_else(|| reference.strip_prefix("refs/remotes/"))
        .unwrap_or(reference)
}

// Display-only reads don't scan the worktree or mint a token. Git's :short
// format probes other namespaces for ambiguity for every single ref.
fn read_branches(repo: &Repo) -> Result<Value> {
    let (refs, remote_names) = std::thread::scope(|scope| -> Result<_> {
        let remotes = scope.spawn(|| repo.string(&["remote"]));
        let refs = repo.run(&[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream)%00%(symref)",
            "refs/heads",
            "refs/remotes",
        ])?;
        let names = remotes.join().map_err(|_| Error::new("IO_ERROR", "读取远端失败"))??;
        Ok((refs, names))
    })?;
    if refs.truncated {
        return Err(Error::new("RESOURCE_LIMIT", "分支列表超过读取上限"));
    }
    let items = String::from_utf8_lossy(&refs.bytes).lines().filter_map(|line| {
        let mut fields = line.split('\0');
        let reference = fields.next()?;
        let oid = fields.next()?;
        let current = fields.next()? == "*";
        let upstream = fields.next()?;
        if !fields.next()?.is_empty() {
            return None; // e.g. origin/HEAD
        }
        Some(json!({
            "name": branch_name(reference), "oid": oid, "current": current,
            "remote": reference.starts_with("refs/remotes/"),
            "upstream": (!upstream.is_empty()).then(|| branch_name(upstream))
        }))
    }).collect();
    let mut result = json!({"remotes": remote_names.lines().collect::<Vec<_>>()});
    result["items"] = Value::Array(items);
    Ok(result)
}

fn status_with_branches(repo: &Repo) -> Result<Value> {
    let layout = repo.layout()?;
    let (mut status, mut branches) = std::thread::scope(|scope| -> Result<_> {
        let refs = scope.spawn(|| read_branches(repo));
        let status = repo.status_in(&layout)?;
        let branches = refs.join().map_err(|_| Error::new("IO_ERROR", "读取分支失败"))??;
        Ok((status, branches))
    })?;
    branches["repoToken"] = status["repoToken"].clone();
    status["branches"] = branches;
    Ok(status)
}
fn compare(repo: &Repo, p: &Value) -> Result<Value> {
    repo.check_root()?;
    let (target, source) = comparison_commits(repo, &text(p, "target")?, p["source"].as_str())?;
    let args = if let Some(source) = &source {
        vec![
            "diff",
            "--find-renames",
            "--name-status",
            "-z",
            source,
            &target,
        ]
    } else {
        vec![
            "diff-tree",
            "--root",
            "--no-commit-id",
            "-r",
            "--find-renames",
            "--name-status",
            "-z",
            &target,
        ]
    };
    let out = repo.run(&args)?;
    let mut records = out.bytes.split(|b| *b == 0);
    let mut items = Vec::new();
    while let Some(status) = records.next() {
        if status.is_empty() {
            continue;
        }
        let status = String::from_utf8_lossy(status);
        let path = String::from_utf8_lossy(records.next().unwrap_or_default()).into_owned();
        let (original, path) = if status.starts_with('R') || status.starts_with('C') {
            (
                Some(path),
                String::from_utf8_lossy(records.next().unwrap_or_default()).into_owned(),
            )
        } else {
            (None, path)
        };
        items.push(json!({"path":path,"status":status,"originalPath":original}));
    }
    Ok(json!({"source":source,"target":target,"items":items,"truncated":out.truncated}))
}
fn conflict_get(repo: &Repo, p: &Value) -> Result<Value> {
    let layout = repo.layout()?;
    let path = request_path(p)?;
    safe_path(&repo.root, &path)?;
    let (s, raw) = std::thread::scope(|scope| -> Result<_> {
        let stages = scope.spawn(|| repo.run(&["ls-files", "--unmerged", "-z", "--", &path]));
        let snapshot = repo.expected_in(p, &layout)?;
        let raw = stages.join().map_err(|_| Error::new("IO_ERROR", "读取冲突版本失败"))??;
        Ok((snapshot, raw))
    })?;
    let mut result = json!({"repoToken":s["repoToken"],"base":null,"ours":null,"theirs":null,"path":path,"operation":s["operation"]});
    let mut keys = Vec::new();
    let mut input = String::new();
    for record in raw.bytes.split(|b| *b == 0) {
        let raw = String::from_utf8_lossy(record);
        let Some((metadata, entry)) = raw.split_once('\t') else { continue };
        if entry != path { continue; }
        let fields = metadata.split_whitespace().collect::<Vec<_>>();
        if fields.len() >= 3 {
            let key = match fields[2] {
                "1" => "base",
                "2" => "ours",
                "3" => "theirs",
                _ => continue,
            };
            keys.push(key);
            input.push_str(fields[1]);
            input.push('\n');
        }
    }
    if !keys.is_empty() {
        let headers = object_headers(repo, &input)?;
        let mut lines = headers.lines();
        for key in keys {
            let (oid, _, size) = object_header(lines.next().unwrap_or_default())?;
            result[key] = json!({"oid":oid,"byteLength":size.to_string()});
        }
    }
    let disk = safe_path(&repo.root, &path)?;
    result["worktree"] = if !disk.exists() && !disk.is_symlink() {
        json!({"exists":false,"binary":false,"truncated":false})
    } else {
        let mut bytes = Vec::new();
        if disk.is_symlink() {
            bytes.extend_from_slice(fs::read_link(&disk)?.as_os_str().as_encoded_bytes());
        } else {
            fs::File::open(&disk)?
                .take(PAGE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)?;
        }
        let truncated = bytes.len() > PAGE_BYTES;
        bytes.truncate(PAGE_BYTES);
        if bytes.contains(&0) {
            json!({"exists":true,"binary":true,"truncated":truncated})
        } else {
            let valid = match std::str::from_utf8(&bytes) {
                Ok(_) => Some(bytes.len()),
                Err(e) if e.error_len().is_none() && truncated => Some(e.valid_up_to()),
                Err(_) => None,
            };
            match valid {
                Some(length) => {
                    json!({"exists":true,"binary":false,"truncated":truncated,"text":std::str::from_utf8(&bytes[..length]).unwrap()})
                }
                None => {
                    json!({"exists":true,"binary":false,"truncated":truncated,"encodingUnsupported":true})
                }
            }
        }
    };
    Ok(result)
}
fn blob_read(repo: &Repo, p: &Value) -> Result<Value> {
    use std::io::{BufRead, BufReader};

    let oid = p["blob"]["oid"]
        .as_str()
        .ok_or_else(|| Error::new("INVALID_ARGUMENT", "无效 blob"))?;
    if !oid.chars().all(|c| c.is_ascii_hexdigit()) || !(oid.len() == 40 || oid.len() == 64) {
        return Err(Error::new("INVALID_ARGUMENT", "无效 blob"));
    }
    let offset = p["cursor"]
        .as_str()
        .unwrap_or("0")
        .parse::<usize>()
        .map_err(|_| Error::new("INVALID_ARGUMENT", "无效分页偏移"))?;
    let limit = p["limitBytes"]
        .as_u64()
        .unwrap_or(PAGE_BYTES as u64)
        .clamp(4, 1024 * 1024) as usize;
    repo.check_root()?;
    // --batch returns type, byte length and raw data together. Read only the
    // requested byte range, never the trailing delimiter or the rest of a blob.
    let mut command = Command::new(&repo.git);
    command
        .current_dir(&repo.root)
        .args(["cat-file", "--batch"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    hide_console(&mut command);
    let mut child = command.spawn()?;
    let read = (|| -> Result<_> {
        writeln!(child.stdin.take().unwrap(), "{oid}")?;
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let mut header = String::new();
        stdout.by_ref().take(256).read_line(&mut header)?;
        let (_, kind, size) = object_header(&header)?;
        if kind != "blob" {
            return Err(Error::new("INVALID_ARGUMENT", "所选对象不是文件内容"));
        }
        if offset > size {
            return Err(Error::new("INVALID_ARGUMENT", "分页偏移超过文件大小"));
        }
        std::io::copy(&mut stdout.by_ref().take(offset as u64), &mut std::io::sink())?;
        let mut bytes = vec![0; limit.min(size - offset)];
        stdout.read_exact(&mut bytes)?;
        Ok((size, bytes))
    })();
    // This is a read-only stream. Once this page is collected, release its Git
    // process without accumulating the remaining (possibly huge) blob.
    let _ = child.kill();
    let _ = child.wait();
    let (size, mut bytes) = read?;
    if bytes.contains(&0) {
        return Ok(json!({"binary":true,"nextCursor":null}));
    }
    let valid = match std::str::from_utf8(&bytes) {
        Ok(_) => bytes.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => return Err(Error::new("ENCODING_UNSUPPORTED", "此文件不是 UTF-8 文本")),
    };
    bytes.truncate(valid);
    let text = String::from_utf8(bytes).unwrap();
    let end = offset + text.len();
    if end == offset && end < size {
        return Err(Error::new("GIT_COMMAND_FAILED", "未能读取 Git 对象页"));
    }
    Ok(
        json!({"text":text,"binary":false,"nextCursor":(end<size).then(||end.to_string()),"truncated":false}),
    )
}
fn resolve_conflict(repo: &Repo, p: &Value) -> Result<Value> {
    text(p, "expectedRepoToken")?;
    let layout = repo.layout()?;
    let s = repo.expected_in(p, &layout)?;
    let path = request_path(p)?;
    let disk = safe_path(&repo.root, &path)?;
    if !s["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == path && f["kind"] == "unmerged")
    {
        return Err(Error::new("STALE_VERSION", "此文件已不在冲突列表"));
    }
    match text(p, "choice")?.as_str() {
        "stage2" | "stage3" => {
            let stage = if p["choice"] == "stage2" {
                "--ours"
            } else {
                "--theirs"
            };
            repo.run(&["checkout", stage, "--", &path])?;
        }
        "delete" => {
            move_to_trash(&disk)?;
        }
        _ => return Err(Error::new("INVALID_ARGUMENT", "无效整文件选择")),
    }
    let mut result = json!({"saved":true,"staged":false});
    result["snapshot"] = repo.status_in(&layout)?;
    Ok(result)
}
fn discard_plan(repo: &Repo, p: &Value) -> Result<Value> {
    let source = text(p, "source")?;
    if source != "index" && source != "head" {
        return Err(Error::new("INVALID_ARGUMENT", "无效恢复来源"));
    }
    let paths = paths(p)?;
    let s = repo.status()?;
    let files = discard_files(repo, &paths, &s)?;
    let plan = json!({"repoToken":s["repoToken"],"root":repo.root,"source":source,"files":files,"createdAt":now()});
    let id = repo.cache_write("plan", &plan)?;
    Ok(
        json!({"planId":id,"digest":digest(serde_json::to_vec(&plan).unwrap()),"repoToken":s["repoToken"],"files":files}),
    )
}
fn discard_files(repo: &Repo, paths: &[String], snapshot: &Value) -> Result<Vec<Value>> {
    let by_path = files_by_path(snapshot);
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        let disk = safe_path(&repo.root, path)?;
        let f = by_path
            .get(path.as_str())
            .ok_or_else(|| Error::new("FILE_CHANGED", "所选文件状态已变化"))?;
        if f["kind"] == "unmerged" {
            return Err(Error::new("GIT_CONFLICT", "请在冲突页面处理该文件"));
        }
        if disk.is_dir() {
            return Err(Error::new(
                "CAPABILITY_UNSUPPORTED",
                "子模块内部更改请在其独立项目中处理",
            ));
        }
        let hash = match f["beforeHash"].as_str() {
            Some(hash) => hash.to_owned(),
            None => file_hash(&disk)?,
        };
        files.push(json!({"path":path,"beforeHash":hash,"operation":if f["kind"]=="untracked"{"trash"}else{"restore"}}));
    }
    Ok(files)
}

// Submit the reviewed index paths together. On failure, the per-file path
// below rechecks each disk version before retrying or reporting an error.
fn restore_batch(repo: &Repo, files: &[Value]) -> Result<()> {
    let mut input = Vec::new();
    for f in files.iter().filter(|f| f["operation"] == "restore") {
        let path = text(f, "path")?;
        let disk = safe_path(&repo.root, &path)?;
        if disk_version(&disk)? != f["beforeHash"] {
            return Err(Error::new("FILE_CHANGED", "文件在确认后发生变化"));
        }
        input.extend_from_slice(path.as_bytes());
        input.push(0);
    }
    let args = ["restore", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"]
        .map(String::from);
    repo.command_with_input(&args, false, &input).map(|_| ())
}

fn selected_snapshot(repo: &Repo, p: &Value, operation: &str) -> Result<(RepoLayout, Value, Vec<String>)> {
    let paths = paths(p)?;
    let tokens = p["expectedFileTokens"].as_array()
        .ok_or_else(|| Error::new("INVALID_ARGUMENT", "缺少所选文件版本"))?;
    if paths.len() != tokens.len() || paths.iter().collect::<BTreeSet<_>>().len() != paths.len()
        || !matches!(operation, "stage" | "unstage" | "discard")
        || p.get("planId").is_some() || p.get("planDigest").is_some()
    {
        return Err(Error::new("INVALID_ARGUMENT", "文件操作和版本清单不匹配"));
    }
    for path in &paths {
        safe_path(&repo.root, path)?;
    }
    // status has no --pathspec-from-file. Large batches and rename pairs
    // require the full listing, but still validate only the reviewed files.
    let full = paths.iter().map(|p| p.len() + 3).sum::<usize>() > 24 * 1024
        || tokens.iter().any(|t| t.as_str().is_some_and(|s| s.starts_with("R:")));
    let scope = if full { &[][..] } else { paths.as_slice() };
    // Both commands are read-only. Wait for root validation before accessing
    // the returned paths or starting a mutation.
    let (layout, output) = std::thread::scope(|threads| -> Result<_> {
        let root = threads.spawn(|| repo.layout());
        let output = repo.status_output(Some(scope))?;
        let layout = root.join().map_err(|_| Error::new("IO_ERROR", "读取仓库路径失败"))??;
        Ok((layout, output))
    })?;
    let s = repo.parse_status(&layout, Some(scope), output)?;
    let by_path = files_by_path(&s);
    for (path, token) in paths.iter().zip(tokens) {
        let valid = by_path.get(path.as_str()).is_some_and(|f| {
            token.is_string() && f["fileToken"] == *token && match operation {
                "unstage" => f["index"] != "." && f["index"] != "?" && f["kind"] != "unmerged",
                "discard" => f["worktree"] != "." && f["kind"] != "unmerged",
                _ => f["worktree"] != "." || f["kind"] == "unmerged",
            }
        });
        if !valid {
            return Err(Error::new("STALE_VERSION", format!("「{path}」已变化，请刷新后重新确认。")));
        }
    }
    Ok((layout, s, if full { vec![] } else { paths }))
}
// Configured remotes and branch names can be checked read-only alongside the
// full snapshot. Never issue the write until every required check succeeds.
fn mutation_snapshot(repo: &Repo, layout: &RepoLayout, p: &Value, operation: &str) -> Result<Value> {
    let (needs_remote, refs): (bool, &[&str]) = match operation {
        "fetch" if p.get("branch").is_some() => (true, &["branch"]),
        "fetch" => (true, &[]),
        "pull" => (true, &["branch"]),
        "push" => (true, &["sourceRef", "targetRef"]),
        "switch" => (p.get("trackRemote").is_some(), &["branch"]),
        "createBranch" => (false, &["name"]),
        _ => return repo.expected_in(p, layout),
    };
    std::thread::scope(|scope| {
        let remote_check = needs_remote.then(|| scope.spawn(|| {
            remote(repo, p, if operation == "switch" { "trackRemote" } else { "remote" })
        }));
        let ref_check = (!refs.is_empty()).then(|| scope.spawn(|| -> Result<()> {
            let mut checked = None;
            for key in refs {
                let name = text(p, key)?;
                if checked.as_ref() != Some(&name) {
                    valid_ref(repo, &name)?;
                    checked = Some(name);
                }
            }
            Ok(())
        }));
        let snapshot = repo.expected_in(p, layout)?;
        if let Some(check) = remote_check {
            check.join().map_err(|_| Error::new("IO_ERROR", "读取远端配置失败"))??;
        }
        if let Some(check) = ref_check {
            check.join().map_err(|_| Error::new("IO_ERROR", "检查分支名失败"))??;
        }
        Ok(snapshot)
    })
}

// Resolve the toolbar action inside the write lock, alongside the mandatory
// status check. Never infer a remote by splitting at the first slash.
fn upstream_mutation(
    repo: &Repo,
    layout: &RepoLayout,
    p: &Value,
    operation: &str,
) -> Result<(Value, Value)> {
    let upstream = text(p, "upstream")?;
    let source = text(p, "sourceRef")?;
    let (snapshot, target) = std::thread::scope(|scope| -> Result<_> {
        // A local upstream can have exactly the same short name as a remote
        // branch. Check the configured mapping of this one local ref as well.
        let local = format!("refs/heads/{source}");
        let mapping = scope.spawn(move || repo.string(&[
            "for-each-ref", "--count=1",
            "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)",
            &local,
        ]));
        let target = scope.spawn(|| -> Result<_> {
            let names = repo.string(&["remote"])?;
            let mut candidates = names.lines().filter_map(|name| {
                upstream.strip_prefix(name)?.strip_prefix('/').map(|branch| (name, branch))
            });
            let Some((remote, branch)) = candidates.next() else {
                return Err(Error::new("GIT_TARGET_REQUIRED", "找不到上游远端，请手动选择同步目标。"));
            };
            if candidates.next().is_some() || remote.starts_with('-') {
                return Err(Error::new("GIT_TARGET_REQUIRED", "上游匹配多个远端，请手动选择同步目标。"));
            }
            valid_ref(repo, branch)?;
            Ok((remote.to_owned(), branch.to_owned()))
        });
        let snapshot = repo.expected_in(p, layout)?;
        if snapshot["head"]["state"] != "branch" || snapshot["head"]["name"] != source
            || snapshot["upstream"]["name"] != upstream {
            return Err(Error::new("STALE_VERSION", "上游已变化，请刷新后确认同步目标。"));
        }
        let (remote, branch) = target.join().map_err(|_| Error::new("IO_ERROR", "检查上游失败"))??;
        let mapping = mapping.join().map_err(|_| Error::new("IO_ERROR", "读取上游配置失败"))??;
        if mapping != format!("refs/heads/{source}\0{remote}\0refs/heads/{branch}") {
            return Err(Error::new("GIT_TARGET_REQUIRED", "上游映射与远端分支不一致，请手动选择同步目标。"));
        }
        Ok((snapshot, (remote, branch)))
    })?;
    let (remote, branch) = target;
    let params = match operation {
        "fetch" => json!({"remote":remote,"branch":branch}),
        "pull" => json!({"remote":remote,"branch":branch,"strategy":p["strategy"]}),
        "push" => json!({"remote":remote,"sourceRef":format!("refs/heads/{source}"),"targetRef":format!("refs/heads/{branch}")}),
        _ => return Err(Error::new("INVALID_ARGUMENT", "此操作不支持上游目标")),
    };
    Ok((snapshot, params))
}

fn mutate(repo: &Repo, p: &Value) -> Result<Value> {
    if p["expectedRepoToken"].as_str().is_none() {
        return Err(Error::new("INVALID_ARGUMENT", "写操作必须携带仓库版本"));
    }
    let operation = text(p, "operation")?;
    let resolved;
    let (layout, s, scope, p) = if p.get("upstream").is_some() {
        let layout = repo.layout()?;
        let (snapshot, params) = upstream_mutation(repo, &layout, p, &operation)?;
        resolved = params;
        (layout, snapshot, None, &resolved)
    } else if p.get("expectedFileTokens").is_some() {
        let (layout, snapshot, scope) = selected_snapshot(repo, p, &operation)?;
        (layout, snapshot, Some(scope), p)
    } else {
        let layout = repo.layout()?;
        let snapshot = mutation_snapshot(repo, &layout, p, &operation)?;
        (layout, snapshot, None, p)
    };
    let scoped = scope.is_some();
    if s["truncated"] == true {
        return Err(Error::new(
            "RESOURCE_LIMIT",
            "更改列表超过上限，请在外部 Git 缩小范围后操作",
        ));
    }
    // Git checks whether the target tree would overwrite local files or index entries.
    let updates_worktree = matches!(operation.as_str(), "switch" | "pull")
        || (operation == "createBranch" && flag(p, "switchAfter"));
    if updates_worktree && !s["operation"].is_null() {
        return Err(Error::new(
            "RESOURCE_BUSY",
            "请先完成当前 Git 操作，再切换分支或拉取",
        ));
    }
    // These operations only touch index/worktree contents. Reuse the validated
    // layout, never the old status or hashes. Hooks and network operations may
    // change repository metadata (for example, the shallow boundary).
    let after_status = || match operation.as_str() {
        "stage" | "unstage" | "discard" => repo.status_in(&layout),
        "switch" | "createBranch" | "fetch" | "pull" | "push" => repo.status_after_write(),
        _ => repo.status(),
    };
    let mut args = Vec::<String>::new();
    let mut path_input = Vec::new();
    let mut commit = false;
    let mut per_file = Vec::new();
    match operation.as_str() {
        "stage" | "unstage" => {
            let mut paths = paths(p)?;
            let by_path = files_by_path(&s);
            // A rename is one UI file, but both index entries must be unstaged.
            if operation == "unstage" {
                let originals = paths
                    .iter()
                    .filter_map(|path| by_path.get(path.as_str()))
                    .filter(|f| f["kind"] == "rename")
                    .map(|f| git_path(&f["originalPath"]))
                    .collect::<Result<Vec<_>>>()?;
                paths.extend(originals);
            }
            for path in &paths {
                let disk = safe_path(&repo.root, path)?;
                if operation == "stage"
                    && by_path.get(path.as_str()).is_some_and(|f| f["kind"] == "unmerged")
                    && disk.is_file()
                {
                    let mut data = Vec::new();
                    fs::File::open(disk)?
                        .take(MAX_OUTPUT as u64)
                        .read_to_end(&mut data)?;
                    if String::from_utf8_lossy(&data).lines().any(|l| {
                        l.starts_with("<<<<<<< ") || l.starts_with(">>>>>>> ") || l == "======="
                    }) {
                        return Err(Error::new(
                            "GIT_CONFLICT",
                            "结果仍含冲突标记，请先编辑并保存后再暂存",
                        ));
                    }
                }
            }
            // Leave headroom below CreateProcess's command-line limit. Keep the
            // normal form for smaller selections on older versions of Git.
            let use_stdin = paths.iter().map(|p| p.len() + 3).sum::<usize>() > 24 * 1024;
            args = if operation == "stage" && use_stdin {
                // With explicit paths Git also stages deletions. Omitting --all
                // avoids staging the entire repo if stdin unexpectedly closes.
                vec!["add".into()]
            } else if operation == "stage" {
                vec!["add".into(), "--all".into()]
            } else if s["head"]["state"] == "unborn" {
                vec![
                    "rm".into(),
                    "--cached".into(),
                    "--force".into(),
                    "--ignore-unmatch".into(),
                ]
            } else if scoped || use_stdin {
                // restore requires explicit paths and avoids reset's extra
                // refresh of unrelated working tree files.
                vec!["restore".into(), "--staged".into(), "--source=HEAD".into()]
            } else {
                vec!["reset".into(), "--quiet".into(), "HEAD".into()]
            };
            if use_stdin {
                args.extend(["--pathspec-from-file=-".into(), "--pathspec-file-nul".into()]);
                for path in paths {
                    path_input.extend_from_slice(path.as_bytes());
                    path_input.push(0);
                }
            } else {
                args.push("--".into());
                args.extend(paths);
            }
        }
        "commit" => {
            let message = text(p, "message")?;
            if message.trim().is_empty() {
                return Err(Error::new("INVALID_ARGUMENT", "提交说明不能为空"));
            }
            let actual = s["files"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|f| f["index"] != "." && f["index"] != "?" && f["kind"] != "unmerged")
                .map(|f| f["path"].as_str().unwrap().to_owned())
                .collect::<BTreeSet<_>>();
            let reviewed = paths(p)?.into_iter().collect::<BTreeSet<_>>();
            if actual.is_empty() {
                return Err(Error::new("INVALID_ARGUMENT", "没有已暂存更改"));
            }
            if actual != reviewed {
                return Err(Error::new("STALE_VERSION", "已暂存范围变化，请重新核对"));
            }
            if s["files"]
                .as_array()
                .unwrap()
                .iter()
                .any(|f| f["kind"] == "unmerged")
            {
                return Err(Error::new("GIT_CONFLICT", "请先解决并暂存冲突"));
            }
            args = vec!["commit".into(), "-m".into(), message];
            commit = true;
        }
        "fetch" => {
            let remote = text(p, "remote")?;
            args = vec!["fetch".into(), "--progress".into(), "--no-auto-maintenance".into()];
            if p.get("branch").is_some() {
                // Limit negotiation to the requested head. Let Git's configured
                // refmap update the tracking ref, without pruning other branches.
                let branch = text(p, "branch")?;
                args.extend(["--no-tags".into(), "--no-prune".into(), remote, format!("refs/heads/{branch}")]);
            } else {
                args.push(remote);
            }
            println!("{}", json!({"type":"progress","phase":"正在连接远端…"}));
            let _ = std::io::stdout().flush();
        }
        "pull" => {
            if p["strategy"] != "ffOnly" {
                return Err(Error::new("INVALID_ARGUMENT", "只支持仅快进拉取"));
            }
            let remote = text(p, "remote")?;
            let branch = text(p, "branch")?;
            args = vec![
                "pull".into(),
                "--no-rebase".into(),
                "--ff-only".into(),
                "--no-autostash".into(),
                "--progress".into(),
                remote,
                branch,
            ];
        }
        "push" => {
            let remote = text(p, "remote")?;
            let source = text(p, "sourceRef")?;
            let target = text(p, "targetRef")?;
            // Fully qualified refs cannot accidentally turn a legal '+name'
            // branch into Git's force-refspec syntax.
            let source = if source.starts_with("refs/heads/") {
                source
            } else {
                format!("refs/heads/{source}")
            };
            let target = if target.starts_with("refs/heads/") {
                target
            } else {
                format!("refs/heads/{target}")
            };
            args = vec!["push".into(), "--progress".into(), "--porcelain".into()];
            if flag(p, "setUpstream") {
                args.push("--set-upstream".into());
            }
            args.extend([remote, format!("{source}:{target}")]);
        }
        "switch" => {
            let branch = text(p, "branch")?;
            args = if p.get("trackRemote").is_some() {
                let remote = text(p, "trackRemote")?;
                let start = format!("refs/remotes/{remote}/{branch}");
                // -c refuses to overwrite a local branch created since the list was read.
                vec!["switch".into(), "-c".into(), branch, "--track".into(), "--".into(), start]
            } else {
                vec!["switch".into(), "--no-guess".into(), "--".into(), branch]
            };
        }
        "createBranch" => {
            let name = text(p, "name")?;
            let start = repo.revision(&text(p, "startOid")?)?;
            if flag(p, "switchAfter") {
                args = vec!["switch".into(), "-c".into(), name, start];
            } else {
                args = vec!["branch".into(), name, start];
            }
        }
        "discard" => {
            let plan = if scoped {
                // The confirmed IDs and versions are the complete review. Derive
                // trash vs restore from Git, never from a caller-provided action.
                json!({"source":"index","files":discard_files(repo, &paths(p)?, &s)?})
            } else {
                let id = text(p, "planId")?;
                let plan = repo.cache_read("plan", &id)?;
                if plan["root"] != json!(repo.root)
                    || plan["repoToken"] != s["repoToken"]
                    || text(p, "planDigest")? != digest(serde_json::to_vec(&plan).unwrap())
                {
                    return Err(Error::new("STALE_VERSION", "放弃计划已过期，请重新审查"));
                }
                plan
            };
            let files = plan["files"].as_array().unwrap();
            let restored = scoped && files.iter().filter(|f| f["operation"] == "restore").count() > 1
                && restore_batch(repo, files).is_ok();
            for f in files {
                let path = f["path"].as_str().unwrap();
                if restored && f["operation"] == "restore" {
                    per_file.push(json!({"path":path,"state":"applied"}));
                    continue;
                }
                let disk = match safe_path(&repo.root, path) {
                    Ok(path) => path,
                    Err(error) => {
                        per_file.push(json!({"path":path,"state":"failed","error":error}));
                        continue;
                    }
                };
                let version = if scoped { disk_version(&disk) } else { file_hash(&disk) };
                let hash = match version {
                    Ok(hash) => hash,
                    Err(error) => {
                        per_file.push(json!({"path":path,"state":"failed","error":error}));
                        continue;
                    }
                };
                let result = if hash != f["beforeHash"] {
                    Err(Error::new(
                        "FILE_CHANGED",
                        "此文件在计划确认后继续变化，已保留最新内容",
                    ))
                } else if f["operation"] == "trash" {
                    move_to_trash(&disk)
                } else if plan["source"] == "head" {
                    repo.run(&["restore", "--source=HEAD", "--worktree", "--", path])
                        .map(|_| ())
                } else {
                    repo.run(&["restore", "--worktree", "--", path]).map(|_| ())
                };
                per_file.push(match result {
                    Ok(()) => json!({"path":path,"state":"applied"}),
                    Err(error) => json!({"path":path,"state":"failed","error":error}),
                });
            }
        }
        _ => return Err(Error::new("INVALID_ARGUMENT", "未知 Git 操作")),
    }
    if !args.is_empty() {
        let result = if path_input.is_empty() {
            repo.command(&args, true)
        } else {
            repo.command_with_input(&args, true, &path_input)
        };
        let result = result.and_then(|output| {
            if operation == "push" && !push_confirmed(&output.bytes, args.last().unwrap()) {
                return Err(Error::new("OUTCOME_UNKNOWN", "Git 未返回目标分支的推送结果，请获取远端后核对。"));
            }
            Ok(output)
        });
        if let Err(mut error) = result {
            if operation == "push"
                && matches!(
                    error.code.as_str(),
                    "CONNECTION_FAILED" | "GIT_COMMAND_FAILED" | "IO_ERROR"
                )
                && !error.message.contains("[remote rejected]")
                && !error.message.contains("pre-receive hook declined")
            {
                error.code = "OUTCOME_UNKNOWN".into();
                error.retryable = false;
                error.recovery = vec!["refresh".into()];
                error.message = format!(
                    "推送未能确认远端结果。请先获取并比较远端：{}",
                    error.message
                );
            }
            let effect = if error.code == "OUTCOME_UNKNOWN" {
                "unknown"
            } else {
                let state = match &scope {
                    Some(paths) => repo.read_status(&layout, Some(paths)),
                    None => after_status(),
                };
                match state {
                    Ok(after) if after["repoToken"] != s["repoToken"] => "partial",
                    Ok(_) => "none",
                    Err(_) => "unknown",
                }
            };
            let mut details = error.details.take().unwrap_or_else(|| json!({}));
            details["effect"] = json!(effect);
            error.details = Some(details);
            return Err(error);
        }
    }
    if scoped {
        let failed = per_file.iter().enumerate()
            .filter_map(|(i, f)| (f["state"] == "failed").then_some(i))
            .collect::<Vec<_>>();
        println!("{}", json!({"type":"filesApplied","failed":failed}));
        let _ = std::io::stdout().flush();
    } else if matches!(operation.as_str(), "switch" | "createBranch" | "pull" | "push" | "fetch") {
        println!("{}", json!({"type":"progress","phase":"正在刷新 Git 状态…"}));
        let _ = std::io::stdout().flush();
    }
    let snapshot = after_status().map_err(|mut error|{error.message=format!("Git 操作已执行，但后续状态读取失败，请先刷新核对：{}",error.message);error.details=Some(json!({"effect":if per_file.iter().any(|f|f["state"]=="failed"){"partial"}else{"applied"}}));error})?;
    let mut result = json!({"commitOid":if commit{snapshot["head"]["oid"].clone()}else{Value::Null}});
    result["snapshot"] = snapshot;
    result["perFile"] = Value::Array(per_file);
    Ok(result)
}
fn push_confirmed(output: &[u8], refspec: &str) -> bool {
    String::from_utf8_lossy(output).lines().any(|line| {
        let mut fields = line.split('\t');
        matches!(fields.next(), Some(" " | "*" | "=" | "+")) && fields.next() == Some(refspec)
    })
}

#[test]
fn push_result_must_confirm_the_requested_destination() {
    let target = "refs/heads/work:refs/heads/main";
    assert!(push_confirmed(b"To test\n*\trefs/heads/work:refs/heads/main\t[new branch]\nDone\n", target));
    assert!(push_confirmed(b"=\trefs/heads/work:refs/heads/main\t[up to date]\n", target));
    assert!(!push_confirmed(b"", target));
    assert!(!push_confirmed(b"!\trefs/heads/work:refs/heads/main\t[rejected]\n", target));
    assert!(!push_confirmed(b" \trefs/heads/work:refs/heads/other\tabc..def\n", target));
}

fn valid_ref(repo: &Repo, name: &str) -> Result<()> {
    if name.starts_with('-') || name.contains(':') {
        return Err(Error::new("INVALID_ARGUMENT", "无效分支名"));
    }
    repo.run(&["check-ref-format", "--branch", name])
        .map(|_| ())
        .map_err(|_| Error::new("INVALID_ARGUMENT", "无效分支名"))
}
fn remote(repo: &Repo, p: &Value, key: &str) -> Result<String> {
    let remote = text(p, key)?;
    if remote.starts_with('-') {
        return Err(Error::new("INVALID_ARGUMENT", "远端名称不能以选项前缀开头"));
    }
    if !repo.string(&["remote"])?.lines().any(|r| r == remote) {
        return Err(Error::new("INVALID_ARGUMENT", "请选择已配置远端"));
    }
    Ok(remote)
}
fn clone_repo(repo: &Repo, p: &Value) -> Result<Value> {
    let url = text(p, "url")?;
    let name = text(p, "name")?;
    if url.starts_with('-') || url.contains('\0') || url.starts_with("ext::") {
        return Err(Error::new("INVALID_ARGUMENT", "无效仓库地址"));
    }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err(Error::new("INVALID_ARGUMENT", "目标名称必须为单个目录名"));
    }
    let dest = safe_path(&repo.root, &name)?;
    if dest.exists() {
        return Err(Error::new(
            "INVALID_ARGUMENT",
            "目标目录已存在，请选择新名称；不会覆盖现有内容",
        ));
    }
    let marker = repo.cache.join(format!(
        "clone-{}.json",
        digest(dest.as_os_str().as_encoded_bytes())
    ));
    fs::create_dir_all(&repo.cache)?;
    fs::write(
        &marker,
        serde_json::to_vec(&json!({"path":dest,"createdAt":now()})).unwrap(),
    )?;
    repo.command(
        &["clone".into(), "--progress".into(), "--".into(), url, name],
        true,
    )?;
    let _ = fs::remove_file(marker);
    Ok(json!({"path":dest,"cloned":true}))
}
fn move_to_trash(path: &Path) -> Result<()> {
    let mut context = trash::TrashContext::new();
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        // Finder AppleEvents can wait for minutes after a closed picker. The native
        // file manager still moves the item to Trash without that automation hop.
        context.set_delete_method(DeleteMethod::NsFileManager);
    }
    context
        .delete(path)
        .map_err(|e| Error::new("IO_ERROR", e.to_string()))
}
fn clone_cleanup(repo: &Repo, p: &Value) -> Result<Value> {
    let name = text(p, "name")?;
    let dest = safe_path(&repo.root, &name)?;
    let marker = repo.cache.join(format!(
        "clone-{}.json",
        digest(dest.as_os_str().as_encoded_bytes())
    ));
    if !marker.exists() {
        return Err(Error::new(
            "PERMISSION_DENIED",
            "此目录不属于未完成的克隆任务",
        ));
    }
    if dest.exists() {
        move_to_trash(&dest)?;
    }
    fs::remove_file(marker)?;
    Ok(json!({"trashed":true}))
}
