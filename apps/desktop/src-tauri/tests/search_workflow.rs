use horizon_host::{search,state::{id,TaskRecord},Call,HostState};
use serde_json::{json,Value};
use std::{collections::VecDeque,fs,sync::Arc,time::{Duration,Instant}};

fn setup()->(tempfile::TempDir,tempfile::TempDir,Arc<HostState>,String){let data=tempfile::tempdir().unwrap();let project=tempfile::tempdir().unwrap();let state=Arc::new(HostState::new(data.path().into()).unwrap());let registered=state.register_project(project.path().into(),None,None).unwrap();let project_id=registered["project"]["id"].as_str().unwrap().to_owned();(data,project,state,project_id)}
fn task(state:&HostState,project:&str,params:Value)->(String,Call){let call=Call{protocol_version:1,request_id:id(),method:"search_start".into(),scope:json!({"kind":"project","projectId":project,"projectEpoch":1}),params,idempotency_key:None};let task_id=id();state.tasks.lock().unwrap().insert(task_id.clone(),TaskRecord{id:task_id.clone(),call:call.clone(),state:"running".into(),cancelled:false,seq:0,ack:0,events:VecDeque::new(),ring_bytes:0,channel:None,terminal:None,updated:Instant::now()});(task_id,call)}
fn params(query:&str)->Value{json!({"query":query,"regex":false,"caseSensitive":true,"wholeWord":false,"includeGlobs":[],"excludeGlobs":[],"includeIgnored":false})}

#[tokio::test]
async fn multiple_unicode_matches_use_utf16_offsets_and_reset_at_new_lines() {
    let (_data, root, state, project) = setup();
    fs::write(root.path().join("hits.txt"), "😀中😀中\n中\n").unwrap();
    let (id, call) = task(&state, &project, params("中"));
    search::start(state.clone(), call).await.unwrap();
    let results = state.search_results.lock().unwrap();
    assert_eq!(results[&id][0]["ranges"], json!([{"unit":"utf16","from":2,"to":3},{"unit":"utf16","from":5,"to":6}]));
    assert_eq!(results[&id][1]["ranges"][0], json!({"unit":"utf16","from":0,"to":1}));
    assert_eq!(results[&id][0]["file"], results[&id][1]["file"]);
}

#[tokio::test]async fn ripgrep_reports_utf16_positions_and_respects_ignore(){
    let(_data,root,state,project)=setup();fs::write(root.path().join("中文.txt"),"😀 你好 world\n").unwrap();fs::write(root.path().join(".gitignore"),"ignored.txt\n").unwrap();fs::write(root.path().join("ignored.txt"),"你好").unwrap();
    let(task_id,call)=task(&state,&project,params("你好"));let result=search::start(state.clone(),call).await.unwrap();assert_eq!(result["matches"],1);let results=state.search_results.lock().unwrap();assert_eq!(results[&task_id][0]["ranges"][0],json!({"unit":"utf16","from":3,"to":5}));assert_eq!(results[&task_id][0]["file"]["displayPath"],"中文.txt");assert!(search::resources(Some(&project)).is_empty());
}

#[tokio::test]
async fn scoped_search_descends_only_into_the_selected_literal_directory() {
    let (_data, root, state, project) = setup();
    let folder = "-组件 [ab],test";
    let selected = root.path().join(folder);
    fs::create_dir_all(selected.join("nested")).unwrap();
    fs::create_dir(root.path().join("-组件 a,test")).unwrap();
    fs::write(root.path().join(".gitignore"), "ignored.txt\n").unwrap();
    for path in [
        root.path().join("outside.txt"), root.path().join("-组件 a,test/other.txt"),
        selected.join("direct.txt"), selected.join("nested/deep.txt"), selected.join("ignored.txt"),
    ] {
        fs::write(path, "needle").unwrap();
    }
    let mut query = params("needle");
    query["directoryId"] = state.file_ref(&project, &selected).unwrap()["fileId"].clone();
    let (task_id, call) = task(&state, &project, query.clone());
    let summary = search::start(state.clone(), call).await.unwrap();
    assert_eq!(summary["matches"], 2);
    let mut paths = state.search_results.lock().unwrap()[&task_id].iter()
        .map(|item| item["file"]["displayPath"].as_str().unwrap().replace('\\', "/"))
        .collect::<Vec<_>>();
    paths.sort();
    assert_eq!(paths, [format!("{folder}/direct.txt"), format!("{folder}/nested/deep.txt")]);

    query["excludeGlobs"] = json!(["**/nested/**"]);
    let (_, call) = task(&state, &project, query);
    assert_eq!(search::start(state.clone(), call).await.unwrap()["matches"], 1);
    assert!(search::resources(Some(&project)).is_empty());
}

