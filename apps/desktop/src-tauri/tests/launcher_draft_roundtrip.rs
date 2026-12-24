#![cfg(windows)]

use horizon_host::{processes, state, Call, HostState};
use serde_json::{json, Value};
use std::{fs, sync::Arc};

#[test]
fn detected_script_saves_reloads_and_rejects_stale_edits_without_running() {
    let app = tauri::Builder::default()
        .any_thread()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("package.json"),
        r#"{"scripts":{"dev":"echo check"}}"#,
    )
    .unwrap();
    let host = Arc::new(HostState::new(data.path().into()).unwrap());
    let registered = host
        .register_project(root.path().into(), None, None)
        .unwrap();
    let id = &registered["project"]["id"];
    let call = |method: &str, params: Value| {
        let request = Call {
            protocol_version: 1,
            request_id: state::id(),
            method: method.into(),
            scope: json!({"kind":"project","projectId":id,"projectEpoch":1}),
            params,
            idempotency_key: Some(state::id()),
        };
        tauri::async_runtime::block_on(processes::dispatch(
            host.clone(),
            app.handle().clone(),
            request,
            None,
        ))
    };
    let detected = call("launch_detect", json!({})).unwrap();
    let mut step = detected["candidates"][0]["suggestedStep"].clone();
    step["stepId"] = json!(uuid::Uuid::new_v4().to_string());
    let draft = json!({"schemaVersion":1,"profileId":uuid::Uuid::new_v4().to_string(),
        "projectId":id,"revision":0,"name":"开发服务","requiredExtensions":[],
        "failurePolicy":"stopStarted","steps":[step]});
    let save = |profile: &Value, rev: Value| {
        call(
            "launch_profile_save",
            json!({"profile":profile,"expectedRevision":rev}),
        )
    };
    let mut saved = save(&draft, Value::Null).unwrap();
    assert_eq!(saved["revision"], 1);
    assert_eq!(
        call("launch_profile_list", json!({})).unwrap()["items"][0],
        saved
    );
    saved["name"] = json!("");
    assert_eq!(save(&saved, json!(1)).unwrap_err().code, "INVALID_ARGUMENT");
    saved["name"] = json!("更新后的方案");
    let updated = save(&saved, json!(1)).unwrap();
    assert_eq!(updated["revision"], 2);
    assert_eq!(save(&saved, json!(1)).unwrap_err().code, "STALE_VERSION");
    assert_eq!(
        call("launch_profile_list", json!({})).unwrap()["items"],
        json!([updated])
    );
    assert_eq!(call("launch_list", json!({})).unwrap()["items"], json!([]));
}
