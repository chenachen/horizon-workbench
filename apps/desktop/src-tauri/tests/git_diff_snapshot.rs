//! The Agent reader and Git sidecar share an immutable, project-bound cache.
use horizon_git::{dispatch, Request};
use horizon_host::{extensions, git::read_diff_snapshot, HostState};
use serde_json::json;
use std::{fs, process::Command};

#[tokio::test]
async fn agent_reads_git_sidecar_snapshot_and_rejects_stale_or_incomplete_text() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let state = HostState::new(data.path().to_owned()).unwrap();
    extensions::initialize(&state).unwrap();
    let project_id = state
        .register_project(project.path().to_owned(), None, None)
        .unwrap()["project"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let other_id = state
        .register_project(other.path().to_owned(), None, None)
        .unwrap()["project"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let root = state.project_root(&project_id).unwrap();
    assert!(Command::new("git")
        .args(["init", "-q"])
        .current_dir(&root)
        .status()
        .unwrap()
        .success());
    let text = "多字节 abcdefghijklmnop\n".repeat(8000);
    fs::write(root.join("file.txt"), &text).unwrap();
    let cache = data.path().join("git-cache");
    let call = |method: &str, params| {
        dispatch(Request {
            method: method.into(),
            root: root.clone(),
            cache_dir: cache.clone(),
            git_path: None,
            params,
        })
        .unwrap()
    };
    let snapshot = call("git_status", json!({}));
    let scoped = call("git_diff", json!({
        "path":"file.txt", "base":"indexToWorktree", "fullContext":true,
        "expectedRepoToken":snapshot["repoToken"], "expectedFileToken":snapshot["files"][0]["fileToken"]
    }));
    assert!(read_diff_snapshot(&state, &project_id, scoped["diffId"].as_str().unwrap(),
        snapshot["repoToken"].as_str().unwrap()).await.is_err());
    let diff = call(
        "git_diff",
        json!({"path":"file.txt","base":"indexToWorktree","fullContext":false}),
    );
    let id = diff["diffId"].as_str().unwrap();
    let token = diff["repoToken"].as_str().unwrap();
    let mut cursor = diff["nextCursor"].as_str().map(str::to_owned);
    let mut expected = diff["patch"].as_str().unwrap().to_owned();
    assert!(cursor.is_some());
    while let Some(offset) = cursor {
        let page = call("git_diff_page", json!({"diffId":id,"cursor":offset}));
        expected.push_str(page["patch"].as_str().unwrap());
        cursor = page["nextCursor"].as_str().map(str::to_owned);
    }
    let snapshot = read_diff_snapshot(&state, &project_id, id, token)
        .await
        .unwrap();
    assert_eq!(snapshot["text"], expected);
    assert_eq!(snapshot["byteLength"], expected.len().to_string());
    assert_eq!(
        read_diff_snapshot(&state, &project_id, id, "stale")
            .await
            .unwrap_err()
            .code,
        "STALE_VERSION"
    );
    assert_eq!(
        read_diff_snapshot(&state, &other_id, id, token)
            .await
            .unwrap_err()
            .code,
        "PERMISSION_DENIED"
    );
    let cached = fs::File::options()
        .write(true)
        .open(cache.join(format!("diff-{id}.patch")))
        .unwrap();
    cached
        .set_len(cached.metadata().unwrap().len() - 1)
        .unwrap();
    assert_eq!(
        read_diff_snapshot(&state, &project_id, id, token)
            .await
            .unwrap_err()
            .code,
        "IO_ERROR"
    );
}
