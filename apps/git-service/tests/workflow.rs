use horizon_git::{dispatch, Request};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};
use tempfile::TempDir;
fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(root)
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().into()
}
fn repo() -> TempDir {
    let d = TempDir::new().unwrap();
    git(d.path(), &["init", "-b", "main"]);
    git(d.path(), &["config", "user.name", "Horizon Test"]);
    // Preserve the fixture bytes, including tests with deliberate CRLF content.
    git(d.path(), &["config", "core.autocrlf", "false"]);
    git(
        d.path(),
        &["config", "user.email", "horizon-test@example.invalid"],
    );
    d
}
fn call(root: &Path, method: &str, params: Value) -> Result<Value, horizon_git::Error> {
    dispatch(Request {
        method: method.into(),
        root: root.into(),
        cache_dir: root.parent().unwrap().join(format!(
            "cache-{}",
            root.file_name().unwrap().to_string_lossy()
        )),
        params,
        git_path: None,
    })
}
fn status(root: &Path) -> Value {
    call(root, "git_status", json!({})).unwrap()
}
fn mutate(root: &Path, mut p: Value) -> Result<Value, horizon_git::Error> {
    p["expectedRepoToken"] = status(root)["repoToken"].clone();
    call(root, "git_mutate", p)
}
fn selected(snapshot: &Value, operation: &str, paths: &[&str]) -> Value {
    let tokens: Vec<_> = paths.iter().map(|path| {
        snapshot["files"].as_array().unwrap().iter().find(|f| f["path"] == *path)
            .unwrap()["fileToken"].as_str().unwrap()
    }).collect();
    json!({"operation":operation,"paths":paths,"expectedRepoToken":snapshot["repoToken"],"expectedFileTokens":tokens})
}

#[test]
fn selected_writes_ignore_unrelated_changes_and_keep_the_index_version() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "base"]);
    fs::write(r.join("a"), "B").unwrap();
    let stage = selected(&status(r), "stage", &["a"]);
    fs::write(r.join("unrelated"), "new").unwrap();
    let staged = call(r, "git_mutate", stage).unwrap();
    assert_eq!(staged["snapshot"]["files"].as_array().unwrap().len(), 2);
    assert_eq!(git(r, &["show", ":a"]), "B");
    fs::write(r.join("a"), "C").unwrap();
    let discard = selected(&status(r), "discard", &["a"]);
    git(r, &["add", "unrelated"]);
    let restored = call(r, "git_mutate", discard).unwrap();
    assert_eq!(restored["perFile"][0]["state"], "applied");
    assert_eq!(fs::read_to_string(r.join("a")).unwrap(), "B");
    let unstage = selected(&restored["snapshot"], "unstage", &["a"]);
    fs::write(r.join("unrelated"), "edited").unwrap();
    let result = call(r, "git_mutate", unstage).unwrap();
    assert_eq!(git(r, &["show", ":a"]), "A");
    assert_eq!(git(r, &["show", ":unrelated"]), "new");
    assert_eq!(result["snapshot"]["repoToken"], status(r)["repoToken"]);
}

#[test]
fn selected_batch_restores_only_literal_index_paths_and_unstages_renames() {
    let d = repo();
    let r = d.path();
    let names = ["a[1]", "a1", "to remove", "old"];
    for name in names {
        fs::write(r.join(name), name).unwrap();
    }
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "base"]);
    fs::write(r.join("a[1]"), "staged").unwrap();
    git(r, &["add", "--", "a[1]"]);
    fs::write(r.join("a[1]"), "working").unwrap();
    fs::write(r.join("a1"), "keep").unwrap();
    fs::remove_file(r.join("to remove")).unwrap();
    let request = selected(&status(r), "discard", &["a[1]", "to remove"]);
    let result = call(r, "git_mutate", request).unwrap();
    assert_eq!(result["perFile"].as_array().unwrap().len(), 2);
    assert!(result["perFile"].as_array().unwrap().iter().all(|f| f["state"] == "applied"));
    assert_eq!(fs::read_to_string(r.join("a[1]")).unwrap(), "staged");
    assert_eq!(fs::read_to_string(r.join("to remove")).unwrap(), "to remove");
    assert_eq!(fs::read_to_string(r.join("a1")).unwrap(), "keep");
    git(r, &["mv", "old", "renamed"]);
    let request = selected(&status(r), "unstage", &["renamed"]);
    fs::write(r.join("a1"), "other edit").unwrap();
    call(r, "git_mutate", request).unwrap();
    assert_eq!(git(r, &["diff", "--cached", "--name-only"]), "a[1]");
    assert!(r.join("renamed").is_file());
}

#[test]
fn reviewed_files_require_matching_content_index_and_exact_selection() {
    let d = repo();
    let r = d.path();
    for name in ["a", "b"] {
        fs::write(r.join(name), "base").unwrap();
    }
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "base"]);
    for name in ["a", "b"] {
        fs::write(r.join(name), "edit").unwrap();
    }
    let s = status(r);
    let mut swapped = selected(&s, "discard", &["a", "b"]);
    swapped["paths"] = json!(["b","a"]);
    assert_eq!(call(r, "git_mutate", swapped).unwrap_err().code, "STALE_VERSION");
    let mut missing = selected(&s, "stage", &["a"]);
    missing["paths"] = json!(["a","b"]);
    assert_eq!(call(r, "git_mutate", missing).unwrap_err().code, "INVALID_ARGUMENT");
    fs::write(r.join("b"), "late").unwrap();
    for op in ["discard", "stage"] {
        let err = call(r, "git_mutate", selected(&s, op, &["a","b"])).unwrap_err();
        assert_eq!(err.code, "STALE_VERSION");
    }
    assert_eq!(fs::read_to_string(r.join("a")).unwrap(), "edit");
    assert_eq!(git(r, &["diff", "--cached", "--name-only"]), "");
    git(r, &["add","b"]);
    fs::write(r.join("b"), "working").unwrap();
    let s = status(r);
    fs::write(r.join("b"), "other index").unwrap();
    git(r, &["add","b"]);
    fs::write(r.join("b"), "working").unwrap();
    for op in ["discard", "unstage"] {
        let err = call(r, "git_mutate", selected(&s, op, &["b"])).unwrap_err();
        assert_eq!(err.code, "STALE_VERSION");
    }
    assert_eq!(git(r, &["show", ":b"]), "other index");
    assert_eq!(fs::read_to_string(r.join("b")).unwrap(), "working");
}

