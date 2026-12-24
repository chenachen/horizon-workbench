use super::*;

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub(super) struct Profile {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) executable: String,
    pub(super) args: Vec<String>,
    pub(super) cwd: String,
    pub(super) env: BTreeMap<String, String>,
}

fn invalid(message: &str) -> HostError {
    err("INVALID_ARGUMENT", message)
}

fn custom_profiles(value: &Value) -> Result<Vec<Profile>> {
    let profiles: Vec<Profile> =
        serde_json::from_value(value.clone()).map_err(|_| invalid("终端配置格式无效"))?;
    if profiles.len() > 64 {
        return Err(invalid("最多保存 64 个自定义终端"));
    }
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    for profile in &profiles {
        if !profile
            .id
            .strip_prefix("custom:")
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
            || !ids.insert(&profile.id)
        {
            return Err(invalid("自定义终端标识无效或重复"));
        }
        if profile.name.trim().is_empty()
            || profile.name.chars().count() > 60
            || profile.name.chars().any(char::is_control)
            || !names.insert(profile.name.trim().to_lowercase())
        {
            return Err(invalid("终端名称不能为空或重复，最多 60 个字符"));
        }
        let path = Path::new(&profile.executable);
        if !path.is_absolute()
            || profile.executable.len() > 4096
            || profile.executable.contains('\0')
        {
            return Err(invalid("请填写终端程序的绝对路径"));
        }
        #[cfg(windows)]
        if !path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
        {
            return Err(invalid("请选择 .exe 终端程序"));
        }
        if profile.cwd.is_empty()
            || profile.cwd.len() > 4096
            || profile.cwd.contains('\0')
            || Path::new(&profile.cwd).components().any(|c| {
                !matches!(
                    c,
                    std::path::Component::Normal(_) | std::path::Component::CurDir
                )
            })
        {
            return Err(invalid(
                "工作目录请填写项目内的相对路径，项目根目录用 . 表示",
            ));
        }
        if profile.args.len() > 128
            || profile
                .args
                .iter()
                .any(|s| s.len() > 8192 || s.contains('\0'))
        {
            return Err(invalid("启动参数过长或包含无效字符"));
        }
        if profile.env.len() > 128
            || profile.env.iter().any(|(k, v)| {
                k.is_empty()
                    || k.len() > 256
                    || k.contains(['=', '\0', '\n', '\r'])
                    || v.len() > 32768
                    || v.contains('\0')
            })
        {
            return Err(invalid("终端环境变量格式无效"));
        }
    }
    Ok(profiles)
}