#[tokio::test]
async fn invalid_search_directory_never_falls_back_to_the_project() {
    let (_data, root, state, project) = setup();
    let path = root.path().join("file.txt");
    fs::write(&path, "needle").unwrap();
    let file = state.file_ref(&project, &path).unwrap();
    let other = tempfile::tempdir().unwrap();
    let registered = state.register_project(other.path().into(), None, None).unwrap();
    let foreign = state.file_ref(registered["project"]["id"].as_str().unwrap(), other.path()).unwrap();
    for (directory, code) in [
        (file["fileId"].clone(), "INVALID_ARGUMENT"),
        (foreign["fileId"].clone(), "PERMISSION_DENIED"),
        (json!("missing"), "NOT_FOUND"),
        (json!(42), "INVALID_ARGUMENT"),
    ] {
        let mut query = params("needle");
        query["directoryId"] = directory;
        let (_, call) = task(&state, &project, query);
        assert_eq!(search::start(state.clone(), call).await.unwrap_err().code, code);
        assert!(search::resources(Some(&project)).is_empty());
    }
}

#[tokio::test]async fn invalid_utf8_search_uses_absolute_byte_ranges(){
    let(_data,root,state,project)=setup();fs::write(root.path().join("bytes.txt"),[0xff,0xfe,b' ',b'n',b'e',b'e',b'd',b'l',b'e',b'\n']).unwrap();
    // A leading UTF-16 BOM is decoded by rg, so put the invalid byte after an ASCII prefix.
    fs::write(root.path().join("bytes.txt"),b"x\xff needle\n").unwrap();
    let(task_id,call)=task(&state,&project,params("needle"));let result=search::start(state.clone(),call).await.unwrap();assert_eq!(result["matches"],1);assert_eq!(state.search_results.lock().unwrap()[&task_id][0]["ranges"][0],json!({"unit":"byte","from":"3","to":"9"}));
}

#[tokio::test]async fn ripgrep_limits_results_and_preserves_readable_pages(){
    let(_data,root,state,project)=setup();fs::write(root.path().join("hits.txt"),"hit\n".repeat(20_000)).unwrap();let mut query=params("hit");query["maxMatches"]=json!(125);
    let(task_id,call)=task(&state,&project,query);let result=search::start(state.clone(),call.clone()).await.unwrap();assert_eq!(result["matches"],125);assert_eq!(result["truncated"],true);
    let mut page=call;page.method="search_results_read".into();page.params=json!({"taskId":task_id,"limit":100});let first=search::dispatch(state.clone(),page.clone()).unwrap();assert_eq!(first["items"].as_array().unwrap().len(),100);page.params["cursor"]=first["nextCursor"].clone();let second=search::dispatch(state.clone(),page).unwrap();assert_eq!(second["items"].as_array().unwrap().len(),25);assert!(search::resources(Some(&project)).is_empty());
}

#[tokio::test]async fn cancellation_reaps_the_owned_search_process(){
    let(_data,root,state,project)=setup();fs::write(root.path().join("hits.txt"),"hit\n".repeat(500_000)).unwrap();let(task_id,call)=task(&state,&project,params("hit"));let control=state.clone();
    let cancel=tokio::spawn(async move{tokio::time::sleep(Duration::from_millis(1)).await;control.tasks.lock().unwrap().get_mut(&task_id).unwrap().cancelled=true;});
    let started=Instant::now();let result=search::start(state.clone(),call).await;cancel.await.unwrap();assert!(started.elapsed()<Duration::from_secs(3));match result{Ok(result)=>assert!(result["matches"].as_u64().unwrap()<10_000),Err(error)=>assert_eq!(error.code,"CANCELLED")};assert!(search::resources(Some(&project)).is_empty());
}

