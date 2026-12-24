//! Read-only worktree/index previews. Never issue a diff ID or publish a
//! repository snapshot for a speculative read.
use super::{
    files_by_path, paths, safe_path, untracked_patch, Error, Output, Repo, Result, PAGE_BYTES,
};
use serde_json::{json, Value};
use std::{collections::HashMap, fs, thread};

pub(super) fn read(
    repo: &Repo,
    paths: &[String],
    args: &[String],
) -> Result<(Value, Result<Output>)> {
    // All three commands are read-only. Check the repository root before
    // returning anything, including when a project is a linked worktree.
    thread::scope(|scope| {
        let layout = scope.spawn(|| repo.layout());
        let status = scope.spawn(|| repo.status_output(Some(paths)));
        let patch = repo.command(args, false);
        let failed = |_| Error::new("IO_ERROR", "读取文件状态失败");
        let layout = layout.join().map_err(failed)??;
        let status = status.join().map_err(failed)??;
        Ok((repo.parse_status(&layout, Some(paths), status)?, patch))
    })
}

pub(super) fn batch(repo: &Repo, p: &Value) -> Result<Value> {
    let paths = paths(p)?;
    if paths.len() > 16 || paths.iter().map(String::len).sum::<usize>() > 16 * 1024 {
        return Err(Error::new("RESOURCE_LIMIT", "预览文件过多"));
    }
    let mut args = [
        "--no-optional-locks",
        "-c",
        "diff.suppressBlankEmpty=false",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--submodule=short",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=2147483647",
    ]
    .map(String::from)
    .to_vec();
    let disk = match p["base"].as_str() {
        Some("indexToWorktree") => true,
        Some("headToIndex") => {
            args.push("--cached".into());
            false
        }
        _ => return Err(Error::new("INVALID_ARGUMENT", "预览只支持暂存区和工作区")),
    };
    for path in &paths {
        let file = safe_path(&repo.root, path)?;
        if file.is_dir() {
            return Err(Error::new("INVALID_ARGUMENT", "不预读目录"));
        }
    }
    args.push("--".into());
    args.extend_from_slice(&paths);
    let (snapshot, output) = read(repo, &paths, &args)?;
    let output = output?;
    if output.truncated || snapshot["truncated"] == true {
        return Ok(json!({"items":[]}));
    }
    let text = String::from_utf8_lossy(&output.bytes);
    // Only accept an exact, unquoted path pair. Git quotes control characters
    // and ambiguous paths, which fall back to the normal one-file request.
    let mut sections = HashMap::new();
    let mut rest = text.as_ref();
    while !rest.is_empty() {
        let end = rest.find("\ndiff ").map_or(rest.len(), |at| at + 1);
        let (section, next) = rest.split_at(end);
        if let Some((header, _)) = section.split_once('\n') {
            if section.len() <= PAGE_BYTES && section.contains("\n@@ ") {
                sections.insert(header, section);
            }
        }
        rest = next;
    }
    let files = files_by_path(&snapshot);
    let mut items = Vec::new();
    let mut remaining = 512 * 1024;
    for path in &paths {
        let Some(file) = files.get(path.as_str()) else {
            continue;
        };
        let patch = match file["kind"].as_str() {
            Some("ordinary") => {
                let header = format!("diff --git a/{path} b/{path}");
                let Some(section) = sections.get(header.as_str()) else {
                    continue;
                };
                section.to_string()
            }
            Some("untracked") if disk => {
                let file = safe_path(&repo.root, path)?;
                let meta = fs::symlink_metadata(file)?;
                if !meta.is_file() || meta.len() > PAGE_BYTES as u64 {
                    continue;
                }
                let output = untracked_patch(repo, path)?;
                let patch = String::from_utf8_lossy(&output.bytes);
                if output.truncated || !patch.contains("\n@@ ") {
                    continue;
                }
                patch.into_owned()
            }
            _ => continue,
        };
        if patch.len() > PAGE_BYTES || patch.len() > remaining {
            continue;
        }
        remaining -= patch.len();
        items.push(json!({"path":path, "fileToken":file["fileToken"], "patch":patch}));
    }
    Ok(json!({"items":items}))
}