pub(crate) fn validate_profiles(value: &Value, previous: &Value) -> Result<()> {
    for p in custom_profiles(value)? {
        // An uninstalled program should not prevent editing unrelated profiles.
        let unchanged = previous
            .as_array()
            .into_iter()
            .flatten()
            .any(|old| old["id"] == p.id && old["executable"] == p.executable);
        if !unchanged && (!Path::new(&p.executable).is_file() || executable(&p.executable).is_err())
        {
            return Err(invalid("找不到可执行的终端程序，请检查文件路径"));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn git_bash(git: &str) -> Option<PathBuf> {
    use winreg::{enums::*, RegKey};
    let mut roots = Vec::new();
    for path in [git, "git.exe", "git-bash.exe", "bash.exe"] {
        if let Ok(file) = executable(path) {
            if let Some(shell) = file.ancestors().skip(1).take(3).find_map(bash_in) {
                return Some(shell);
            }
        }
    }
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        if let Ok(key) = RegKey::predef(hive).open_subkey(r"SOFTWARE\GitForWindows") {
            if let Ok(root) = key.get_value::<String, _>("InstallPath") {
                roots.push(root.into());
            }
        }
    }
    for (base, suffix) in [
        ("ProgramFiles", "Git"),
        ("ProgramFiles(x86)", "Git"),
        ("LOCALAPPDATA", r"Programs\Git"),
    ] {
        if let Some(base) = std::env::var_os(base) {
            roots.push(PathBuf::from(base).join(suffix));
        }
    }
    // git-bash.exe opens a separate window. Use Git's console launcher in our PTY.
    roots.into_iter().find_map(|root| bash_in(&root))
}

#[cfg(any(windows, test))]
fn bash_in(root: &Path) -> Option<PathBuf> {
    if !root.is_absolute()
        || !["cmd/git.exe", "bin/git.exe", "mingw64/bin/git.exe"]
            .iter()
            .any(|path| root.join(path).is_file())
    {
        return None;
    }
    ["bin/bash.exe", "usr/bin/bash.exe"]
        .iter()
        .map(|path| root.join(path))
        .find(|path| path.is_file())
}

#[cfg(windows)]
fn distributions() -> Vec<String> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let Ok(lxss) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Lxss")
    else {
        return Vec::new();
    };
    let mut names = lxss
        .enum_keys()
        .flatten()
        .filter_map(|key| {
            lxss.open_subkey(key)
                .ok()?
                .get_value::<String, _>("DistributionName")
                .ok()
        })
        .filter(|name| !name.is_empty() && !name.chars().any(char::is_control))
        .collect::<Vec<_>>();
    names.sort();
    names.dedup();
    names
}

#[cfg(any(windows, test))]
fn wsl_profile(program: &Path, name: &str) -> Profile {
    Profile {
        id: format!("wsl:{name}"),
        name: format!("{name} (WSL)"),
        executable: program.to_string_lossy().into_owned(),
        args: vec!["--distribution".into(), name.into()],
        cwd: ".".into(),
        env: BTreeMap::new(),
    }
}

#[cfg(any(unix, test))]
fn unix_profiles(
    login: Option<PathBuf>,
    selected: Option<&str>,
    lookup: impl Fn(&str) -> Option<PathBuf>,
) -> Vec<Profile> {
    let mut profiles = Vec::new();
    let mut names = [
        "zsh", "bash", "fish", "sh", "ksh", "tcsh", "dash", "pwsh", "nu",
    ];
    let preferred = login
        .as_deref()
        .and_then(Path::file_name)
        .and_then(|s| s.to_str());
    names.sort_by_key(|name| Some(*name) != preferred);
    for name in names {
        if selected.is_some_and(|key| !key.is_empty() && key != name) {
            continue;
        }
        let from_login = login
            .as_ref()
            .filter(|p| Some(name) == preferred && p.is_absolute())
            .and_then(|p| lookup(p.to_str()?));
        let Some(program) = from_login
            .or_else(|| lookup(name))
            .filter(|p| p.is_absolute())
        else {
            continue;
        };
        let args = match name {
            "pwsh" => vec!["-NoLogo".into()],
            "nu" => vec![],
            _ => vec!["-l".into()],
        };
        profiles.push(Profile {
            id: name.into(),
            name: name.into(),
            executable: program.to_string_lossy().into_owned(),
            args,
            cwd: ".".into(),
            env: BTreeMap::new(),
        });
        if selected.is_some() {
            break;
        }
    }
    profiles
}

pub(super) fn list(settings: &Value) -> Result<Vec<Profile>> {
    profiles_for(settings, None)
}

// Listing needs all shells. A launch only needs the selected shell, or the
// first available one in the same order. Keep discovery fresh on each launch.
fn profiles_for(settings: &Value, selected: Option<&str>) -> Result<Vec<Profile>> {
    let mut profiles = Vec::new();
    #[cfg(windows)]
    for (id, name) in [
        ("powershell", "Windows PowerShell"),
        ("cmd", "命令提示符"),
        ("pwsh", "PowerShell 7"),
    ] {
        if selected.is_some_and(|key| !key.is_empty() && key != id) {
            continue;
        }
        if let Ok(path) = executable(&format!("{id}.exe")) {
            if path.is_absolute() {
                profiles.push(Profile {
                    id: id.into(),
                    name: name.into(),
                    executable: path.to_string_lossy().into_owned(),
                    args: vec![if id == "cmd" {
                        "/Q".into()
                    } else {
                        "-NoLogo".into()
                    }],
                    cwd: ".".into(),
                    env: BTreeMap::new(),
                });
                if selected.is_some() {
                    break;
                }
            }
        }
    }
    #[cfg(unix)]
    profiles.extend(unix_profiles(
        std::env::var_os("SHELL").map(PathBuf::from),
        selected,
        |name| executable(name).ok(),
    ));
    #[cfg(windows)]
    if selected.is_none() || (profiles.is_empty() && matches!(selected, Some("" | "git-bash"))) {
        if let Some(path) = git_bash(settings["git.path"].as_str().unwrap_or("git")) {
            profiles.push(Profile {
                id: "git-bash".into(),
                name: "Git Bash".into(),
                executable: path.to_string_lossy().into_owned(),
                args: vec!["--login".into(), "-i".into()],
                cwd: ".".into(),
                env: BTreeMap::from([("CHERE_INVOKING".into(), "1".into())]),
            });
        }
    }
    #[cfg(windows)]
    if selected.is_none() || (profiles.is_empty() && selected.is_some_and(|id| id.is_empty() || id.starts_with("wsl:"))) {
        if let Some(root) = std::env::var_os("SystemRoot") {
            let program = PathBuf::from(root).join("System32/wsl.exe");
            if program.is_file() {
                profiles.extend(
                    distributions()
                        .iter()
                        .map(|name| wsl_profile(&program, name)),
                );
            }
        }
    }
    profiles.extend(custom_profiles(&settings["terminal.profiles"])?);
    Ok(profiles)
}

pub(super) fn describe(settings: &Value) -> Result<Value> {
    let profiles = list(settings)?;
    Ok(json!({
        "items": profiles.iter().map(|p| &p.id).collect::<Vec<_>>(),
        "profiles": profiles.iter().map(|p| json!({
            "id": p.id, "name": p.name, "cwd": p.cwd, "available": executable(&p.executable).is_ok()
        })).collect::<Vec<_>>()
    }))
}

pub(super) fn resolve(settings: &Value, root: &Path, params: &Value) -> Result<(String, Resolved)> {
    let selected = params["shellRef"]
        .as_str()
        .or_else(|| settings["terminal.defaultProfile"].as_str())
        .unwrap_or("");
    let selected = match selected {
        "powershell.exe" => "powershell",
        "cmd.exe" => "cmd",
        "pwsh.exe" => "pwsh",
        "zsh" if cfg!(windows) => "powershell",
        other => other,
    };
    let profile = profiles_for(settings, Some(selected))?
        .into_iter()
        .find(|p| selected.is_empty() || p.id == selected)
        .ok_or_else(|| invalid("所选终端不可用，请重新选择终端配置"))?;
    let cwd = params["cwd"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&profile.cwd);
    let directory = terminal_directory(root, cwd)?;
    let program = executable(&profile.executable)?;
    let mut args = profile.args;
    if profile.id.starts_with("wsl:") {
        args.extend(["--cd".into(), directory.to_string_lossy().into_owned()]);
    }
    let step = LaunchStep {
        step_id: "shell".into(),
        title: if profile.id == "powershell" {
            "PowerShell".into()
        } else {
            profile.name
        },
        depends_on: vec![],
        command: LaunchCommand::Exec {
            executable: profile.executable,
            args: args.clone(),
        },
        cwd: cwd.into(),
        env: profile.env,
        secret_refs: BTreeMap::new(),
        mode: "pty".into(),
        lifecycle: "service".into(),
        ready: Ready::ProcessStarted,
        on_ready: None,
    };
    Ok((
        profile.id,
        Resolved {
            step,
            executable: program,
            args,
            cwd: directory,
        },
    ))
}

// Reuse the same project-aware profile as terminal_create, but run one command
// to completion. An idle interactive shell would hide the child's exit status.
pub(super) fn resolve_command(settings: &Value, root: &Path, mut step: LaunchStep) -> Result<Resolved> {
    let (id, mut terminal) = resolve(settings, root, &json!({"cwd":step.cwd}))?;
    let LaunchCommand::Exec { executable: program, args } = &step.command else {
        return Err(invalid("显式 Shell 脚本请使用直接运行"));
    };
    let shell = terminal.executable.file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
    let flags = &mut terminal.args;
    if program.is_empty() || program.starts_with('-') || program.contains('\0') {
        return Err(invalid("请填写有效的可执行程序"));
    }
    match shell.as_str() {
        "powershell" | "pwsh" | "cmd" => {
            let path = executable(program)?;
            let batch = path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
            let path = path.to_string_lossy();
            let tokens = std::iter::once(path.as_ref()).chain(args.iter().map(String::as_str));
            // cmd expands % even inside quotes. PowerShell also passes batch
            // arguments through cmd.exe and treats smart quotes as delimiters.
            if tokens.clone().any(|s| s.contains(['\0', '\r', '\n', '"'])
                || (shell != "cmd" && s.contains(['‘', '’', '‚', '‛']))
                || ((batch || shell == "cmd") && s.contains('%'))
                || (batch && shell != "cmd" && s.contains(['&', '|', '<', '>', '^', '!', '(', ')']))) {
                return Err(invalid("默认终端无法安全传递这些参数，请改用直接运行"));
            }
            if shell == "cmd" {
                flags.extend(["/d", "/v:off", "/s", "/c"].map(String::from));
                flags.extend(tokens.map(String::from));
            } else {
                flags.retain(|s| !s.eq_ignore_ascii_case("-NoExit"));
                let command = tokens.map(|s| format!("'{}'", s.replace('\'', "''")))
                    .collect::<Vec<_>>().join(" ");
                flags.extend(["-Command".into(), format!("& {command}; if (!$? -and !$LASTEXITCODE) {{ exit 1 }}; exit $LASTEXITCODE")]);
            }
        }
        "wsl" if id.starts_with("wsl:") => {
            flags.extend(["--exec".into(), program.clone()]);
            flags.extend_from_slice(args);
        }
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "fish" => {
            // Pass each token separately, including package.json script names.
            // Login initialization is useful, but -i would enable job control.
            flags.retain(|s| s != "-i" && s != "--interactive");
            if shell == "fish" {
                flags.extend(["-c".into(), "exec $argv".into()]);
            } else {
                flags.extend(["-c".into(), "exec \"$@\"".into(), "horizon".into()]);
            }
            #[cfg(unix)]
            flags.push(executable(program)?.to_string_lossy().into_owned());
            #[cfg(windows)]
            flags.push(program.clone());
            flags.extend_from_slice(args);
        }
        _ => return Err(invalid("所选默认终端不支持自动执行命令，请更换终端或改用直接运行")),
    }
    let mut env = terminal.step.env;
    #[cfg(windows)]
    env.retain(|name, _| !step.env.keys().chain(step.secret_refs.keys()).any(|k| k.eq_ignore_ascii_case(name)));
    env.append(&mut step.env);
    step.env = env;
    terminal.step = step;
    Ok(terminal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_git_requires_both_git_and_bash() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("tools 便携版").join("arbitrary-name");
        fs::create_dir_all(root.join("usr/bin")).unwrap();
        fs::create_dir_all(root.join("cmd")).unwrap();
        fs::write(root.join("usr/bin/bash.exe"), []).unwrap();
        assert!(bash_in(&root).is_none());
        fs::write(root.join("cmd/git.exe"), []).unwrap();
        assert_eq!(bash_in(&root), Some(root.join("usr/bin/bash.exe")));
        fs::create_dir_all(root.join("bin")).unwrap();
        fs::write(root.join("bin/bash.exe"), []).unwrap();
        assert_eq!(bash_in(&root), Some(root.join("bin/bash.exe")));
        #[cfg(windows)]
        assert_eq!(
            git_bash(root.join("cmd/git.exe").to_str().unwrap()),
            Some(root.join("bin/bash.exe"))
        );
    }

    #[test]
    fn unix_shells_prefer_login_and_skip_missing_candidates() {
        let tmp = tempfile::tempdir().unwrap();
        let shell = tmp.path().join("Homebrew/bin/fish");
        let known = |name: &str| match name {
            "bash" | "sh" => Some(tmp.path().join(name)),
            _ if Path::new(name) == shell => Some(shell.clone()),
            _ => None,
        };
        let profiles = unix_profiles(Some(shell.clone()), None, known);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["fish", "bash", "sh"]
        );
        assert_eq!(profiles[0].executable, shell.to_string_lossy());
        assert_eq!(
            unix_profiles(Some(tmp.path().join("missing")), None, known)[0].id,
            "bash"
        );
        assert!(unix_profiles(None, None, |_| None).is_empty());
        let auto = unix_profiles(Some(shell.clone()), Some(""), |path| {
            assert_eq!(Path::new(path), shell);
            known(path)
        });
        assert_eq!(auto.len(), 1);
        let selected = unix_profiles(Some(shell.clone()), Some("sh"), |name| {
            assert_eq!(name, "sh");
            known(name)
        });
        assert_eq!(selected[0].id, "sh");
    }

    #[test]
    fn distro_is_a_single_argument() {
        let profile = wsl_profile(Path::new("wsl.exe"), "Team Linux 24");
        assert_eq!(profile.id, "wsl:Team Linux 24");
        assert_eq!(profile.args, ["--distribution", "Team Linux 24"]);
    }

    #[test]
    fn custom_profile_preserves_arguments_and_directory_override() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("nested")).unwrap();
        let mut config = crate::settings::defaults();
        let id = format!("custom:{}", uuid::Uuid::new_v4());
        let profile = json!({"id":id,"name":"test","executable":std::env::current_exe().unwrap(),
            "args":["--arg","value with spaces"], "env":{"CUSTOM":"local-only"}, "cwd":"nested"});
        config["terminal.profiles"] = json!([profile]);
        config["terminal.defaultProfile"] = json!(id);
        validate_profiles(&config["terminal.profiles"], &Value::Null).unwrap();
        let (_, launch) = resolve(&config, dir.path(), &json!({})).unwrap();
        assert_eq!(launch.args, ["--arg", "value with spaces"]);
        assert_eq!(launch.step.env["CUSTOM"], "local-only");
        assert_eq!(launch.cwd.file_name().unwrap(), "nested");
        let (_, manual) = resolve(&config, dir.path(), &json!({"shellRef":id,"cwd":"."})).unwrap();
        assert_eq!(manual.cwd, terminal_directory(dir.path(), ".").unwrap());
        assert!(resolve(&config, dir.path(), &json!({"cwd":".."})).is_err());
        assert!(resolve(&config, dir.path(), &json!({"shellRef":"missing"})).is_err());
        assert!(!describe(&config)
            .unwrap()
            .to_string()
            .contains("local-only"));
        let mut bad = profile.clone();
        bad["executable"] = json!(dir.path().join("missing.exe"));
        assert!(validate_profiles(&json!([bad]), &Value::Null).is_err());
        assert!(validate_profiles(&json!([profile, profile]), &Value::Null).is_err());
        bad["cwd"] = json!("../other");
        assert!(custom_profiles(&json!([bad])).is_err());
    }
}