#[tokio::test]async fn invalid_regex_does_not_spawn_a_process(){let(_data,_root,state,project)=setup();let mut query=params("[");query["regex"]=json!(true);let(_,call)=task(&state,&project,query);assert_eq!(search::start(state,call).await.unwrap_err().code,"INVALID_ARGUMENT");assert!(search::resources(Some(&project)).is_empty());}

#[test]fn fuzzy_paths_reuse_a_bounded_index(){let(_data,root,state,project)=setup();fs::create_dir(root.path().join("src")).unwrap();fs::write(root.path().join("src/LongComponent.tsx"),"x").unwrap();let call=Call{protocol_version:1,request_id:id(),method:"path_query".into(),scope:json!({"kind":"project","projectId":project,"projectEpoch":1}),params:json!({"query":"lcp","generation":7}),idempotency_key:None};let result=search::dispatch(state.clone(),call).unwrap();assert_eq!(result["items"].as_array().unwrap().len(),1);assert_eq!(result["generation"],7);assert_eq!(state.path_search_cache.lock().unwrap().len(),1);}

fn path_query(state: &Arc<HostState>, project: &str, params: Value) -> Value {
    search::dispatch(state.clone(), Call {
        protocol_version: 1, request_id: id(), method: "path_query".into(),
        scope: json!({"kind":"project","projectId":project,"projectEpoch":1}),
        params, idempotency_key: None,
    }).unwrap()
}

#[test]
fn quick_open_finds_ignored_literals_without_expanding_the_shared_index() {
    let (data, root, state, project) = setup();
    fs::create_dir(root.path().join("scripts")).unwrap();
    fs::write(root.path().join(".gitignore"), "var.js\n.env\n").unwrap();
    for p in ["var.js", "scripts/mkVar.js", "scripts/var.example.js", "scripts/.env"] {
        fs::write(root.path().join(p), "test").unwrap();
    }
    let initial = fs::read(data.path().join("registry.json")).unwrap();
    let run = |params| path_query(&state, &project, params);
    let preview = run(json!({"query":"var.js","quickOpen":true,"preview":true}));
    assert_eq!(preview["needsRefresh"], true);
    assert_eq!(preview["items"][0]["file"]["displayPath"], "var.js");
    run(json!({"query":"","warmup":true}));
    let found = run(json!({"query":"var.js","quickOpen":true,"preview":true}));
    assert_eq!(found["needsRefresh"], false);
    assert_eq!(found["items"][0]["file"]["displayPath"], "var.js");
    assert_eq!(found["items"].as_array().unwrap().len(), 3);
    assert_eq!(found["items"][0]["file"], preview["items"][0]["file"]);
    assert_eq!(state.resolve_file(&project, found["items"][0]["file"]["fileId"].as_str().unwrap()).unwrap(), root.path().canonicalize().unwrap().join("var.js"));
    for q in ["scripts/.env", "scripts\\.env", "./scripts/.env"] {
        let literal = run(json!({"query":q,"quickOpen":true}));
        assert_eq!(literal["items"].as_array().unwrap().len(), 1);
    }
    assert_eq!(initial, fs::read(data.path().join("registry.json")).unwrap());
    let agent = run(json!({"query":"var.js"}));
    assert_eq!(agent["items"].as_array().unwrap().len(), 2);
    assert_eq!(run(json!({"query":"scripts/.env"}))["items"], json!([]));
}

