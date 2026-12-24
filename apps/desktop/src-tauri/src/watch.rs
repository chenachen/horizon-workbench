use crate::{HostError,HostState};
use notify::{Watcher,RecursiveMode,EventKind,event::ModifyKind};
use serde_json::json;
use std::{path::Path, sync::Arc, time::{Duration, Instant}};

// A directory listing registers its visible entries. New files only need
// to invalidate that listing; indexing a whole build tree here is wasteful.
fn watched_entry(state: &HostState, project: &str, root: &Path, path: &Path, names_changed: bool)
    -> Option<(String, Option<String>)>
{
    let registry = state.registry.lock().unwrap();
    let known = |path: &Path| registry.paths.id_for(project, &crate::state::native_encode(path));
    let file = known(path);
    let directory = if names_changed {
        path.parent().and_then(|p| if p == root { Some(project) } else { known(p) })
    } else { None };
    Some((file.or(directory)?.to_owned(), directory.map(str::to_owned)))
}


pub fn ensure(state:&Arc<HostState>,project:&str)->Result<(),HostError>{
    let mut watchers=state.watchers.lock().unwrap();if watchers.contains_key(project){return Ok(());}
    let root=state.project_root(project)?;let weak=Arc::downgrade(state);let owner=project.to_owned();
    let watched_root = root.clone();
    let mut last_unlisted: Option<Instant> = None;
    let mut watcher=notify::recommended_watcher(move|result:notify::Result<notify::Event>|{
        let Some(state)=weak.upgrade()else{return};
        let event=match result{Ok(event)=>event,Err(_)=>{crate::search::paths::invalidate(&state, &owner, &[], true);state.notify_project("horizon.files.v1",&owner,0,"invalidate",Some(&owner));return;}};
        if matches!(event.kind,EventKind::Access(_)){return;}

        let structural = !matches!(event.kind,EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_)));
        let rescan = event.need_rescan() || event.paths.is_empty();
        // Windows reports Modify(Any) for directory metadata even during a scan.
        // There are separate create/remove/rename events for path changes.
        let names_changed = structural && !(cfg!(windows) && matches!(event.kind, EventKind::Modify(ModifyKind::Any)));
        crate::search::paths::invalidate(&state, &owner, if rescan { &[] } else { &event.paths }, names_changed);
        let mut paths = event.paths.iter()
            .filter(|path| !path.components().any(|p| p.as_os_str()==".git")).peekable();
        if !rescan && paths.peek().is_none() { return; }
        let entries: Vec<_> = paths
            .filter_map(|path| watched_entry(&state, &owner, &watched_root, path, names_changed))
            .collect();
        // Git also needs changes in folders the explorer has never opened.
        // Its 400 ms settle delay covers a burst without one IPC call per file.
        if entries.is_empty() && !rescan &&
            last_unlisted.is_none_or(|last| last.elapsed() >= Duration::from_millis(250)) {
            state.notify_file(&owner, &owner, 0, None);
            last_unlisted = Some(Instant::now());
        }
        // A removed or renamed directory can contain a file opened directly
        // through search, even if the directory itself was never expanded.
        let may_remove = matches!(event.kind, EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)));
        if entries.is_empty() && !rescan && !may_remove { return; }
        // Read the committed document revision after app-owned saves and renames.
        let _file_guard=state.file_lock.lock().unwrap();
        if rescan {state.notify_project("horizon.files.v1",&owner,0,"invalidate",Some(&owner));}
        for (file, directory) in entries {
            let detail = match directory {
                Some(id) => json!({"kind":"directory","directoryId":(id != owner).then_some(id)}),
                None => json!({"kind":"content"}),
            };
            state.notify_file_change(&owner, &file, 0, Some(detail));
        }
        let documents=state.open_documents(Some(&owner));
        for meta in documents{
            let file_id=meta["file"]["fileId"].as_str().unwrap_or("");
            // Match the registered identity even when its disk path has become
            // inaccessible. Reading still requires the normal scope check.
            let path={let registry=state.registry.lock().unwrap();match registry.paths.get(file_id){Some((project,path))if project==&owner=>crate::state::native_decode(path).ok(),_=>None}};
            let Some(path)=path else{continue};
            if !rescan && !event.paths.iter().any(|changed|path==*changed || (names_changed && path.starts_with(changed))){continue;}
            let current=state.resolve_file(&owner,file_id).and_then(|path|crate::files::disk_revision(&path));
            if current.as_ref().is_ok_and(|revision|revision["token"]==meta["baseDiskRevision"]["token"]){continue;}
            let document_id=meta["documentId"].as_str().unwrap();
            if let Some(document)=state.documents.lock().unwrap().get_mut(document_id){
                if current.is_ok()&&document.meta["state"]!="clean"{document.meta["state"]=json!("conflict");}
            }
            state.notify_project("horizon.document.v1",document_id,0,"invalidate",Some(&owner));
        }
    }).map_err(|e|HostError::new("IO_ERROR",format!("无法监听目录：{e}")))?;
    watcher.watch(&root,RecursiveMode::Recursive).map_err(|e|HostError::new("IO_ERROR",format!("无法监听目录：{e}")))?;
    // A watcher may have been detached while the project was inactive.
    crate::search::paths::invalidate(state, project, &[], true);
    watchers.insert(project.to_owned(),watcher);Ok(())
}