#[test]
fn a_newly_tracked_file_cannot_be_trashed_by_a_stale_confirmation() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("new file"), "first").unwrap();
    let s = status(r);
    fs::write(r.join("new file"), "later").unwrap();
    assert_eq!(call(r, "git_mutate", selected(&s, "discard", &["new file"])).unwrap_err().code, "STALE_VERSION");
    let s = status(r);
    call(r, "git_mutate", selected(&s, "stage", &["new file"])).unwrap();
    assert_eq!(call(r, "git_mutate", selected(&s, "discard", &["new file"])).unwrap_err().code, "STALE_VERSION");
    assert_eq!(fs::read_to_string(r.join("new file")).unwrap(), "later");
}
#[test]
fn previews_and_file_scoped_diffs_preserve_sides_and_reject_stale_versions() {
    let dir = repo();
    let root = dir.path();
    let name = "nested/有 空格.txt";
    fs::create_dir(root.join("nested")).unwrap();
    fs::write(root.join(name), "base\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    fs::write(root.join(name), "staged\n").unwrap();
    git(root, &["add", "."]);
    fs::write(root.join(name), "disk\ndiff --git a/file b/file\n").unwrap();
    fs::write(root.join("new"), "new file\n").unwrap();
    fs::write(root.join("binary"), [0, 1, 2]).unwrap();
    fs::write(root.join("big"), "a".repeat(160_000)).unwrap();
    let before = status(root);
    let token = |path: &str| before["files"].as_array().unwrap().iter()
        .find(|item| item["path"] == path).unwrap()["fileToken"].clone();
    for base in ["indexToWorktree", "headToIndex"] {
        let preview = call(root, "git_diff_previews", json!({
            "paths":["new", name, "binary", "big"], "base":base
        })).unwrap();
        let items = preview["items"].as_array().unwrap();
        assert_eq!(items.len(), if base == "headToIndex" { 1 } else { 2 });
        for item in items {
            let path = item["path"].as_str().unwrap();
            assert!(item.get("diffId").is_none());
            assert_eq!(item["fileToken"], token(path));
            let mut params = json!({"path":path, "base":base, "fullContext":true,
                "expectedRepoToken":before["repoToken"]});
            let regular = call(root, "git_diff", params.clone()).unwrap();
            assert_eq!(item["patch"], regular["patch"]);
            params["expectedFileToken"] = token(path);
            let fast = call(root, "git_diff", params).unwrap();
            assert_eq!(fast["patch"], regular["patch"]);
            assert_eq!(fast["fileToken"], token(path));
        }
    }
    fs::write(root.join("new"), "unrelated\n").unwrap();
    let mut params = json!({"path":name, "base":"indexToWorktree", "fullContext":true,
        "expectedRepoToken":before["repoToken"], "expectedFileToken":token(name)});
    assert!(call(root, "git_diff", params.clone()).is_ok());
    params["fullContext"] = json!(false);
    assert_eq!(call(root, "git_diff", params.clone()).unwrap_err().code, "STALE_VERSION");
    params["fullContext"] = json!(true);
    fs::write(root.join(name), "changed\n").unwrap();
    assert_eq!(call(root, "git_diff", params).unwrap_err().code, "STALE_VERSION");
    for paths in [vec!["../escape"], vec!["new"; 17]] {
        assert!(call(root, "git_diff_previews", json!({"base":"indexToWorktree", "paths":paths})).is_err());
    }
}

#[test]
fn nested_diff_uses_git_paths_and_rejects_an_outdated_snapshot() {
    let d = repo();
    let r = d.path();
    fs::create_dir(r.join("src")).unwrap();
    let path = Path::new("src").join("new file.ts");
    fs::write(r.join(&path), "one\n").unwrap();
    fs::write(r.join("other.ts"), "two\n").unwrap();
    let snapshot = status(r);
    let params = json!({
        "path": path, "base": "indexToWorktree", "fullContext": true,
        "expectedRepoToken": snapshot["repoToken"]
    });
    let diff = call(r, "git_diff", params.clone()).unwrap();
    assert!(diff["patch"].as_str().unwrap().contains("+one"));
    assert_eq!(diff["repoToken"], snapshot["repoToken"]);

    fs::write(r.join("other.ts"), "new\n").unwrap();
    assert_eq!(call(r, "git_diff", params).unwrap_err().code, "STALE_VERSION");
}

#[test]
fn long_index_selections_keep_literal_scope_and_roundtrip_snapshots() {
    let d = repo();
    let r = d.path();
    let dir = Path::new("src").join("nested space");
    fs::create_dir_all(r.join(&dir)).unwrap();
    let files = (0..270)
        .map(|i| dir.join(format!("item[{i}] {}.txt", "x".repeat(105))))
        .collect::<Vec<_>>();
    for path in &files {
        fs::write(r.join(path), "first").unwrap();
    }
    let other = dir.join(format!("item0 {}.txt", "x".repeat(105)));
    fs::write(r.join(&other), "keep out of index").unwrap();
    let stage = json!({"operation":"stage","paths":files});
    let unstage = json!({"operation":"unstage","paths":files});
    let first = mutate(r, stage.clone()).unwrap();
    assert_eq!(first["snapshot"]["repoToken"], status(r)["repoToken"]);
    assert_eq!(git(r, &["ls-files"]).lines().count(), files.len());
    assert_eq!(mutate(r, unstage.clone()).unwrap()["snapshot"]["head"]["state"], "unborn");
    assert!(git(r, &["ls-files"]).is_empty());
    mutate(r, stage.clone()).unwrap();
    mutate(r, json!({"operation":"commit","paths":files,"message":"initial"})).unwrap();
    fs::remove_file(r.join(&files[0])).unwrap();
    fs::write(r.join(&files[1]), "edited").unwrap();
    git(r, &["add", "--", other.to_str().unwrap()]);
    let staged = mutate(r, stage).unwrap();
    assert_eq!(staged["snapshot"]["files"].as_array().unwrap().len(), 3);
    let last = mutate(r, unstage).unwrap();
    assert_eq!(last["snapshot"]["repoToken"], status(r)["repoToken"]);
    assert_eq!(
        git(r, &["diff", "--cached", "--name-only"]),
        other.to_str().unwrap().replace('\\', "/")
    );
    assert!(!r.join(&files[0]).exists());
    assert_eq!(fs::read_to_string(r.join(&files[1])).unwrap(), "edited");
}

#[test]
fn malformed_index_selections_fail_before_writing() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "one").unwrap();
    fs::write(r.join("b"), "two").unwrap();
    for paths in [json!(["a", ""]), json!(["a\0b"]), json!([])] {
        let error = mutate(r, json!({"operation":"stage","paths":paths})).unwrap_err();
        assert_eq!(error.code, "INVALID_ARGUMENT");
    }
    assert!(git(r, &["ls-files"]).is_empty());
}

#[test]
fn staged_and_disk_are_separate_and_commit_uses_only_index() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("file.txt"), "A\n").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "A"]);
    fs::write(r.join("file.txt"), "B\n").unwrap();
    git(r, &["add", "."]);
    fs::write(r.join("file.txt"), "C\n").unwrap();
    let s = status(r);
    assert_eq!(s["files"][0]["index"], "M");
    assert_eq!(s["files"][0]["worktree"], "M");
    let staged = call(
        r,
        "git_diff",
        json!({"path":"file.txt","base":"headToIndex"}),
    )
    .unwrap();
    assert!(staged["patch"].as_str().unwrap().contains("+B"));
    assert!(!staged["patch"].as_str().unwrap().contains("+C"));
    let disk = call(
        r,
        "git_diff",
        json!({"path":"file.txt","base":"indexToWorktree"}),
    )
    .unwrap();
    assert!(disk["patch"].as_str().unwrap().contains("-B\n+C"));
    mutate(
        r,
        json!({"operation":"commit","message":"B only","paths":["file.txt"]}),
    )
    .unwrap();
    assert_eq!(git(r, &["show", "HEAD:file.txt"]), "B");
    assert_eq!(fs::read_to_string(r.join("file.txt")).unwrap(), "C\n");
}
#[test]
fn optional_branches_share_the_status_token_and_observe_ref_only_changes() {
    let d = repo();
    let r = d.path();
    git(r, &["commit", "--allow-empty", "-m", "initial"]);
    fs::write(r.join("untracked"), "old").unwrap();
    let plain = status(r);
    assert!(plain.get("branches").is_none());
    let query = || call(r, "git_status", json!({"includeBranches":true})).unwrap();
    let first = query();
    assert_eq!(first["repoToken"], first["branches"]["repoToken"]);
    assert_eq!(first["branches"]["items"].as_array().unwrap().len(), 1);
    git(r, &["branch", "review"]);
    let next = query();
    assert_eq!(next["repoToken"], first["repoToken"]);
    assert_eq!(next["branches"], call(r, "git_branches", json!({})).unwrap());
    assert!(next["branches"]["items"].as_array().unwrap().iter().any(|b| b["name"] == "review"));
    fs::write(r.join("untracked"), "new").unwrap();
    let error = call(r, "git_mutate", json!({"expectedRepoToken":next["repoToken"],"operation":"stage","paths":["untracked"]})).unwrap_err();
    assert_eq!(error.code, "STALE_VERSION");
}

