use super::*;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum PolicyScope {
    User,
    UserInWorkspace(String),
    Workspace(String),
}

pub(super) fn workspace_for_project(state: &HostState, project: Option<&str>) -> Option<String> {
    let registry = state.registry.lock().unwrap();
    if let Some(project) = project.filter(|id| *id != "@app") {
        registry
            .projects
            .iter()
            .find(|item| item["id"] == project)
            .and_then(|item| item["workspaceId"].as_str())
            .map(str::to_string)
    } else {
        registry
            .sessions
            .get("__app")
            .and_then(|item| item["activeWorkspaceId"].as_str())
            .or(Some(registry.default_workspace_id.as_str()))
            .map(str::to_string)
    }
}

pub(super) fn workspace_name(state: &HostState, workspace: Option<&str>) -> Option<String> {
    let registry = state.registry.lock().unwrap();
    workspace
        .and_then(|id| registry.workspaces.iter().find(|item| item["id"] == id))
        .and_then(|item| item["name"].as_str())
        .map(str::to_string)
}

impl PolicyScope {
    pub(super) fn parse(state: &HostState, params: &Value) -> Result<Self, HostError> {
        match params["scope"].as_str() {
            Some("user") => match params["workspaceId"].as_str() {
                Some(id) => {
                    if workspace_name(state, Some(id)).is_none() {
                        return Err(err("NOT_FOUND", "工作区不存在"));
                    }
                    Ok(Self::UserInWorkspace(id.to_string()))
                }
                None => Ok(Self::User),
            },
            Some("workspace") => {
                let id = str_param(params, "workspaceId")?;
                if workspace_name(state, Some(id)).is_none() {
                    return Err(err("NOT_FOUND", "工作区不存在"));
                }
                Ok(Self::Workspace(id.to_string()))
            }
            _ => Err(err("INVALID_ARGUMENT", "插件范围须为用户或工作区")),
        }
    }
    pub(super) fn workspace(&self) -> Option<&str> {
        match self {
            Self::User | Self::UserInWorkspace(_) => None,
            Self::Workspace(id) => Some(id),
        }
    }
    pub(super) fn kind(&self) -> &str {
        if self.workspace().is_some() {
            "workspace"
        } else {
            "user"
        }
    }
    pub(super) fn fields(&self, state: &HostState) -> Value {
        let workspace = match self { Self::UserInWorkspace(id) => Some(id.as_str()), _ => self.workspace() };
        json!({"scope":self.kind(),"workspaceId":workspace,"workspaceName":workspace_name(state,workspace)})
    }
    pub(super) fn contains(&self, state: &HostState, project: Option<&str>) -> bool {
        self.workspace()
            .is_none_or(|id| workspace_for_project(state, project).as_deref() == Some(id))
    }
}

pub(super) fn policy(record: &Value, workspace: Option<&str>) -> (bool, bool) {
    let local = workspace.and_then(|id| record["workspaces"].get(id));
    let enabled = match local.and_then(|value| value["policy"].as_str()) {
        Some("enabled") => true,
        Some("disabled") => false,
        _ => record["enabledGlobal"].as_bool().unwrap_or(false),
    };
    let paused = local
        .and_then(|value| value["paused"].as_bool())
        .unwrap_or_else(|| record["pausedGlobal"].as_bool().unwrap_or(false));
    (enabled, paused)
}

pub(super) fn set_policy(record: &mut Value, scope: &PolicyScope, choice: &str) {
    if let Some(workspace) = scope.workspace() {
        if !record["workspaces"].is_object() {
            record["workspaces"] = json!({});
        }
        if choice == "inherit" {
            record["workspaces"]
                .as_object_mut()
                .unwrap()
                .remove(workspace);
            return;
        }
        if !record["workspaces"][workspace].is_object() {
            record["workspaces"][workspace] = json!({});
        }
        let local = &mut record["workspaces"][workspace];
        match choice {
            "enabled" => {
                local["policy"] = json!("enabled");
                local["paused"] = json!(false);
            }
            "disabled" => local["policy"] = json!("disabled"),
            "pause" => local["paused"] = json!(true),
            "resume" => local["paused"] = json!(false),
            _ => (),
        }
    } else {
        // Like VS Code, a user enable/disable action also resets the current
        // workspace override, while retaining choices in other workspaces.
        if matches!(choice, "enabled" | "disabled") {
            if let PolicyScope::UserInWorkspace(workspace) = scope {
                if let Some(workspaces) = record["workspaces"].as_object_mut() {
                    workspaces.remove(workspace);
                }
            }
        }
        match choice {
            "enabled" => {
                record["enabledGlobal"] = json!(true);
                record["pausedGlobal"] = json!(false);
            }
            "disabled" => record["enabledGlobal"] = json!(false),
            "pause" => record["pausedGlobal"] = json!(true),
            "resume" => record["pausedGlobal"] = json!(false),
            _ => (),
        }
    }
}