#[test]
fn history_is_project_scoped_deduplicated_and_drops_deleted_files() {
    let (_data, root, state, project) = setup();
    let other = tempfile::tempdir().unwrap();
    let reg = state.register_project(other.path().into(), None, None).unwrap();
    fs::write(root.path().join(".gitignore"), "local/\n").unwrap();
    fs::create_dir(root.path().join("local")).unwrap();
    let one = root.path().join("local/inside.js");
    let two = root.path().join("inside.js");
    let outside = other.path().join("outside.js");
    for path in [&one, &two, &outside] { fs::write(path, "x").unwrap(); }
    let foreign = state.file_ref(reg["project"]["id"].as_str().unwrap(), &outside).unwrap();
    let first = state.file_ref(&project, &one).unwrap();
    let second = state.file_ref(&project, &two).unwrap();
    let ids = json!([foreign["fileId"], first["fileId"], first["fileId"], second["fileId"]]);
    let run = |q: &str| path_query(&state, &project, json!({"query":q,"quickOpen":true,"recentFileIds":ids}));
    let history = run("");
    assert_eq!(history["items"].as_array().unwrap().len(), 2);
    assert_eq!(history["items"][0]["file"], first);
    let matches = run("inside.js");
    assert_eq!(matches["items"].as_array().unwrap().len(), 2);
    assert_eq!(matches["items"][0]["file"], second);
    assert_eq!(run("../outside.js")["items"], json!([]));
    assert_eq!(run(outside.to_str().unwrap())["items"], json!([]));
    fs::remove_file(one).unwrap();
    assert_eq!(run("")["items"].as_array().unwrap().len(), 1);
}

#[test]
fn stale_snapshot_remains_searchable_while_refreshing_and_ignored_events_are_skipped() {
    let (_data, root, state, project) = setup();
    fs::write(root.path().join(".gitignore"), "node_modules/\n").unwrap();
    fs::create_dir(root.path().join("node_modules")).unwrap();
    fs::create_dir(root.path().join("src")).unwrap();
    fs::write(root.path().join("src/old.ts"), "x").unwrap();
    let run = |q: &str, preview| path_query(&state, &project, json!({"query":q,"preview":preview,"quickOpen":true}));
    run("ts", false);
    let root = root.path().canonicalize().unwrap();
    search::paths::invalidate(&state, &project, &[root.join("src/old.ts")], false);
    for file in [".git/index.lock", "node_modules/ignored.ts"] {
        search::paths::invalidate(&state, &project, &[root.join(file)], true);
        assert_eq!(run("ts", true)["needsRefresh"], false);
    }
    let new = root.join("src/new.ts");
    fs::write(&new, "x").unwrap();
    let start = Instant::now();
    loop {
        let preview = run("ts", true);
        if preview["needsRefresh"] == true {
            assert_eq!(preview["items"].as_array().unwrap().len(), 1);
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(3), "watcher did not invalidate index");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(run("ts", false)["items"].as_array().unwrap().len(), 2);
    fs::remove_file(&new).unwrap();
    search::paths::invalidate(&state, &project, &[new], true);
    assert_eq!(run("ts", true)["items"].as_array().unwrap().len(), 1);
    fs::write(root.join(".gitignore"), "src/\n").unwrap();
    search::paths::invalidate(&state, &project, &[root.join(".gitignore")], false);
    assert_eq!(run("ts", false)["items"], json!([]));
}

#[tokio::test]async fn completed_search_and_path_caches_are_bounded_across_projects(){
    let(_data,_root,state,project)=setup();let mut oldest=None;
    for _ in 0..8{let(task_id,call)=task(&state,&project,params(""));search::start(state.clone(),call).await.unwrap();if oldest.is_none(){oldest=Some(task_id.clone());}state.tasks.lock().unwrap().get_mut(&task_id).unwrap().terminal=Some(json!({"state":"succeeded"}));}
    assert_eq!(state.search_results.lock().unwrap().len(),4);assert!(!state.search_results.lock().unwrap().contains_key(&oldest.unwrap()));
    for _ in 0..8 {
        let dir = tempfile::tempdir().unwrap();
        let registered = state.register_project(dir.path().into(), None, None).unwrap();
        let id = registered["project"]["id"].as_str().unwrap();
        path_query(&state, id, json!({"query":"","warmup":true}));
    }
    assert_eq!(state.path_search_cache.lock().unwrap().len(),4);
    for _ in 0..40{let(task_id,_)=task(&state,&project,params(""));state.tasks.lock().unwrap().get_mut(&task_id).unwrap().terminal=Some(json!({"state":"succeeded"}));}
    let(active,_)=task(&state,&project,params("active"));state.trim_task_cache();let tasks=state.tasks.lock().unwrap();assert_eq!(tasks.values().filter(|task|task.terminal.is_some()).count(),32);assert!(tasks.contains_key(&active));
}