#[test]
fn history_with_dirty_worktree_keeps_commit_cursor_and_rejects_a_nested_root() {
    let d = repo();
    let r = d.path();
    git(r, &["commit", "--allow-empty", "-m", "first"]);
    git(r, &["commit", "--allow-empty", "-m", "second"]);
    let first = call(r, "git_history", json!({"limit":1})).unwrap();
    let cursor = first["nextCursor"].as_str().unwrap();
    fs::write(r.join("untracked"), "worktree change").unwrap();
    let next = call(r, "git_history", json!({"limit":1,"cursor":cursor})).unwrap();
    assert_eq!(next["items"][0]["subject"], "first");
    assert_eq!(next["shallow"], false);
    assert!(next["nextCursor"].is_null());
    let nested = r.join("nested");
    fs::create_dir(&nested).unwrap();
    let err = call(&nested, "git_history", json!({})).unwrap_err();
    assert_eq!(err.code, "NOT_FOUND");
}

#[test]
fn unborn_unstage_preserves_disk_even_if_disk_changed() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("中文 空格.txt"), "B").unwrap();
    mutate(r, json!({"operation":"stage","paths":["中文 空格.txt"]})).unwrap();
    fs::write(r.join("中文 空格.txt"), "C").unwrap();
    mutate(r, json!({"operation":"unstage","paths":["中文 空格.txt"]})).unwrap();
    assert_eq!(status(r)["files"][0]["kind"], "untracked");
    assert_eq!(fs::read_to_string(r.join("中文 空格.txt")).unwrap(), "C");
}
#[test]
fn stale_snapshot_and_unreviewed_commit_refused() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A").unwrap();
    let s = status(r);
    fs::write(r.join("a"), "B").unwrap();
    let e = call(
        r,
        "git_mutate",
        json!({"operation":"stage","paths":["a"],"expectedRepoToken":s["repoToken"]}),
    )
    .unwrap_err();
    assert_eq!(e.code, "STALE_VERSION");
    git(r, &["add", "."]);
    fs::write(r.join("b"), "B").unwrap();
    git(r, &["add", "."]);
    assert_eq!(
        mutate(
            r,
            json!({"operation":"commit","message":"bad","paths":["a"]})
        )
        .unwrap_err()
        .code,
        "STALE_VERSION"
    );
}
#[test]
fn hook_failure_preserves_index() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A").unwrap();
    git(r, &["add", "."]);
    let hook = r.join(".git/hooks/pre-commit");
    fs::write(&hook, "#!/bin/sh\necho rejected\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(mutate(
        r,
        json!({"operation":"commit","message":"keep draft","paths":["a"]})
    )
    .unwrap_err()
    .message
    .contains("rejected"));
    assert_eq!(status(r)["files"][0]["index"], "A");
    assert_eq!(status(r)["head"]["state"], "unborn");
}
#[test]
fn discard_restores_index_and_rejects_old_plan() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "A"]);
    fs::write(r.join("a"), "B").unwrap();
    git(r, &["add", "."]);
    fs::write(r.join("a"), "C").unwrap();
    let p = call(
        r,
        "git_discard_plan",
        json!({"source":"index","paths":["a"]}),
    )
    .unwrap();
    mutate(
        r,
        json!({"operation":"discard","planId":p["planId"],"planDigest":p["digest"]}),
    )
    .unwrap();
    assert_eq!(fs::read_to_string(r.join("a")).unwrap(), "B");
    assert_eq!(git(r, &["show", ":a"]), "B");
    fs::write(r.join("a"), "D").unwrap();
    assert_eq!(
        mutate(
            r,
            json!({"operation":"discard","planId":p["planId"],"planDigest":p["digest"]})
        )
        .unwrap_err()
        .code,
        "STALE_VERSION"
    );
}
#[cfg(target_os = "macos")]
#[test]
fn untracked_discard_uses_native_trash_without_finder() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("tracked"), "retained").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "baseline"]);
    let name = format!("horizon-trash-regression-{}.txt", std::process::id());
    fs::write(r.join(&name), "synthetic recoverable trash fixture").unwrap();
    let plan = call(
        r,
        "git_discard_plan",
        json!({"source":"index","paths":[name]}),
    )
    .unwrap();
    let result = mutate(
        r,
        json!({"operation":"discard","planId":plan["planId"],"planDigest":plan["digest"]}),
    )
    .unwrap();
    assert_eq!(result["perFile"][0]["state"], "applied", "{result}");
    assert!(!r.join(name).exists());
    assert_eq!(fs::read_to_string(r.join("tracked")).unwrap(), "retained");
    assert!(status(r)["files"].as_array().unwrap().is_empty());
}
#[test]
fn histories_branches_deleted_files_and_conflict_sources() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A\n").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "A"]);
    git(r, &["switch", "-c", "other"]);
    fs::write(r.join("a"), "other\n").unwrap();
    git(r, &["commit", "-am", "other"]);
    git(r, &["switch", "main"]);
    fs::write(r.join("a"), "main\n").unwrap();
    git(r, &["commit", "-am", "main"]);
    let merge = Command::new("git")
        .current_dir(r)
        .args(["merge", "other"])
        .output()
        .unwrap();
    assert!(!merge.status.success());
    let s = status(r);
    assert_eq!(s["files"][0]["kind"], "unmerged");
    assert_eq!(s["operation"], "merge");
    git(r, &["remote", "add", "origin", "."]);
    for params in [
        json!({"operation":"switch","branch":"other"}),
        json!({"operation":"createBranch","name":"busy","startOid":"HEAD","switchAfter":true}),
        json!({"operation":"pull","remote":"origin","branch":"other","strategy":"ffOnly"}),
    ] {
        assert_eq!(mutate(r, params).unwrap_err().code, "RESOURCE_BUSY");
    }
    assert_eq!(
        mutate(r, json!({"operation":"stage","paths":["a"]}))
            .unwrap_err()
            .code,
        "GIT_CONFLICT"
    );
    let c = call(
        r,
        "git_conflict_get",
        json!({"path":"a","expectedRepoToken":s["repoToken"]}),
    )
    .unwrap();
    assert_eq!(c["worktree"]["exists"], true);
    assert!(c["worktree"]["text"]
        .as_str()
        .unwrap()
        .contains("<<<<<<< HEAD"));
    let ours = call(r, "git_blob_read", json!({"blob":c["ours"]})).unwrap();
    assert_eq!(ours["text"], "main\n");
    call(
        r,
        "git_conflict_resolve",
        json!({"path":"a","choice":"stage3","expectedRepoToken":s["repoToken"]}),
    )
    .unwrap();
    assert_eq!(fs::read_to_string(r.join("a")).unwrap(), "other\n");
    let after_choose = call(
        r,
        "git_conflict_get",
        json!({"path":"a","expectedRepoToken":status(r)["repoToken"]}),
    )
    .unwrap();
    assert_eq!(after_choose["worktree"]["text"], "other\n");
    assert_eq!(status(r)["files"][0]["kind"], "unmerged");
    mutate(r, json!({"operation":"stage","paths":["a"]})).unwrap();
    assert_ne!(status(r)["files"][0]["kind"], "unmerged");
    let history = call(r, "git_history", json!({"limit":1})).unwrap();
    assert_eq!(history["items"].as_array().unwrap().len(), 1);
    assert!(history["nextCursor"].is_string());
    assert_eq!(
        call(r, "git_branches", json!({})).unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}