// Installation is shared; only policy/configuration are consolidated. Preserve the
// original registry before writing v2. Conflicting project values use the user
// default and are reported, rather than choosing one project invisibly.
pub(super) fn migrate(state: &HostState, registry: &mut Value) -> Result<bool, HostError> {
    let version = registry["schemaVersion"].as_u64().unwrap_or(1);
    if version > 2 {
        return Err(err("CONFIG_VERSION_UNSUPPORTED", "插件配置来自更新版本"));
    }
    if version == 2 {
        return Ok(false);
    }
    let path = registry_path(state);
    let backup = path.with_file_name("registry-v1.backup.json");
    if path.exists() && !backup.exists() {
        fs::copy(&path, backup).map_err(io)?;
    }
    let workspaces = state.registry.lock().unwrap().workspaces.clone();
    let mut conflicts = Vec::new();
    for (id, record) in registry["records"].as_object_mut().into_iter().flatten() {
        let mut policies = serde_json::Map::new();
        let mut configs = serde_json::Map::new();
        for workspace in &workspaces {
            let wid = workspace["id"].as_str().unwrap();
            let members: Vec<&str> = workspace["projectIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let mut merged = serde_json::Map::new();
            for field in ["policy", "paused"] {
                if !members.iter().any(|project| {
                    record["projects"][project]
                        .get(field)
                        .is_some_and(|v| !v.is_null() && v != "inherit")
                }) {
                    continue;
                }
                let values: Vec<Value> = members
                    .iter()
                    .map(|project| {
                        let local = &record["projects"][project];
                        if field == "policy" {
                            json!(if record["enabledGlobal"] == true
                                && local["policy"] != "disabled"
                            {
                                "enabled"
                            } else {
                                "disabled"
                            })
                        } else {
                            json!(record["pausedGlobal"] == true || local["paused"] == true)
                        }
                    })
                    .collect();
                if let Some(first) = values.first() {
                    if values.iter().all(|value| value == first) {
                        merged.insert(field.into(), first.clone());
                    } else {
                        conflicts.push(json!({"extensionId":id,"workspaceId":wid,"field":field}));
                    }
                }
            }
            if !merged.is_empty() {
                policies.insert(wid.into(), json!(merged));
            }
            let keys: BTreeSet<String> = members
                .iter()
                .flat_map(|project| {
                    record["projectConfig"][project]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(key, _)| key.clone())
                })
                .collect();
            let mut config = serde_json::Map::new();
            for key in keys {
                let values: Vec<&Value> = members
                    .iter()
                    .map(|project| {
                        record["projectConfig"][project]
                            .get(&key)
                            .unwrap_or(&record["config"][&key])
                    })
                    .collect();
                if let Some(first) = values.first() {
                    if values.iter().all(|value| value == first) {
                        config.insert(key, (*first).clone());
                    } else {
                        conflicts.push(json!({"extensionId":id,"workspaceId":wid,"field":key}));
                    }
                }
            }
            if !config.is_empty() {
                configs.insert(wid.into(), json!(config));
            }
        }
        record["workspaces"] = json!(policies);
        record["workspaceConfig"] = json!(configs);
        record.as_object_mut().unwrap().remove("projects");
        record.as_object_mut().unwrap().remove("projectConfig");
        if let Some(errors) = record["cleanupErrors"].as_object_mut() {
            if let Some(error) = errors.remove("@app") {
                errors.insert("@all".into(), error);
            }
        }
    }
    // Presets are derived from effective plugin choices. Preserve the user preset;
    // project preset labels are obsolete after merging workspace policies.
    if let Some(profiles) = registry["profiles"].as_object_mut() {
        profiles.retain(|key, _| key == "@app");
    }
    registry["schemaVersion"] = json!(2);
    registry["scopeMigration"] = json!({"conflicts":conflicts,"backup":"registry-v1.backup.json"});
    Ok(true)
}

