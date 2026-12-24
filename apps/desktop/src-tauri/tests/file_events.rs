use horizon_host::{files, state, Call, HostState};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, InvokeResponseBody};

#[test]
fn file_events_distinguish_content_and_parent_directory_updates() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = Arc::new(HostState::new(data.path().into()).unwrap());
    let project = host
        .register_project(root.path().into(), None, None)
        .unwrap()["project"]["id"]
        .clone();
    let scope = json!({"kind": "project", "projectId": project, "projectEpoch": 1});
    let (tx, rx) = mpsc::channel::<Value>();
    host.subscriptions.lock().unwrap().insert(
        "tree".into(),
        state::Subscription {
            request_id: "tree".into(),
            scope: scope.clone(),
            topics: vec!["horizon.files.v1".into()],
            channel: Channel::new(move |body| {
                if let InvokeResponseBody::Json(event) = body {
                    tx.send(serde_json::from_str(&event).unwrap()).unwrap();
                }
                Ok(())
            }),
            seq: 0,
        },
    );
    let create = |parent: Value, name: &str, kind: &str| {
        files::dispatch(
            host.clone(),
            Call {
                protocol_version: 1,
                request_id: state::id(),
                method: "file_create".into(),
                scope: scope.clone(),
                idempotency_key: Some(state::id()),
                params: json!({"parentEntryId": parent, "name": name, "kind": kind}),
            },
        )
        .unwrap()
    };
    let folder = create(Value::Null, "src", "directory");
    let file = create(folder["entryId"].clone(), "new.txt", "file");
    let file_id = file["entryId"].as_str().unwrap();
    host.notify_file(project.as_str().unwrap(), file_id, 2, None);
    let events: Vec<_> = rx.try_iter().collect();
    assert_eq!(events.len(), 3);
    assert_eq!(
        events[0]["fileChange"],
        json!({"kind": "directory", "directoryId": null})
    );
    assert_eq!(
        events[1]["fileChange"],
        json!({"kind": "directory", "directoryId": folder["entryId"]})
    );
    assert_eq!(events[2]["fileChange"], json!({"kind": "content"}));
    assert_eq!(events[2]["entityId"], file_id);
    assert_eq!(events[2]["scope"], scope);

    // Opening a directory enables the actual OS watcher. Direct disk changes
    // must report the parent even after the changed entry is gone.
    files::dispatch(
        host.clone(),
        Call {
            protocol_version: 1,
            request_id: state::id(),
            method: "directory_list".into(),
            scope,
            idempotency_key: None,
            params: json!({"directoryId": folder["entryId"]}),
        },
    )
    .unwrap();
    let external = root.path().join("src/external");
    let id = &host.file_ref(project.as_str().unwrap(), &external).unwrap()["fileId"];
    let expect_parent = || {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let event = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
            if event["entityId"] == *id && event["fileChange"]["kind"] == "directory" {
                assert_eq!(event["fileChange"]["directoryId"], folder["entryId"]);
                break;
            }
        }
    };
    std::fs::create_dir(&external).unwrap();
    expect_parent();
    std::fs::remove_dir(&external).unwrap();
    expect_parent();
    // Build outputs in a visible folder must refresh the tree without
    // allocating an identity for each file before the next directory read.
    let generated = root.path().canonicalize().unwrap().join("src").join("output.js");
    std::fs::write(&generated, "build").unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let event = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        if event["fileChange"]["directoryId"] == folder["entryId"] { break; }
    }
    let encoded = state::native_encode(&generated);
    assert!(host.registry.lock().unwrap().paths.id_for(project.as_str().unwrap(), &encoded).is_none());
    // A project-wide notification keeps Git fresh without registering a
    // previously unseen file, even when one build makes many writes.
    std::fs::write(&generated, "updated").unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let event = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        if event["entityId"] == project && event["fileChange"]["kind"] == "content" { break; }
    }
    assert!(host.registry.lock().unwrap().paths.id_for(project.as_str().unwrap(), &encoded).is_none());
    host.subscriptions.lock().unwrap().remove("tree");
}

#[test]
fn file_trash_confirmation_expires_on_rename() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = Arc::new(HostState::new(data.path().into()).unwrap());
    let project = host
        .register_project(root.path().into(), None, None)
        .unwrap()["project"]["id"]
        .clone();
    let request = |method: &str, params: Value| {
        files::dispatch(
            host.clone(),
            Call {
                protocol_version: 1,
                request_id: state::id(),
                method: method.into(),
                scope: json!({"kind": "project", "projectId": project, "projectEpoch": 1}),
                idempotency_key: Some(state::id()),
                params,
            },
        )
    };
    let file = request("file_create", json!({"name": "before.txt", "kind": "file"})).unwrap();
    let id = &file["entryId"];
    let stat = request("file_stat", json!({"fileId":id})).unwrap();
    assert_eq!(stat["displayPath"], "before.txt");
    request(
        "file_rename",
        json!({"entryId":id,"newName":"after.txt","expectedRevision":stat["revision"]}),
    )
    .unwrap();
    let updated = request("file_stat", json!({"fileId":id})).unwrap();
    assert_eq!(updated["displayPath"], "after.txt");
    assert_ne!(updated["confirmationDigest"], stat["confirmationDigest"]);
    let error = request("file_trash", json!({"entryId":id,"expectedRevision":updated["revision"],"confirmationDigest":stat["confirmationDigest"]})).unwrap_err();
    assert_eq!(error.code, "STALE_VERSION");
    assert!(root.path().join("after.txt").exists());
}