#[test]
fn large_diff_pages_and_binary_are_explicit() {
    let d = repo();
    let r = d.path();
    fs::write(
        r.join("large"),
        (0..20000)
            .map(|i| format!("line {i:08}\n"))
            .collect::<String>(),
    )
    .unwrap();
    let first = call(
        r,
        "git_diff",
        json!({"path":"large","base":"indexToWorktree"}),
    )
    .unwrap();
    assert!(first["nextCursor"].is_string());
    assert!(first["patch"].as_str().unwrap().len() <= 128 * 1024);
    assert!(first["patch"]
        .as_str()
        .unwrap()
        .contains("@@ -0,0 +1,20000 @@\n+line 00000000"));
    let next = call(
        r,
        "git_diff_page",
        json!({"diffId":first["diffId"],"cursor":first["nextCursor"]}),
    )
    .unwrap();
    assert!(!next["patch"].as_str().unwrap().is_empty());
    let first_line = next["patch"].as_str().unwrap().lines().next().unwrap();
    let fixture_index: u64 = first_line.trim_start_matches("+line ").parse().unwrap();
    assert_eq!(next["newLine"], fixture_index + 1);
    fs::write(r.join("binary"), [0, 255, 3]).unwrap();
    assert_eq!(
        call(
            r,
            "git_diff",
            json!({"path":"binary","base":"indexToWorktree"})
        )
        .unwrap()["binary"],
        true
    );
}
#[test]
fn full_context_diff_includes_file_boundaries_and_preserves_staging() {
    let d = repo();
    let r = d.path();
    git(r, &["config", "diff.suppressBlankEmpty", "true"]);
    let mut lines = (0..200)
        .map(|i| format!("line {i:03}\n"))
        .collect::<Vec<_>>();
    lines[50] = "\n".into();
    fs::write(r.join("file.txt"), lines.concat()).unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "baseline"]);
    lines[100] = "staged edit\n".into();
    fs::write(r.join("file.txt"), lines.concat()).unwrap();
    git(r, &["add", "file.txt"]);
    lines[120] = "disk edit\n".into();
    fs::write(r.join("file.txt"), lines.concat()).unwrap();

    let compact = call(
        r,
        "git_diff",
        json!({"path":"file.txt","base":"headToIndex"}),
    )
    .unwrap();
    assert!(!compact["patch"].as_str().unwrap().contains("line 000"));
    assert_eq!(compact["fullContext"], false);
    for base in ["headToIndex", "indexToWorktree"] {
        let full = call(
            r,
            "git_diff",
            json!({"path":"file.txt","base":base,"fullContext":true}),
        )
        .unwrap();
        let patch = full["patch"].as_str().unwrap();
        assert!(patch.contains(" line 000\n"));
        assert!(patch.contains(" line 049\n \n line 051\n"));
        assert!(patch.contains(" line 199\n"));
        assert_eq!(full["fullContext"], true);
        assert_eq!(full["added"], 1);
        assert_eq!(full["removed"], 1);
        if base == "headToIndex" {
            assert!(patch.contains("+staged edit\n"));
            assert!(!patch.contains("disk edit"));
        } else {
            assert!(patch.contains(" staged edit\n"));
            assert!(patch.contains("+disk edit\n"));
        }
    }
}

#[test]
fn full_context_history_reads_the_selected_versions_and_root_commit() {
    let d = repo();
    let r = d.path();
    git(r, &["config", "color.diff", "always"]);
    fs::create_dir(r.join("src")).unwrap();
    let baseline = (0..30)
        .map(|i| format!("line {i:03}\n"))
        .collect::<String>();
    fs::write(r.join("src/file.txt"), &baseline).unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "initial"]);
    let initial = git(r, &["rev-parse", "HEAD"]);
    for full_context in [false, true] {
        let initial_diff = call(r, "git_diff", json!({"path":"src/file.txt","base":"commitToParent","commitOid":initial,"fullContext":full_context})).unwrap();
        let patch = initial_diff["patch"].as_str().unwrap();
        assert!(!patch.contains('\u{1b}'));
        assert!(patch.contains("+line 000\n"));
        assert!(patch.contains("+line 029\n"));
        assert_eq!(initial_diff["added"], 30);
        assert_eq!(initial_diff["removed"], 0);
    }

    fs::write(
        r.join("src/file.txt"),
        baseline.replace("line 015", "historical edit"),
    )
    .unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "edit middle"]);
    let selected = git(r, &["rev-parse", "HEAD"]);
    fs::write(r.join("src/file.txt"), "unrelated disk contents\n").unwrap();
    for full_context in [false, true] {
        let historical = call(r, "git_diff", json!({"path":"src/file.txt","base":"commitToParent","commitOid":selected,"parentOid":initial,"fullContext":full_context})).unwrap();
        let patch = historical["patch"].as_str().unwrap();
        assert!(!patch.contains('\u{1b}'));
        if full_context {
            assert!(patch.contains(" line 000\n"));
            assert!(patch.contains(" line 029\n"));
        }
        assert!(patch.contains("+historical edit\n"));
        assert!(!patch.contains("unrelated disk contents"));
        assert_eq!(historical["added"], 1);
        assert_eq!(historical["removed"], 1);
    }
}

#[test]
fn full_context_reads_renamed_mode_only_and_unchanged_text() {
    let d = repo();
    let r = d.path();
    let content = "first\r\nBinary files and GIT binary patch are ordinary text\r\nlast";
    fs::write(r.join("before.txt"), content).unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "baseline"]);
    git(r, &["mv", "before.txt", "after.txt"]);
    let renamed = call(r, "git_diff", json!({"path":"after.txt","originalPath":"before.txt","base":"headToIndex","fullContext":true})).unwrap();
    let patch = renamed["patch"].as_str().unwrap();
    assert!(patch.contains("rename from before.txt"));
    assert!(patch.contains(" first\r\n"));
    assert!(patch.contains(" last\n\\ No newline at end of file\n"));
    assert_eq!(renamed["binary"], false);
    assert_eq!(renamed["added"], 0);
    assert_eq!(renamed["removed"], 0);
    git(r, &["commit", "-m", "rename"]);

    let historical = call(r, "git_diff", json!({"path":"after.txt","originalPath":"before.txt","base":"commitToParent","commitOid":"HEAD","fullContext":true})).unwrap();
    assert!(historical["patch"].as_str().unwrap().contains(" first\r\n"));
    assert_eq!(historical["added"], 0);
    assert_eq!(historical["removed"], 0);

    let unchanged = call(
        r,
        "git_diff",
        json!({"path":"after.txt","base":"indexToWorktree","fullContext":true}),
    )
    .unwrap();
    assert!(unchanged["patch"].as_str().unwrap().contains(" last\n"));
    assert_eq!(unchanged["added"], 0);
    assert_eq!(unchanged["removed"], 0);
    git(r, &["update-index", "--chmod=+x", "after.txt"]);
    let mode_only = call(
        r,
        "git_diff",
        json!({"path":"after.txt","base":"headToIndex","fullContext":true}),
    )
    .unwrap();
    assert!(mode_only["patch"]
        .as_str()
        .unwrap()
        .contains("new mode 100755"));
    assert!(mode_only["patch"].as_str().unwrap().contains(" first\r\n"));
    assert_eq!(mode_only["added"], 0);
    assert_eq!(mode_only["removed"], 0);
}

#[test]
#[cfg(unix)]
fn full_context_index_paths_with_stage_prefixes_read_the_requested_file() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("file.txt"), "other file contents\n").unwrap();
    fs::write(r.join("0:file.txt"), "requested file contents\n").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "baseline"]);
    git(r, &["update-index", "--chmod=+x", "0:file.txt"]);

    let full = call(
        r,
        "git_diff",
        json!({"path":"0:file.txt","base":"headToIndex","fullContext":true}),
    )
    .unwrap();
    let patch = full["patch"].as_str().unwrap();
    assert!(patch.contains(" requested file contents\n"));
    assert!(!patch.contains("other file contents"));
    assert_eq!(full["added"], 0);
    assert_eq!(full["removed"], 0);
}