pub(super) fn stop_groups(
    state: &HostState,
    registry: &Value,
    candidate: &Value,
    ids: &[String],
    scope: &PolicyScope,
    force: bool,
) -> Vec<Value> {
    let mut projects: BTreeSet<Option<String>> = state
        .registry
        .lock()
        .unwrap()
        .projects
        .iter()
        .filter_map(|p| p["id"].as_str().map(|id| Some(id.to_string())))
        .collect();
    projects.insert(Some("@app".into()));
    for id in ids {
        for project in registry["records"][id]["activations"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(id, _)| id)
        {
            projects.insert(Some(project.clone()));
        }
    }
    projects
        .into_iter()
        .filter(|project| scope.contains(state, project.as_deref()))
        .filter_map(|project| {
            let targets: Vec<String> = ids
                .iter()
                .filter(|id| {
                    force
                        || check_gate(
                            state,
                            candidate,
                            id,
                            project.as_deref(),
                            &mut BTreeSet::new(),
                        )
                        .is_err()
                })
                .cloned()
                .collect();
            if targets.is_empty() {
                None
            } else {
                Some(
                    stop_impact(state, registry, &targets, project.as_deref())
                        .as_object()
                        .map(|impact| {
                            let mut impact = impact.clone();
                            impact.insert("projectId".into(), json!(project));
                            json!(impact)
                        })
                        .unwrap(),
                )
            }
        })
        .collect()
}

pub(super) fn membership(state: &HostState) -> Value {
    let registry = state.registry.lock().unwrap();
    let projects: BTreeMap<&str, &Value> = registry
        .projects
        .iter()
        .filter_map(|project| {
            project["id"]
                .as_str()
                .map(|id| (id, &project["workspaceId"]))
        })
        .collect();
    json!({"projects":projects,"activeWorkspaceId":registry.sessions.get("__app").and_then(|item|item.get("activeWorkspaceId")),"defaultWorkspaceId":registry.default_workspace_id})
}

pub(super) fn scoped_impact(
    state: &HostState,
    registry: &Value,
    ids: &[String],
    groups: Vec<Value>,
) -> Value {
    let mut plan = stop_impact(state, registry, ids, None);
    for field in ["documents", "dirtyDocuments", "resources", "projects"] {
        let mut seen = BTreeSet::new();
        let values: Vec<Value> = groups
            .iter()
            .flat_map(|group| group[field].as_array().into_iter().flatten())
            .filter(|item| seen.insert(item.to_string()))
            .cloned()
            .collect();
        plan[field] = json!(values);
    }
    plan["groups"] = json!(groups);
    plan["membership"] = membership(state);
    plan
}

