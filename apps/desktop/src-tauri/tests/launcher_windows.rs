#![cfg(windows)]

use horizon_host::{extensions, processes, settings, state, Call, HostState};
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Arc};

#[test]
fn launcher_runs_detected_dev_and_distinguishes_failed_from_skipped_steps() {
    let app = tauri::Builder::default()
        .any_thread()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let data = tempfile::tempdir().unwrap();
    let root = data.path().join("project folder");
    fs::create_dir(&root).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name":"launcher-test","private":true,"scripts":{"dev":"node marker.cjs"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("marker.cjs"),
        "require('node:fs').writeFileSync('ran.txt', 'dev')",
    )
    .unwrap();
    fs::write(root.join("pnpm-lock.yaml"), "").unwrap();
    let host = Arc::new(HostState::new(data.path().join("state")).unwrap());
    extensions::initialize(&host).unwrap();
    let registry_path = host.data_dir().join("extensions/registry.json");
    let mut registry: Value = serde_json::from_slice(&fs::read(&registry_path).unwrap()).unwrap();
    registry["records"]["horizon.launch"]["enabledGlobal"] = json!(true);
    registry["records"]["horizon.terminal"]["enabledGlobal"] = json!(true);
    state::atomic_json(&registry_path, &registry).unwrap();
    let registered = host.register_project(root.clone(), None, None).unwrap();
    let project = &registered["project"]["id"];
    let call = |method: &str, params: Value| {
        let request = Call {
            protocol_version: 1,
            request_id: state::id(),
            method: method.into(),
            scope: json!({"kind":"project","projectId":project,"projectEpoch":1}),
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
    let prepare_with_policy = |steps: Value, policy: &str| {
        let profile = json!({
            "schemaVersion":1, "profileId":state::id(), "projectId":project, "revision":0,
            "name":"dev", "failurePolicy":policy, "steps":steps,
        });
        let saved = call(
            "launch_profile_save",
            json!({"profile":profile,"expectedRevision":null}),
        )
        .unwrap();
        call(
            "launch_prepare",
            json!({"profileId":saved["profileId"],"profileRevision":saved["revision"]}),
        )
        .unwrap()
    };
    let prepare = |steps: Value| prepare_with_policy(steps, "stopStarted");
    let start = |plan: &Value| {
        call(
            "launch_start",
            json!({
                "planId":plan["planId"], "planDigest":plan["digest"], "approved":true,
            }),
        )
    };

    let detected = call("launch_detect", json!({})).unwrap();
    let mut dev = detected["candidates"][0]["suggestedStep"].clone();
    assert_eq!(dev["mode"], "terminal");
    assert_eq!(
        dev["command"],
        json!({"kind":"exec","executable":"pnpm","args":["run","dev"]})
    );
    // Wait for the marker script to finish, without starting a persistent server.
    dev["lifecycle"] = json!("oneshot");
    dev["ready"] = json!({"kind":"exit","codes":[0]});
    dev["env"] = json!({"COREPACK_ENABLE_NETWORK":"0", "COREPACK_ENABLE_AUTO_PIN":"0", "COREPACK_DEFAULT_TO_LATEST":"0"});
    // Standard runs are hermetic. Opt in to run the installed package manager.
    if std::env::var_os("HORIZON_TEST_REAL_PNPM").is_none() {
        fs::write(root.join("pnpm"), "#!/bin/sh\n").unwrap();
        fs::write(
            root.join("pnpm.cmd"),
            "@if \"%~1\"==\"run\" echo %~2>ran.txt\r\n",
        )
        .unwrap();
        dev["command"]["executable"] = json!(root.join("pnpm"));
    }
    let plan = prepare(json!([dev]));
    let program = Path::new(plan["resolvedSteps"][0]["executable"].as_str().unwrap());
    println!("dev resolved to {}", program.display());
    assert!(program.ends_with("powershell.exe"));
    assert!(!root.join("ran.txt").exists());
    let result = start(&plan).unwrap();
    assert_eq!(result["steps"][0]["state"], "completed");
    assert!(result["steps"][0]["terminalSessionId"].is_string());
    assert_eq!(
        fs::read_to_string(root.join("ran.txt")).unwrap().trim(),
        "dev"
    );

    fs::remove_file(root.join("ran.txt")).unwrap();
    let patch = |revision: u64, set: Value, project_scope: bool| {
        let mut params = json!({"scope":"global","expectedRevision":revision,"set":set,"unset":[]});
        let mut scope = json!({"kind":"app"});
        if project_scope {
            scope = json!({"kind":"project","projectId":project,"projectEpoch":1});
            params["scope"] = json!("project");
            params["projectId"] = project.clone();
        }
        settings::dispatch(host.clone(), Call {
            protocol_version:1, request_id:state::id(), method:"settings_patch".into(),
            scope, params, idempotency_key:Some(state::id()),
        }).unwrap();
    };
    patch(1, json!({"terminal.defaultProfile":"cmd"}), false);
    assert_eq!(start(&plan).unwrap_err().code, "STALE_VERSION");
    assert!(!root.join("ran.txt").exists());
    let cmd = prepare(json!([dev]));
    assert!(Path::new(cmd["resolvedSteps"][0]["executable"].as_str().unwrap()).ends_with("cmd.exe"));
    assert_eq!(start(&cmd).unwrap()["steps"][0]["state"], "completed");
    assert_eq!(fs::read_to_string(root.join("ran.txt")).unwrap().trim(), "dev");
    fs::remove_file(root.join("ran.txt")).unwrap();

    let custom = format!("custom:{}",state::id());
    let mut profile = json!({"id":custom,"name":"test shell","executable":program,"args":["-NoProfile"],
        "cwd":"missing","env":{"PROFILE_VALUE":"from-profile","OVERRIDE":"from-shell"}});
    patch(2, json!({"terminal.profiles":[profile]}), false);
    patch(3, json!({"terminal.defaultProfile":custom}), true);
    let mut probe = dev.clone();
    probe["command"] = json!({"kind":"exec","executable":"node","args":["probe.cjs","a'b $value ; marker"]});
    probe["env"]["OVERRIDE"] = json!("from-step");
    probe["ready"]["codes"] = json!([7]);
    fs::write(root.join("probe.cjs"),
        "require('node:fs').writeFileSync('ran.txt', [process.env.PROFILE_VALUE, process.env.OVERRIDE, process.argv[2]].join('|')); process.exit(7)").unwrap();
    let custom_plan = prepare(json!([probe]));
    assert!(!custom_plan.to_string().contains("from-profile"));
    assert_eq!(custom_plan["resolvedSteps"][0]["executable"], json!(program));
    assert_eq!(start(&custom_plan).unwrap()["steps"][0]["state"], "completed");
    assert_eq!(fs::read_to_string(root.join("ran.txt")).unwrap(), "from-profile|from-step|a'b $value ; marker");
    fs::remove_file(root.join("ran.txt")).unwrap();
    profile["env"]["PROFILE_VALUE"] = json!("updated");
    patch(4, json!({"terminal.profiles":[profile]}), false);
    assert_eq!(start(&custom_plan).unwrap_err().code, "STALE_VERSION");
    assert!(!root.join("ran.txt").exists());

    // Direct launches still bypass the preferred shell.
    dev["mode"] = json!("pipe");
    let direct = prepare(json!([dev]));
    let program = Path::new(direct["resolvedSteps"][0]["executable"].as_str().unwrap());
    assert!(program.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("exe")));
    assert!(start(&direct).unwrap()["steps"][0]["terminalSessionId"].is_null());
    assert_eq!(fs::read_to_string(root.join("ran.txt")).unwrap().trim(), "dev");
    fs::remove_file(root.join("ran.txt")).unwrap();
    if std::env::var_os("HORIZON_TEST_REAL_PNPM").is_some() {
        let shells = call("terminal_profiles", json!({})).unwrap();
        if shells["items"].as_array().unwrap().iter().any(|id| id == "git-bash") {
            patch(5, json!({"terminal.defaultProfile":"git-bash"}), true);
            let mut git_bash = dev.clone();
            git_bash["mode"] = json!("terminal");
            let plan = prepare(json!([git_bash]));
            assert!(Path::new(plan["resolvedSteps"][0]["executable"].as_str().unwrap()).ends_with("bash.exe"));
            assert_eq!(start(&plan).unwrap()["steps"][0]["state"], "completed");
            assert_eq!(fs::read_to_string(root.join("ran.txt")).unwrap().trim(), "dev");
            fs::remove_file(root.join("ran.txt")).unwrap();
            println!("pnpm run dev completed using Git Bash");
            patch(6, json!({"terminal.defaultProfile":"powershell"}), true);
        }
        // Use the discovered service defaults in ConPTY, then stop its whole job.
        fs::write(
            root.join("marker.cjs"),
            "console.log('HORIZON_SERVER_READY'); require('node:fs').writeFileSync('ran.txt', 'pty'); setInterval(() => {}, 1000)",
        )
        .unwrap();
        let mut terminal = detected["candidates"][0]["suggestedStep"].clone();
        terminal["env"] = dev["env"].clone();
        terminal["ready"] = json!({"kind":"stdout","pattern":"HORIZON_SERVER_READY","timeoutMs":15000});
        let run = start(&prepare(json!([terminal]))).unwrap();
        let session = &run["steps"][0]["terminalSessionId"];
        let stopped = call("launch_stop", json!({"launchRunId":run["launchRunId"]})).unwrap();
        assert_eq!(stopped["failed"], json!([]));
        use base64::{engine::general_purpose::STANDARD, Engine};
        let chunk = call("process_output_read", json!({"processInstanceId":session,"offset":"0"})).unwrap();
        let bytes = STANDARD.decode(chunk["data"].as_str().unwrap()).unwrap();
        let output = String::from_utf8_lossy(&bytes);
        assert!(output.contains("HORIZON_SERVER_READY"));
        assert!(!output.contains("\x1b[6n"));
        assert_eq!(processes::resources(project.as_str())["items"], json!([]));
        assert_eq!(
            fs::read_to_string(root.join("ran.txt")).ok().as_deref(),
            Some("pty"),
            "{output}"
        );
        fs::remove_file(root.join("ran.txt")).unwrap();
        println!("pnpm run dev started in ConPTY and stopped successfully");
    }
    // One service exits after a sibling starts waiting for readiness. The
    // user's keepRunning policy must preserve the already healthy service.
    let service = |id: &str, script: &str, ready: &str| {
        let mut step = dev.clone();
        step["stepId"] = json!(id);
        step["title"] = json!(id);
        step["lifecycle"] = json!("service");
        step["command"] = json!({"kind":"exec","executable":"node","args":["-e",script]});
        step["ready"] = json!({"kind":"stdout","pattern":ready,"timeoutMs":5000});
        step
    };
    let healthy = service("healthy", "console.log('ready'); setTimeout(()=>{},15000)", "ready");
    let sibling = service("sibling", "console.log('ready'); setInterval(()=>{if(require('fs').existsSync('started'))process.exit(1)},40)", "ready");
    let waiting = service("waiting", "require('fs').writeFileSync('started',''); setTimeout(()=>{},15000)", "never");
    let group = prepare_with_policy(json!([healthy, sibling, waiting]), "keepRunning");
    let result = start(&group);
    let runs = call("launch_list", json!({})).unwrap();
    let partial = runs["items"].as_array().unwrap().iter().find(|run| run["profileId"] == group["profileId"]).unwrap();
    let stopped = call("launch_stop", json!({"launchRunId":partial["launchRunId"]})).unwrap();
    assert_eq!(stopped["failed"], json!([]));
    assert_eq!(result.unwrap_err().code, "PROCESS_EXITED");
    assert_eq!(partial["state"], "partial");
    assert_eq!(partial["steps"][0]["state"], "running");
    assert_eq!(processes::resources(project.as_str())["items"], json!([]));

    let mut bad = dev.clone();
    bad["stepId"] = json!("broken");
    let invalid = root.join("broken.exe");
    fs::write(&invalid, "#!/bin/sh\n").unwrap();
    bad["command"]["executable"] = json!(invalid);
    dev["dependsOn"] = json!(["broken"]);
    let plan = prepare(json!([bad, dev]));
    let failure = start(&plan).unwrap_err();
    // An invalid image can return ERROR_BAD_EXE_FORMAT or ERROR_EXE_MACHINE_TYPE_MISMATCH.
    assert!(failure.message.contains("broken.exe"), "{failure:?}");
    assert!(
        failure.message.contains("193") || failure.message.contains("216"),
        "{failure:?}"
    );
    let runs = call("launch_list", json!({})).unwrap();
    let run = runs["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|run| run["profileId"] == plan["profileId"])
        .unwrap();
    assert_eq!(run["state"], "failed");
    assert_eq!(run["steps"][0]["state"], "failed");
    assert_eq!(run["steps"][0]["error"], failure.message);
    assert_eq!(run["steps"][1]["state"], "skipped");
    assert!(!root.join("ran.txt").exists());
}