#[test]
fn full_context_handles_added_deleted_binary_and_empty_files() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("deleted.txt"), "first\nmiddle\nlast\n").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "baseline"]);
    git(r, &["rm", "deleted.txt"]);
    fs::write(r.join("new.txt"), "new first\r\nnew last").unwrap();
    fs::write(r.join("empty.txt"), "").unwrap();
    fs::write(r.join("binary"), [0, 1, 255]).unwrap();
    let untracked = call(
        r,
        "git_diff",
        json!({"path":"new.txt","base":"indexToWorktree","fullContext":true}),
    )
    .unwrap();
    assert_eq!(untracked["added"], 2);
    assert!(untracked["patch"]
        .as_str()
        .unwrap()
        .contains("+new first\r\n"));
    assert!(untracked["patch"]
        .as_str()
        .unwrap()
        .contains("+new last\n\\ No newline at end of file\n"));
    let binary = call(
        r,
        "git_diff",
        json!({"path":"binary","base":"indexToWorktree","fullContext":true}),
    )
    .unwrap();
    assert_eq!(binary["binary"], true);
    git(r, &["add", "new.txt", "empty.txt", "binary"]);
    let added = call(
        r,
        "git_diff",
        json!({"path":"new.txt","base":"headToIndex","fullContext":true}),
    )
    .unwrap();
    assert_eq!(added["added"], 2);
    assert_eq!(added["removed"], 0);
    let deleted = call(
        r,
        "git_diff",
        json!({"path":"deleted.txt","base":"headToIndex","fullContext":true}),
    )
    .unwrap();
    assert!(deleted["patch"]
        .as_str()
        .unwrap()
        .contains("-first\n-middle\n-last\n"));
    assert_eq!(deleted["removed"], 3);
    let empty = call(
        r,
        "git_diff",
        json!({"path":"empty.txt","base":"headToIndex","fullContext":true}),
    )
    .unwrap();
    assert_eq!(empty["binary"], false);
    assert_eq!(empty["added"], 0);
    assert_eq!(empty["removed"], 0);
}

#[test]
fn full_context_sparse_diff_pages_preserve_file_tail_and_change_counts() {
    let d = repo();
    let r = d.path();
    let baseline = (0..20000)
        .map(|i| format!("line {i:08}\n"))
        .collect::<String>();
    fs::write(r.join("large.txt"), &baseline).unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "baseline"]);
    fs::write(
        r.join("large.txt"),
        baseline
            .replace("line 00000010", "++ literal")
            .replace("line 00010000", "changed middle"),
    )
    .unwrap();
    let full = call(
        r,
        "git_diff",
        json!({"path":"large.txt","base":"indexToWorktree","fullContext":true}),
    )
    .unwrap();
    assert_eq!(full["added"], 2);
    assert_eq!(full["removed"], 2);
    assert!(full["nextCursor"].is_string());
    let mut patch = full["patch"].as_str().unwrap().to_owned();
    let mut cursor = full["nextCursor"].clone();
    while cursor.is_string() {
        let next = call(
            r,
            "git_diff_page",
            json!({"diffId":full["diffId"],"cursor":cursor}),
        )
        .unwrap();
        assert!(next["oldLine"].as_u64().unwrap() > 1);
        let first_line = next["patch"].as_str().unwrap().lines().next().unwrap();
        let index = first_line.trim_start_matches(" line ").parse::<u64>().unwrap();
        assert_eq!(next["oldLine"], index + 1);
        assert_eq!(next["newLine"], index + 1);
        patch.push_str(next["patch"].as_str().unwrap());
        cursor = next["nextCursor"].clone();
    }
    assert!(patch.contains(" line 00000000\n"));
    assert!(patch.contains("+changed middle\n"));
    assert!(patch.contains("+++ literal\n"));
    assert!(patch.contains(" line 00019999\n"));
    assert_eq!(
        patch.len().to_string(),
        full["byteLength"].as_str().unwrap()
    );
}

#[test]
fn full_context_metadata_preview_respects_the_existing_output_limit() {
    let d = repo();
    let r = d.path();
    let content = "unchanged line\n".repeat(1_200_000);
    fs::write(r.join("large.txt"), content).unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "baseline"]);
    let full = call(
        r,
        "git_diff",
        json!({"path":"large.txt","base":"indexToWorktree","fullContext":true}),
    )
    .unwrap();
    assert_eq!(full["truncated"], true);
    assert!(
        full["byteLength"]
            .as_str()
            .unwrap()
            .parse::<usize>()
            .unwrap()
            <= 16 * 1024 * 1024
    );
    assert_eq!(full["added"], 0);
    assert_eq!(full["removed"], 0);
}

#[test]
fn clone_never_overwrites_and_registers_only_after_success() {
    let source = repo();
    fs::write(source.path().join("a"), "A").unwrap();
    git(source.path(), &["add", "."]);
    git(source.path(), &["commit", "-m", "A"]);
    let dest = TempDir::new().unwrap();
    call(
        dest.path(),
        "git_clone",
        json!({"url":source.path(),"name":"copied"}),
    )
    .unwrap();
    assert!(dest.path().join("copied/.git").is_dir());
    assert!(call(
        dest.path(),
        "git_clone",
        json!({"url":source.path(),"name":"copied"})
    )
    .is_err());
    assert_eq!(
        call(dest.path(), "git_clone_cleanup", json!({"name":"copied"}))
            .unwrap_err()
            .code,
        "PERMISSION_DENIED"
    );
    assert_eq!(
        fs::read_to_string(dest.path().join("copied/a")).unwrap(),
        "A"
    );
    assert!(call(
        dest.path(),
        "git_clone",
        json!({"url":source.path(),"name":"../escape"})
    )
    .is_err());
}

#[test]
fn rename_unstage_handles_both_paths_and_history_survives_deletion() {
    let d = repo();
    let r = d.path();
    fs::create_dir(r.join("nested")).unwrap();
    fs::write(r.join("nested/old name"), "same\n").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "initial"]);
    git(r, &["mv", "nested/old name", "new name"]);
    let s = status(r);
    assert_eq!(s["files"][0]["kind"], "rename");
    mutate(r, json!({"operation":"unstage","paths":["new name"]})).unwrap();
    assert_eq!(git(r, &["diff", "--cached", "--name-only"]), "");
    assert!(r.join("new name").exists());
    git(r, &["add", "-A"]);
    git(r, &["commit", "-m", "rename"]);
    let oid = git(r, &["rev-parse", "HEAD"]);
    fs::remove_file(r.join("new name")).unwrap();
    git(r, &["commit", "-am", "delete"]);
    let compare = call(r, "git_compare", json!({"target":"HEAD"})).unwrap();
    assert_eq!(compare["items"][0]["status"], "D");
    let diff = call(
        r,
        "git_diff",
        json!({"base":"commitToParent","commitOid":"HEAD","path":"new name"}),
    )
    .unwrap();
    assert!(diff["patch"].as_str().unwrap().contains("-same"));
    let old = call(
        r,
        "git_diff",
        json!({"base":"commitToParent","commitOid":oid,"path":"new name"}),
    )
    .unwrap();
    assert!(old["patch"].as_str().unwrap().contains("+same"));
}

