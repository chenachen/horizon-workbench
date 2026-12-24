use horizon_git::{dispatch, Request};
use serde_json::{json, Value};
use std::{fs, process::Command};

#[test]
fn batched_reads_validate_refs_and_stop_at_the_real_blob_boundary() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(&root)
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.invalid"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    let read = |method: &str, params: Value| dispatch(Request {
        method: method.into(),
        root: root.clone(),
        cache_dir: temp.path().join("cache"),
        params,
        git_path: None,
    });

    git(&["init", "-b", "main"]);
    assert_eq!(read("git_history", json!({})).unwrap()["items"], json!([]));
    fs::write(root.join("f"), "1234测试").unwrap();
    git(&["add", "f"]);
    git(&["commit", "-m", "first"]);
    git(&["tag", "-a", "v1", "-m", "release"]);
    let head = git(&["rev-parse", "HEAD"]);
    let pair = read("git_compare", json!({"target":"v1", "source":"HEAD"})).unwrap();
    assert_eq!(pair["target"], head);
    assert_eq!(pair["source"], head);
    assert!(read("git_compare", json!({"target":"v1"})).unwrap()["source"].is_null());
    assert!(read("git_compare", json!({"target":"v1", "source":"missing"})).is_err());
    let multiline = read("git_compare", json!({"target":"HEAD\nHEAD"})).unwrap_err();
    assert_eq!(multiline.code, "INVALID_ARGUMENT");

    let blob = json!({"oid":git(&["rev-parse", "HEAD:f"]), "byteLength":"999"});
    let page = read("git_blob_read", json!({"blob":blob, "cursor":"4"})).unwrap();
    assert_eq!(page["text"], "测试");
    assert!(page["nextCursor"].is_null());
    let end = read("git_blob_read", json!({"blob":blob, "cursor":"10"})).unwrap();
    assert_eq!(end["text"], "");
    let past = read("git_blob_read", json!({"blob":blob, "cursor":"11"})).unwrap_err();
    assert_eq!(past.code, "INVALID_ARGUMENT");
    let commit = read("git_blob_read", json!({"blob":{"oid":head}})).unwrap_err();
    assert_eq!(commit.code, "INVALID_ARGUMENT");
}