pub(super) fn clear_stopped(registry: &mut Value, plan: &Value, sleeping: bool) {
    for group in plan["groups"].as_array().into_iter().flatten() {
        let project = group["projectId"].as_str();
        for id in group["extensionIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let record = &mut registry["records"][id];
            // None denotes only the app instance here, never all projects.
            for field in [
                "activations",
                "runLeases",
                "launchOrigins",
                "directActivations",
            ] {
                if let Some(map) = record[field].as_object_mut() {
                    map.remove(key(project));
                }
            }
            if !record["sleeping"].is_object() {
                record["sleeping"] = json!({});
            }
            record["sleeping"][key(project)] = json!(sleeping);
            if let Some(map) = record["stopping"].as_object_mut() {
                map.remove(key(project));
            }
            set_cleanup_error(record, project, None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, HostState, Value) {
        let directory = tempfile::tempdir().unwrap();
        let state = HostState::new(directory.path().into()).unwrap();
        {
            let mut registry = state.registry.lock().unwrap();
            registry.default_workspace_id = "a".into();
            registry.workspaces = vec![
                json!({"id":"a","name":"Workspace A","projectIds":["a1","a2"]}),
                json!({"id":"b","name":"Workspace B","projectIds":["b1"]}),
            ];
            registry.projects = vec![
                json!({"id":"a1","workspaceId":"a"}),
                json!({"id":"a2","workspaceId":"a"}),
                json!({"id":"b1","workspaceId":"b"}),
            ];
        }
        initialize(&state).unwrap();
        let registry = read_registry(&state).unwrap();
        (directory, state, registry)
    }

    #[test]
    fn all_plugin_kinds_share_workspace_precedence_and_inheritance() {
        let (_dir, state, mut registry) = fixture();
        let ids: Vec<String> = registry["records"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        for id in ids {
            let record = &mut registry["records"][&id];
            set_policy(record, &PolicyScope::User, "disabled");
            set_policy(record, &PolicyScope::Workspace("a".into()), "enabled");
            assert_eq!(policy(record, Some("a")), (true, false), "{id}");
            assert!(!policy(record, Some("b")).0);
            assert_eq!(
                state_value(&state, &registry, &id, Some("a1")).unwrap()["effectiveEnabled"],
                true
            );
            assert_eq!(
                state_value(&state, &registry, &id, Some("a2")).unwrap()["workspaceOverride"],
                "enabled"
            );
            set_policy(
                &mut registry["records"][&id],
                &PolicyScope::Workspace("a".into()),
                "inherit",
            );
            assert!(!policy(&registry["records"][&id], Some("a")).0);
        }
    }

    #[test]
    fn workspace_stop_covers_all_members_and_keeps_other_activations() {
        let (_dir, state, mut registry) = fixture();
        registry["records"]["horizon.git"]["activations"] =
            json!({"a1":"one","a2":"two","b1":"three","@app":"four"});
        let plan = prepare_stop(
            &state,
            &registry,
            "horizon.git",
            "disable",
            &PolicyScope::Workspace("a".into()),
        )
        .unwrap();
        let projects: BTreeSet<&str> = plan["groups"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|group| group["projectId"].as_str())
            .collect();
        assert_eq!(projects, BTreeSet::from(["@app", "a1", "a2"]));
        validate_scoped_impact(&state, &registry, &plan, &[]).unwrap();
        clear_stopped(&mut registry, &plan, false);
        assert_eq!(
            registry["records"]["horizon.git"]["activations"],
            json!({"b1":"three"})
        );
    }

    #[test]
    fn user_action_clears_current_workspace_override_and_keeps_other_workspaces() {
        let (_dir, state, mut registry) = fixture();
        let target = PolicyScope::parse(&state, &json!({"scope":"user","workspaceId":"a"})).unwrap();
        assert_eq!(PolicyScope::parse(&state, &target.fields(&state)).unwrap(), target);
        let record = &mut registry["records"]["horizon.git"];
        set_policy(record, &PolicyScope::Workspace("a".into()), "disabled");
        set_policy(record, &PolicyScope::Workspace("b".into()), "disabled");
        set_policy(record, &target, "enabled");
        assert_eq!(policy(record, Some("a")), (true, false));
        assert!(record["workspaces"].get("a").is_none());
        assert!(!policy(record, Some("b")).0);

        set_policy(record, &PolicyScope::Workspace("a".into()), "enabled");
        set_policy(record, &PolicyScope::Workspace("b".into()), "enabled");
        let plan = prepare_stop(&state, &registry, "horizon.git", "disable", &target).unwrap();
        let projects: BTreeSet<&str> = plan["groups"].as_array().unwrap().iter().filter_map(|group| group["projectId"].as_str()).collect();
        assert_eq!(projects, BTreeSet::from(["@app", "a1", "a2"]));
        set_policy(&mut registry["records"]["horizon.git"], &target, "disabled");
        assert!(!policy(&registry["records"]["horizon.git"], Some("a")).0);
        assert!(policy(&registry["records"]["horizon.git"], Some("b")).0);
    }

    #[test]
    fn user_disable_preserves_explicit_workspace_enablement() {
        let (_dir, state, mut registry) = fixture();
        set_policy(
            &mut registry["records"]["horizon.git"],
            &PolicyScope::Workspace("a".into()),
            "enabled",
        );
        let plan = prepare_stop(
            &state,
            &registry,
            "horizon.git",
            "disable",
            &PolicyScope::User,
        )
        .unwrap();
        let projects: Vec<&str> = plan["groups"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|group| group["projectId"].as_str())
            .collect();
        assert_eq!(projects, vec!["b1"]);
    }

    #[test]
    fn restoring_user_settings_stops_only_when_effective_policy_changes() {
        let (_dir, state, mut registry) = fixture();
        let record = &mut registry["records"]["horizon.git"];
        set_policy(record, &PolicyScope::User, "disabled");
        set_policy(record, &PolicyScope::Workspace("a".into()), "enabled");
        let plan = prepare_stop(
            &state,
            &registry,
            "horizon.git",
            "inherit",
            &PolicyScope::Workspace("a".into()),
        )
        .unwrap();
        assert_eq!(plan["groups"].as_array().unwrap().len(), 3);
        set_policy(
            &mut registry["records"]["horizon.git"],
            &PolicyScope::User,
            "enabled",
        );
        let plan = prepare_stop(
            &state,
            &registry,
            "horizon.git",
            "inherit",
            &PolicyScope::Workspace("a".into()),
        )
        .unwrap();
        assert!(plan["groups"].as_array().unwrap().is_empty());
        registry["records"]["horizon.git"]["revision"] = json!(999);
        assert_eq!(
            validate_scoped_impact(&state, &registry, &plan, &[])
                .unwrap_err()
                .code,
            "STALE_VERSION"
        );
    }

    #[test]
    fn membership_changes_invalidate_saved_stop_plan() {
        let (_dir, state, registry) = fixture();
        let plan = prepare_stop(
            &state,
            &registry,
            "horizon.git",
            "disable",
            &PolicyScope::Workspace("a".into()),
        )
        .unwrap();
        state
            .registry
            .lock()
            .unwrap()
            .projects
            .push(json!({"id":"new","workspaceId":"a"}));
        assert_eq!(
            validate_scoped_impact(&state, &registry, &plan, &[])
                .unwrap_err()
                .code,
            "STALE_VERSION"
        );
    }

    #[test]
    fn app_only_stop_does_not_block_project_instances_but_global_stop_does() {
        let (_dir, state, mut registry) = fixture();
        registry["records"]["horizon.git"]["stopping"] = json!({"@app":true});
        check_gate(
            &state,
            &registry,
            "horizon.git",
            Some("a1"),
            &mut BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(
            check_gate(&state, &registry, "horizon.git", None, &mut BTreeSet::new())
                .unwrap_err()
                .code,
            "RESOURCE_BUSY"
        );
        registry["records"]["horizon.git"]["stopping"] = json!({"@all":true});
        assert_eq!(
            check_gate(
                &state,
                &registry,
                "horizon.git",
                Some("b1"),
                &mut BTreeSet::new()
            )
            .unwrap_err()
            .code,
            "RESOURCE_BUSY"
        );
    }

    #[test]
    fn moving_running_project_requires_closing_only_when_target_blocks_its_plugin() {
        let (_dir, state, mut registry) = fixture();
        registry["records"]["horizon.git"]["activations"] = json!({"a1":"lease"});
        write_registry(&state, &registry).unwrap();
        validate_workspace_move(&state, &["a1".into()], "b").unwrap();
        set_policy(
            &mut registry["records"]["horizon.git"],
            &PolicyScope::Workspace("b".into()),
            "disabled",
        );
        write_registry(&state, &registry).unwrap();
        assert_eq!(
            validate_workspace_move(&state, &["a1".into()], "b")
                .unwrap_err()
                .code,
            "RESOURCE_BUSY"
        );
        registry["records"]["horizon.git"]["activations"] = json!({});
        write_registry(&state, &registry).unwrap();
        validate_workspace_move(&state, &["a1".into()], "b").unwrap();
    }

    #[test]
    fn migration_backs_up_and_merges_consensus_without_changing_package_data() {
        let (_dir, state, mut registry) = fixture();
        registry["schemaVersion"] = json!(1);
        let record = &mut registry["records"]["horizon.git"];
        record["projects"] = json!({"a1":{"policy":"disabled","paused":true},"a2":{"policy":"disabled","paused":true}});
        record["projectConfig"] = json!({"a1":{"example":"shared"},"a2":{"example":"shared"}});
        let manifest = record["manifest"].clone();
        write_registry(&state, &registry).unwrap();
        let original = fs::read(registry_path(&state)).unwrap();
        assert!(migrate(&state, &mut registry).unwrap());
        assert_eq!(
            fs::read(registry_path(&state).with_file_name("registry-v1.backup.json")).unwrap(),
            original
        );
        let record = &registry["records"]["horizon.git"];
        assert_eq!(policy(record, Some("a")), (false, true));
        assert_eq!(record["workspaceConfig"]["a"]["example"], "shared");
        assert_eq!(record["manifest"], manifest);
        assert!(record.get("projects").is_none());
        let once = registry.clone();
        assert!(!migrate(&state, &mut registry).unwrap());
        assert_eq!(registry, once);
    }

    #[test]
    fn migration_reports_conflicts_with_inherited_values_and_preserves_disabled_state() {
        let (_dir, state, mut registry) = fixture();
        registry["schemaVersion"] = json!(1);
        registry["records"]["horizon.git"]["projects"] = json!({"a1":{"policy":"disabled"}});
        registry["records"]["horizon.git"]["config"] = json!({"example":"user"});
        registry["records"]["horizon.git"]["projectConfig"] = json!({"a1":{"example":"local"}});
        registry["records"]["horizon.terminal"]["projects"] =
            json!({"a1":{"policy":"enabled"},"a2":{"policy":"enabled"}});
        assert!(migrate(&state, &mut registry).unwrap());
        assert!(policy(&registry["records"]["horizon.git"], Some("a")).0);
        assert!(!policy(&registry["records"]["horizon.terminal"], Some("a")).0);
        assert!(registry["records"]["horizon.git"]["workspaceConfig"]["a"].is_null());
        assert_eq!(
            registry["scopeMigration"]["conflicts"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }
}