#[test]
fn fast_branch_list_and_tracking_switch_use_the_exact_ref() {
    let d = repo();
    let r = d.path();
    git(r, &["commit", "--allow-empty", "-m", "base"]);
    git(r, &["remote", "add", "origin", "."]);
    git(r, &["update-ref", "refs/remotes/origin/feature/demo", "HEAD"]);
    git(r, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/feature/demo"]);
    git(r, &["tag", "main"]);
    let list = call(r, "git_branches", json!({"refsOnly":true})).unwrap();
    assert!(list.get("repoToken").is_none());
    assert_eq!(list["items"], call(r, "git_branches", json!({})).unwrap()["items"]);
    assert_eq!(list["items"].as_array().unwrap().len(), 2);
    assert_eq!(list["items"][0]["name"], "main");
    assert_eq!(list["items"][1]["name"], "origin/feature/demo");
    let track = json!({"operation":"switch","branch":"feature/demo","trackRemote":"origin"});
    assert!(mutate(r, json!({"operation":"switch","branch":"feature/demo"})).is_err());
    assert_eq!(mutate(r, json!({"operation":"switch","branch":"feature/demo","trackRemote":"missing"})).unwrap_err().code, "INVALID_ARGUMENT");
    fs::write(r.join("pending"), "keep").unwrap();
    let switched = mutate(r, track.clone()).unwrap();
    assert_eq!(fs::read_to_string(r.join("pending")).unwrap(), "keep");
    assert_eq!(switched["snapshot"]["files"][0]["kind"], "untracked");
    assert_eq!(switched["snapshot"]["head"]["name"], "feature/demo");
    assert_eq!(switched["snapshot"]["upstream"]["name"], "origin/feature/demo");
    mutate(r, json!({"operation":"switch","branch":"main"})).unwrap();
    assert!(mutate(r, track).is_err());
    assert_eq!(status(r)["head"]["name"], "main");
}

#[test]
fn toolbar_pulls_even_when_behind_is_zero_and_rejects_ambiguous_or_stale_targets() {
    let remote = TempDir::new().unwrap();
    git(remote.path(), &["init", "--bare", "-b", "main"]);
    let a = repo();
    let b = repo();
    for dir in [&a, &b] {
        git(dir.path(), &["remote", "add", "team/dev", remote.path().to_str().unwrap()]);
    }
    let upstream = "team/dev/release/test";
    git(a.path(), &["commit", "--allow-empty", "-m", "base"]);
    git(a.path(), &["push", "-u", "team/dev", "main:release/test"]);
    let r = b.path();
    git(r, &["fetch", "team/dev"]);
    git(r, &["switch", "-c", "work", "--track", upstream]);
    git(a.path(), &["commit", "--allow-empty", "-m", "new"]);
    mutate(a.path(), json!({"operation":"push","upstream":upstream,"sourceRef":"main"})).unwrap();
    assert_eq!(status(r)["upstream"]["behind"], 0);
    let pull = json!({"operation":"pull","upstream":upstream,"sourceRef":"work","strategy":"ffOnly"});
    git(r, &["config", "pull.rebase", "true"]);
    fs::write(r.join("local"), "staged").unwrap();
    git(r, &["add", "local"]);
    fs::write(r.join("local"), "edited").unwrap();
    let updated = mutate(r, pull.clone()).unwrap();
    assert_eq!(git(r, &["show", ":local"]), "staged");
    assert_eq!(fs::read_to_string(r.join("local")).unwrap(), "edited");
    assert_eq!(updated["snapshot"]["head"]["oid"], git(a.path(), &["rev-parse", "HEAD"]));
    assert_eq!(updated["snapshot"]["head"]["name"], "work");
    assert_eq!(mutate(r, json!({"operation":"fetch","upstream":"team/dev/other","sourceRef":"work"})).unwrap_err().code, "STALE_VERSION");
    mutate(r, json!({"operation":"fetch","upstream":upstream,"sourceRef":"work"})).unwrap();
    // Recent Git versions reject overlapping names in "remote add", but
    // existing configs can still contain them.
    git(r, &["config", "remote.team.url", "."]);
    assert_eq!(mutate(r, pull).unwrap_err().code, "GIT_TARGET_REQUIRED");
}

#[test]
fn background_fetch_only_updates_the_verified_tracking_ref() {
    let source = repo();
    let remote = source.path();
    git(remote, &["commit", "--allow-empty", "-m", "base"]);
    let local = repo();
    let r = local.path();
    git(r, &["remote", "add", "team/dev", remote.to_str().unwrap()]);
    git(r, &["fetch", "team/dev"]);
    git(r, &["switch", "-c", "work", "--track", "team/dev/main"]);
    let initial = git(r, &["rev-parse", "HEAD"]);
    fs::write(r.join("staged"), "keep").unwrap();
    git(r, &["add", "staged"]);
    let index = fs::read(r.join(".git/index")).unwrap();
    let fetch_head = fs::read(r.join(".git/FETCH_HEAD")).unwrap();
    git(remote, &["commit", "--allow-empty", "-m", "next"]);
    git(remote, &["branch", "unrelated"]);
    git(remote, &["tag", "extra"]);
    let fetch = |source: &str, upstream: &str| {
        call(r, "git_auto_fetch", json!({"sourceRef":source,"upstream":upstream}))
    };
    assert_eq!(fetch("wrong", "team/dev/main").unwrap_err().code, "STALE_VERSION");
    assert_eq!(fetch("work", "team/dev/unrelated").unwrap_err().code, "STALE_VERSION");
    git(r, &["config", "remote.team.url", remote.to_str().unwrap()]);
    assert_eq!(fetch("work", "team/dev/main").unwrap_err().code, "GIT_TARGET_REQUIRED");
    git(r, &["config", "--remove-section", "remote.team"]);
    assert_eq!(git(r, &["rev-parse", "team/dev/main"]), initial);
    assert_eq!(fetch("work", "team/dev/main").unwrap(), json!({"changed":true}));
    assert_eq!(fetch("work", "team/dev/main").unwrap(), json!({"changed":false}));
    assert_eq!(fs::read(r.join(".git/index")).unwrap(), index);
    assert_eq!(fs::read(r.join(".git/FETCH_HEAD")).unwrap(), fetch_head);
    assert_eq!(git(r, &["rev-parse", "HEAD"]), initial);
    assert_eq!(status(r)["upstream"]["behind"], 1);
    assert!(git(r, &["branch", "-r", "--list", "team/dev/unrelated"]).is_empty());
    assert!(git(r, &["tag", "--list"]).is_empty());
}

#[test]
fn fetch_limits_the_upstream_and_defers_auto_gc_until_idle() {
    let source = repo();
    let a = source.path();
    git(a, &["commit", "--allow-empty", "-m", "base"]);
    git(a, &["branch", "release/test"]);
    let local = repo();
    let r = local.path();
    git(r, &["remote", "add", "team/dev", a.to_str().unwrap()]);
    git(r, &["config", "fetch.unpackLimit", "1"]);
    git(r, &["fetch", "--no-auto-maintenance", "team/dev"]);
    git(r, &["switch", "-c", "work", "--track", "team/dev/release/test"]);
    let initial = git(r, &["rev-parse", "HEAD"]);
    git(a, &["commit", "--allow-empty", "-m", "next"]);
    git(a, &["branch", "-f", "release/test"]);
    git(a, &["branch", "unrelated"]);
    git(a, &["tag", "release/test"]);
    git(r, &["config", "gc.autoPackLimit", "1"]);
    git(r, &["config", "gc.autoDetach", "false"]);
    git(r, &["config", "maintenance.auto", "true"]);
    git(r, &["config", "maintenance.gc.enabled", "true"]);

    let result = mutate(r, json!({"operation":"fetch","upstream":"team/dev/release/test","sourceRef":"work"})).unwrap();
    assert_eq!(result["snapshot"]["upstream"]["behind"], 1);
    assert_eq!(git(r, &["rev-parse", "HEAD"]), initial);
    assert_eq!(git(r, &["rev-parse", "team/dev/main"]), initial);
    assert!(git(r, &["branch", "-r", "--list", "team/dev/unrelated"]).is_empty());
    assert!(git(r, &["tag", "--list"]).is_empty());

    let packs = || fs::read_dir(r.join(".git/objects/pack")).unwrap()
        .filter_map(Result::ok).filter(|f| f.path().extension().is_some_and(|s| s == "pack")).count();
    assert_eq!(packs(), 2, "foreground fetch should not repack");
    git(r, &["config", "maintenance.auto", "false"]);
    call(r, "git_maintenance", json!({})).unwrap();
    assert_eq!(packs(), 2, "maintenance.auto=false should be respected");
    git(r, &["config", "maintenance.auto", "true"]);
    call(r, "git_maintenance", json!({})).unwrap();
    assert_eq!(packs(), 1, "auto maintenance should repack when due");

    mutate(r, json!({"operation":"fetch","remote":"team/dev","branch":"main"})).unwrap();
    assert_eq!(git(r, &["rev-parse", "team/dev/main"]), git(a, &["rev-parse", "HEAD"]));
    assert!(git(r, &["branch", "-r", "--list", "team/dev/unrelated"]).is_empty());
    mutate(r, json!({"operation":"fetch","remote":"team/dev"})).unwrap();
    assert_eq!(git(r, &["rev-parse", "team/dev/unrelated"]), git(a, &["rev-parse", "HEAD"]));
    assert_eq!(git(r, &["tag", "--list"]), "release/test");
    assert_eq!(git(r, &["rev-parse", "HEAD"]), initial);
}

#[test]
fn remote_and_branch_preflight_blocks_invalid_writes() {
    let d = repo();
    let r = d.path();
    git(r, &["commit", "--allow-empty", "-m", "base"]);
    git(r, &["remote", "add", "origin", "."]);
    for params in [
        json!({"operation":"fetch","remote":"missing"}),
        json!({"operation":"fetch","remote":"origin","branch":"bad:ref"}),
        json!({"operation":"fetch","remote":"origin","branch":"--all"}),
        json!({"operation":"pull","remote":"origin","branch":"--all","strategy":"ffOnly"}),
        json!({"operation":"push","remote":"origin","sourceRef":"main","targetRef":"bad:ref"}),
        json!({"operation":"push","remote":"origin","sourceRef":"a b","targetRef":"main"}),
        json!({"operation":"createBranch","name":"bad..name","startOid":"HEAD"}),
        json!({"operation":"switch","branch":"-"}),
    ] {
        assert_eq!(mutate(r, params).unwrap_err().code, "INVALID_ARGUMENT");
    }
    assert_eq!(status(r)["head"]["name"], "main");
}

#[test]
fn local_remote_fetch_pull_push_and_non_fast_forward() {
    let remote = TempDir::new().unwrap();
    git(remote.path(), &["init", "--bare", "-b", "main"]);
    let a = repo();
    fs::write(a.path().join("a"), "A").unwrap();
    git(a.path(), &["add", "."]);
    git(a.path(), &["commit", "-m", "A"]);
    git(
        a.path(),
        &["remote", "add", "fixture", remote.path().to_str().unwrap()],
    );
    mutate(a.path(),json!({"operation":"push","remote":"fixture","sourceRef":"main","targetRef":"main","setUpstream":true})).unwrap();
    assert_eq!(git(remote.path(), &["rev-parse", "HEAD"]), git(a.path(), &["rev-parse", "HEAD"]));
    let b = repo();
    git(
        b.path(),
        &["remote", "add", "fixture", remote.path().to_str().unwrap()],
    );
    mutate(b.path(), json!({"operation":"fetch","remote":"fixture"})).unwrap();
    git(
        b.path(),
        &[
            "symbolic-ref",
            "refs/remotes/fixture/HEAD",
            "refs/remotes/fixture/main",
        ],
    );
    let branch_list = call(b.path(), "git_branches", json!({})).unwrap();
    let remote_names = branch_list["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["remote"] == true)
        .map(|item| item["name"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(remote_names, vec!["fixture/main"]);
    mutate(
        b.path(),
        json!({"operation":"pull","remote":"fixture","branch":"main","strategy":"ffOnly"}),
    )
    .unwrap();
    fs::write(a.path().join("a"), "remote update").unwrap();
    git(a.path(), &["commit", "-am", "update"]);
    mutate(a.path(),json!({"operation":"push","remote":"fixture","sourceRef":"main","targetRef":"main","setUpstream":false})).unwrap();
    mutate(
        b.path(),
        json!({"operation":"pull","remote":"fixture","branch":"main","strategy":"ffOnly"}),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(b.path().join("a")).unwrap(),
        "remote update"
    );
    fs::write(a.path().join("a"), "advance A").unwrap();
    git(a.path(), &["commit", "-am", "advance A"]);
    mutate(a.path(),json!({"operation":"push","remote":"fixture","sourceRef":"main","targetRef":"main","setUpstream":false})).unwrap();
    fs::write(b.path().join("a"), "advance B").unwrap();
    git(b.path(), &["commit", "-am", "advance B"]);
    let before = git(b.path(), &["rev-parse", "HEAD"]);
    assert_eq!(mutate(b.path(),json!({"operation":"push","remote":"fixture","sourceRef":"main","targetRef":"main","setUpstream":false})).unwrap_err().code,"GIT_NON_FAST_FORWARD");
    assert_eq!(
        mutate(
            b.path(),
            json!({"operation":"pull","remote":"fixture","branch":"main","strategy":"ffOnly"})
        )
        .unwrap_err()
        .code,
        "GIT_NON_FAST_FORWARD"
    );
    assert_eq!(git(b.path(), &["rev-parse", "HEAD"]), before);
    let remote_before = git(remote.path(), &["rev-parse", "HEAD"]);
    git(b.path(), &["branch", "+main"]);
    assert_eq!(mutate(b.path(),json!({"operation":"push","remote":"fixture","sourceRef":"+main","targetRef":"main","setUpstream":false})).unwrap_err().code,"GIT_NON_FAST_FORWARD");
    assert_eq!(git(remote.path(), &["rev-parse", "HEAD"]), remote_before);
}

#[test]
fn refs_are_resolved_before_compare_and_unsafe_paths_are_rejected() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "first"]);
    let first = git(r, &["rev-parse", "HEAD"]);
    fs::write(r.join("a"), "B").unwrap();
    git(r, &["commit", "-am", "second"]);
    fs::write(r.join("a"), "C").unwrap();
    git(r, &["commit", "-am", "third"]);
    let d = call(
        r,
        "git_diff",
        json!({"base":"commitToParent","commitOid":"HEAD","parentOid":first,"path":"a"}),
    )
    .unwrap();
    assert!(d["patch"].as_str().unwrap().contains("-A"));
    assert!(!d["patch"].as_str().unwrap().contains("-B"));
    assert_eq!(
        call(
            r,
            "git_diff",
            json!({"base":"indexToWorktree","path":"../outside"})
        )
        .unwrap_err()
        .code,
        "PERMISSION_DENIED"
    );
    assert!(call(r, "git_compare", json!({"target":"--help"})).is_err());
    git(r, &["switch", "-c", "new"]);
    mutate(r, json!({"operation":"switch","branch":"main"})).unwrap();
    assert_eq!(status(r)["head"]["name"], "main");
}

#[test]
fn blob_reader_pages_beyond_sixteen_mib_without_cutting_utf8() {
    let d = repo();
    let r = d.path();
    let text = "界".repeat(6 * 1024 * 1024);
    fs::write(r.join("large.txt"), text).unwrap();
    let oid = git(r, &["hash-object", "-w", "large.txt"]);
    let offset = 16 * 1024 * 1024 / 3 * 3;
    let result=call(r,"git_blob_read",json!({"blob":{"oid":oid,"byteLength":(18*1024*1024).to_string()},"cursor":offset.to_string(),"limitBytes":131})).unwrap();
    assert_eq!(result["text"].as_str().unwrap().chars().count(), 43);
    assert_eq!(result["nextCursor"], (offset + 129).to_string());
    assert_eq!(result["truncated"], false);
}

#[test]
fn index_lock_is_reported_and_never_removed_automatically() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A").unwrap();
    let lock = r.join(".git/index.lock");
    fs::write(&lock, "another git owns this").unwrap();
    assert_eq!(
        mutate(r, json!({"operation":"stage","paths":["a"]}))
            .unwrap_err()
            .code,
        "GIT_LOCKED"
    );
    assert_eq!(fs::read_to_string(&lock).unwrap(), "another git owns this");
    fs::remove_file(lock).unwrap();
    mutate(r, json!({"operation":"stage","paths":["a"]})).unwrap();
    assert_eq!(status(r)["files"][0]["index"], "A");
}

#[test]
fn branch_switch_keeps_unrelated_index_and_disk_changes_without_stashing() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "A"]);
    fs::write(r.join("a"), "B").unwrap();
    git(r, &["add", "a"]);
    fs::write(r.join("a"), "C").unwrap();
    mutate(r,json!({"operation":"createBranch","name":"review-only","startOid":"HEAD","switchAfter":false})).unwrap();
    assert_eq!(status(r)["head"]["name"], "main");
    mutate(r,json!({"operation":"createBranch","name":"switch-now","startOid":"HEAD","switchAfter":true})).unwrap();
    assert_eq!(status(r)["head"]["name"], "switch-now");
    mutate(r, json!({"operation":"switch","branch":"review-only"})).unwrap();
    assert_eq!(status(r)["head"]["name"], "review-only");
    assert_eq!(git(r, &["show", ":a"]), "B");
    assert_eq!(fs::read_to_string(r.join("a")).unwrap(), "C");
    assert!(git(r, &["stash", "list"]).is_empty());
}

#[test]
fn fast_forward_restores_ignore_rules_without_removing_local_reports() {
    let d = repo();
    let r = d.path();
    git(r, &["commit", "--allow-empty", "-m", "old release"]);
    git(r, &["branch", "release"]);
    git(r, &["remote", "add", "origin", "."]);
    let reports = r.join("tests/.e2e");
    fs::create_dir_all(&reports).unwrap();
    fs::write(r.join("tests/.gitignore"), ".e2e/\n").unwrap();
    git(r, &["add", "tests/.gitignore"]);
    git(r, &["commit", "-m", "ignore local reports"]);
    for i in 0..249 {
        fs::write(reports.join(format!("{i}.json")), "{}").unwrap();
    }
    assert!(status(r)["files"].as_array().unwrap().is_empty());
    let switched = mutate(r, json!({"operation":"switch","branch":"release"})).unwrap();
    assert_eq!(switched["snapshot"]["files"].as_array().unwrap().len(), 249);
    let pulled = mutate(r, json!({"operation":"pull","remote":"origin","branch":"main","strategy":"ffOnly"})).unwrap();
    assert_eq!(pulled["snapshot"]["head"]["oid"], git(r, &["rev-parse", "main"]));
    assert!(pulled["snapshot"]["files"].as_array().unwrap().is_empty());
    assert_eq!(fs::read_dir(&reports).unwrap().count(), 249);
    assert_eq!(fs::read_to_string(reports.join("0.json")).unwrap(), "{}");
}

#[test]
fn git_rejects_overwrites_and_reports_paths_without_auto_stashing() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("tracked.txt"), "base").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "base"]);
    git(r, &["switch", "-c", "other"]);
    fs::write(r.join("tracked.txt"), "incoming").unwrap();
    fs::write(r.join("new file.txt"), "incoming").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "incoming"]);
    git(r, &["switch", "main"]);
    let before = git(r, &["rev-parse", "HEAD"]);
    fs::write(r.join("new file.txt"), "local").unwrap();
    let error = mutate(r, json!({"operation":"switch","branch":"other"})).unwrap_err();
    assert!(error.message.contains("new file.txt"), "{error:?}");
    assert_eq!(status(r)["head"]["name"], "main");
    assert_eq!(fs::read_to_string(r.join("new file.txt")).unwrap(), "local");

    fs::remove_file(r.join("new file.txt")).unwrap();
    fs::write(r.join("tracked.txt"), "local").unwrap();
    git(r, &["remote", "add", "origin", "."]);
    git(r, &["config", "merge.autoStash", "true"]);
    let error = mutate(r, json!({"operation":"pull","remote":"origin","branch":"other","strategy":"ffOnly"})).unwrap_err();
    assert!(error.message.contains("tracked.txt"), "{error:?}");
    assert_eq!(git(r, &["rev-parse", "HEAD"]), before);
    assert_eq!(fs::read_to_string(r.join("tracked.txt")).unwrap(), "local");
    assert!(git(r, &["stash", "list"]).is_empty());
}

#[test]
fn unborn_detached_parent_repository_and_missing_git_are_distinct() {
    let d = repo();
    let r = d.path();
    assert_eq!(status(r)["head"]["state"], "unborn");
    assert!(call(r, "git_history", json!({})).unwrap()["items"]
        .as_array()
        .unwrap()
        .is_empty());
    let identity = call(r, "git_identity", json!({})).unwrap();
    assert_eq!(identity["name"]["value"], "Horizon Test");
    assert_eq!(identity["name"]["source"], "local");
    fs::write(r.join("a"), "A").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "A"]);
    git(r, &["switch", "--detach"]);
    let detached = status(r);
    assert_eq!(detached["head"]["state"], "detached");
    assert!(detached["head"]["name"].is_null());
    let child = r.join("nested");
    fs::create_dir(&child).unwrap();
    let error = call(&child, "git_status", json!({})).unwrap_err();
    assert_eq!(error.code, "NOT_FOUND");
    assert_eq!(error.details.unwrap()["notRepository"], true);
    let request = Request {
        method: "git_detect".into(),
        root: r.into(),
        cache_dir: r.join("cache"),
        params: json!({}),
        git_path: Some(r.join("missing-git")),
    };
    assert_eq!(dispatch(request).unwrap_err().code, "GIT_NOT_FOUND");
}

#[test]
fn modify_delete_conflict_exposes_missing_stage_without_faking_empty_text() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("a"), "A\n").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "A"]);
    git(r, &["switch", "-c", "incoming"]);
    fs::write(r.join("a"), "incoming\n").unwrap();
    git(r, &["commit", "-am", "incoming"]);
    git(r, &["switch", "main"]);
    git(r, &["rm", "a"]);
    git(r, &["commit", "-m", "delete"]);
    let merge = Command::new("git")
        .current_dir(r)
        .args(["merge", "incoming"])
        .output()
        .unwrap();
    assert!(!merge.status.success());
    let s = status(r);
    let conflict = call(
        r,
        "git_conflict_get",
        json!({"path":"a","expectedRepoToken":s["repoToken"]}),
    )
    .unwrap();
    assert!(conflict["ours"].is_null());
    assert!(conflict["base"].is_object());
    assert!(conflict["theirs"].is_object());
    call(
        r,
        "git_conflict_resolve",
        json!({"path":"a","expectedRepoToken":s["repoToken"],"choice":"stage3"}),
    )
    .unwrap();
    assert_eq!(status(r)["files"][0]["kind"], "unmerged");
    mutate(r, json!({"operation":"stage","paths":["a"]})).unwrap();
    assert_eq!(status(r)["files"][0]["index"], "A");
}

#[test]
fn merge_history_uses_first_parent_and_old_cursor_expires() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("base"), "base").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "base"]);
    git(r, &["switch", "-c", "feature"]);
    fs::write(r.join("feature"), "feature\n").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "feature"]);
    git(r, &["switch", "main"]);
    fs::write(r.join("main"), "main").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "main"]);
    let old = call(r, "git_history", json!({"limit":1})).unwrap();
    git(r, &["merge", "--no-ff", "feature", "-m", "合并功能"]);
    let history = call(r, "git_history", json!({"limit":1})).unwrap();
    assert_eq!(history["items"][0]["parents"].as_array().unwrap().len(), 2);
    assert_eq!(
        call(r, "git_history", json!({"cursor":old["nextCursor"]}))
            .unwrap_err()
            .code,
        "STALE_CURSOR"
    );
    let compare = call(r, "git_compare", json!({"target":"HEAD"})).unwrap();
    assert_eq!(compare["items"].as_array().unwrap().len(), 1);
    assert_eq!(compare["items"][0]["path"], "feature");
    assert!(call(
        r,
        "git_diff",
        json!({"base":"commitToParent","path":"feature","commitOid":"HEAD"})
    )
    .unwrap()["patch"]
        .as_str()
        .unwrap()
        .contains("+feature"));
}

#[test]
fn diff_cache_is_bound_to_repository_and_rename_keeps_old_path() {
    let d = repo();
    let r = d.path();
    fs::write(r.join("old"), "same\n").unwrap();
    git(r, &["add", "."]);
    git(r, &["commit", "-m", "base"]);
    git(r, &["mv", "old", "new"]);
    let diff = call(r, "git_diff", json!({"base":"headToIndex","path":"new"})).unwrap();
    assert!(diff["patch"].as_str().unwrap().contains("rename from old"));
    let other = repo();
    let shared_cache = r.parent().unwrap().join(format!(
        "cache-{}",
        r.file_name().unwrap().to_string_lossy()
    ));
    let request = Request {
        method: "git_diff_page".into(),
        root: other.path().into(),
        cache_dir: shared_cache,
        params: json!({"diffId":diff["diffId"],"cursor":"0"}),
        git_path: None,
    };
    assert_eq!(dispatch(request).unwrap_err().code, "PERMISSION_DENIED");
}
