use crate::{protocol::{allowed, revision, string}, state::{atomic_json, atomic_write, digest, id, now, Document}, Call, HostError, HostState};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::{fs,io::{Read,Seek,SeekFrom,Write},path::{Path,PathBuf},sync::Arc};

const EDIT_LIMIT:u64=50*1024*1024;
const CHECKPOINT_LIMIT:usize=16*1024*1024;

pub fn disk_revision(path:&Path)->Result<Value,HostError>{
    let metadata=fs::symlink_metadata(path)?;
    let mut hasher=Sha256::new();
    if metadata.is_file(){let mut file=fs::File::open(path)?;let mut buf=[0u8;65536];loop{let n=file.read(&mut buf)?;if n==0{break;}hasher.update(&buf[..n]);}}
    else if metadata.is_symlink(){hasher.update(crate::state::native_encode(&fs::read_link(path)?));}
    Ok(revision_from_hash(&metadata, format!("{:x}",hasher.finalize())))
}
fn revision_from_hash(metadata:&fs::Metadata, content_hash:String) -> Value {
    let modified=metadata.modified().unwrap_or(std::time::UNIX_EPOCH);
    #[cfg(unix)] let identity={use std::os::unix::fs::MetadataExt;format!("{}:{}:{}:{}",metadata.dev(),metadata.ino(),metadata.mtime(),metadata.mtime_nsec())};
    #[cfg(not(unix))] let identity=format!("{:?}",modified);
    json!({"token":digest(format!("{identity}:{}:{content_hash}",metadata.len())),"contentHash":content_hash,"byteLength":metadata.len().to_string(),"modifiedAt":chrono::DateTime::<chrono::Utc>::from(modified).to_rfc3339()})
}

// Hash exactly the bytes the editor will decode. A growing file must not turn
// an ordinary open into an unbounded read or obtain a token for different bytes.
fn read_for_editor(path: &Path, metadata: &fs::Metadata, linked: bool) -> Result<(Value, Vec<u8>), HostError> {
    // A link revision tracks the link itself. Never pair bytes from a regular
    // file with a revision from a symlink that replaced it during the read.
    let link_revision = if linked { Some(disk_revision(path)?) } else { None };
    let mut bytes = Vec::with_capacity(metadata.len() as usize + 1);
    fs::File::open(path)?.take(metadata.len() + 1).read_to_end(&mut bytes)?;
    if metadata.len() != bytes.len() as u64 {
        return Err(chunk_changed());
    }
    let revision = if let Some(link) = link_revision {
        check_revision(path, &link)?
    } else {
        let after = fs::symlink_metadata(path)?;
        if !after.is_file() || after.len() != metadata.len() || after.modified().ok() != metadata.modified().ok() {
            return Err(chunk_changed());
        }
        revision_from_hash(metadata, digest(&bytes))
    };
    Ok((revision, bytes))
}
fn trash_digest(file_id: &str, path: &Path, revision: &Value) -> String {
    // An in-app rename preserves the file ID and can leave its revision unchanged.
    digest(json!([file_id, crate::state::native_encode(path), revision["token"]]).to_string())
}
fn check_revision(path:&Path,expected:&Value)->Result<Value,HostError>{
    let actual=disk_revision(path).map_err(|e|if e.code=="NOT_FOUND"{HostError::new("FILE_CHANGED","文件已被移除")}else{e})?;
    if actual["token"]!=expected["token"] || expected["token"].as_str().is_none(){return Err(HostError::new("FILE_CHANGED","磁盘内容已变化，请比较或重新加载").details(json!({"currentToken":actual["token"]})));}Ok(actual)
}
// A read-only cursor must never double as a conditional write token. Track the
// opened file's identity and change time even when size and mtime are preserved.
fn chunk_revision(file: &fs::File) -> Result<Value, HostError> {
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() < EDIT_LIMIT { return Err(chunk_changed()); }
    let modified = meta.modified()?;
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}:{}:{}", meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
    };
    #[cfg(windows)]
    let identity = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
        };
        let handle = file.as_raw_handle();
        // Both calls write plain Win32 structs into correctly sized buffers.
        let mut id: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(handle, &mut id) } == 0 ||
            unsafe { GetFileInformationByHandleEx(handle, FileBasicInfo,
                std::ptr::addr_of_mut!(basic).cast(), std::mem::size_of::<FILE_BASIC_INFO>() as u32) } == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        format!("{}:{}:{}:{}:{}", id.dwVolumeSerialNumber, id.nFileIndexHigh,
            id.nFileIndexLow, basic.CreationTime, basic.ChangeTime)
    };
    let modified = chrono::DateTime::<chrono::Utc>::from(modified).to_rfc3339();
    let stamp = digest(format!("{identity}:{}:{modified}", meta.len()));
    Ok(json!({"token":format!("chunk:{stamp}"),"byteLength":meta.len().to_string(),"modifiedAt":modified}))
}

fn chunk_changed() -> HostError {
    HostError::new("FILE_CHANGED", "文件已变化，请重新打开")
}

fn open_chunk_file(path: &Path) -> Result<fs::File, HostError> {
    fs::File::open(path).map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { chunk_changed() } else { e.into() })
}

fn finish_chunk(path: &Path, file: &fs::File, expected: &Value) -> Result<(), HostError> {
    // Check the handle for in-place edits and the path for an atomic replacement.
    if chunk_revision(file)? != *expected || chunk_revision(&open_chunk_file(path)?)? != *expected {
        return Err(chunk_changed());
    }
    Ok(())
}

fn chunk_sample(path: &Path, limit: usize) -> Result<(Value, Vec<u8>), HostError> {
    let file = open_chunk_file(path)?;
    let revision = chunk_revision(&file)?;
    let mut sample = Vec::with_capacity(limit);
    (&file).take(limit as u64).read_to_end(&mut sample)?;
    finish_chunk(path, &file, &revision)?;
    Ok((revision, sample))
}

pub fn validate_name(name:&str)->Result<(),HostError>{
    if name.is_empty() || name=="." || name==".." || name.contains('/') || name.contains('\0') || name.chars().any(|c|c.is_control()) {return Err(HostError::new("INVALID_ARGUMENT","文件名不能为空或包含路径分隔符"));}
    #[cfg(windows)] {
        let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ').to_ascii_uppercase();
        let numbered_device = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|suffix| matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"));
        if name.chars().any(|c| matches!(c, '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*'))
            || name.ends_with([' ', '.']) || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") || numbered_device {
            return Err(HostError::new("INVALID_ARGUMENT", "文件名包含 Windows 不支持的字符或保留名称"));
        }
    }
    Ok(())
}
fn rename_exclusive(from:&Path,to:&Path)->Result<(),HostError>{
    #[cfg(target_os="macos")]{use std::os::unix::ffi::OsStrExt;let from=std::ffi::CString::new(from.as_os_str().as_bytes()).map_err(|_|HostError::new("INVALID_ARGUMENT","路径包含NUL"))?;let to=std::ffi::CString::new(to.as_os_str().as_bytes()).map_err(|_|HostError::new("INVALID_ARGUMENT","路径包含NUL"))?;let result=unsafe{libc::renamex_np(from.as_ptr(),to.as_ptr(),libc::RENAME_EXCL)};if result!=0{return Err(std::io::Error::last_os_error().into());}Ok(())}
    #[cfg(windows)] {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileW;
        let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
        // MoveFileW rejects an existing destination; a separate exists check would race.
        if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(())
    }
    #[cfg(not(any(target_os="macos", windows)))]{if to.exists(){return Err(HostError::new("FILE_LOCKED","目标文件已存在"));}fs::rename(from,to)?;Ok(())}
}
pub fn decode(bytes:&[u8])->Result<(String,&'static str),HostError>{
    if bytes.starts_with(&[0xff,0xfe]) || bytes.starts_with(&[0xfe,0xff]){
        if bytes.len()%2!=0{return Err(HostError::new("ENCODING_UNSUPPORTED","UTF-16 字节不完整"));}
        let little=bytes[0]==0xff;
        let units:Vec<u16>=bytes[2..].chunks_exact(2).map(|c|if little{u16::from_le_bytes([c[0],c[1]])}else{u16::from_be_bytes([c[0],c[1]])}).collect();
        let text=String::from_utf16(&units).map_err(|_|HostError::new("ENCODING_UNSUPPORTED","UTF-16 字符无效"))?;
        return Ok((text,if little{"utf16le"}else{"utf16be"}));
    }
    let (content,encoding)=if bytes.starts_with(&[0xef,0xbb,0xbf]){(&bytes[3..],"utf8bom")}else{(bytes,"utf8")};
    let text=std::str::from_utf8(content).map_err(|_|HostError::new("ENCODING_UNSUPPORTED","文件不是支持的 Unicode 编码"))?;
    if text.contains('\0'){return Err(HostError::new("ENCODING_UNSUPPORTED","binary"));}
    Ok((text.to_owned(),encoding))
}
fn eol(text:&str)->&'static str{
    let crlf=text.matches("\r\n").count();let lf=text.matches('\n').count();
    if text.matches('\r').count()!=crlf || (crlf>0&&crlf<lf){"mixed"}else if crlf>0{"crlf"}else{"lf"}
}
pub fn encode(text:&str,encoding:&str,line_ending:&str)->Result<Vec<u8>,HostError>{
    if !["lf","crlf"].contains(&line_ending){return Err(HostError::new("INVALID_ARGUMENT","换行格式必须为 lf 或 crlf"));}
    let normalized=text.replace("\r\n","\n").replace('\r',"\n");
    let normalized=if line_ending=="crlf"{normalized.replace('\n',"\r\n")}else{normalized};
    match encoding{
        "utf8"=>Ok(normalized.into_bytes()),
        "utf8bom"=>{let mut out=vec![0xef,0xbb,0xbf];out.extend(normalized.as_bytes());Ok(out)},
        "utf16le"|"utf16be"=>{let mut out=if encoding=="utf16le"{vec![0xff,0xfe]}else{vec![0xfe,0xff]};for c in normalized.encode_utf16(){out.extend(if encoding=="utf16le"{c.to_le_bytes()}else{c.to_be_bytes()});}Ok(out)},
        _=>Err(HostError::new("ENCODING_UNSUPPORTED","不支持此编码")),
    }
}
fn directory_paths(directory: &Path) -> std::io::Result<Vec<(PathBuf, Option<fs::FileType>)>> {
    // Read the sort key once per entry. The comparator must not do filesystem
    // I/O. Retain the previous directory-first order for links to directories.
    let mut names = Vec::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let kind = entry.file_type().ok();
        let is_directory = match kind {
            Some(kind) if !kind.is_symlink() => kind.is_dir(),
            _ => entry.path().is_dir(),
        };
        names.push(((!is_directory, entry.file_name()), kind));
    }
    names.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Ok(names.into_iter().map(|((_, name), kind)| (directory.join(name), kind)).collect())
}
fn entry(state:&HostState,project:&str,path:&Path)->Result<Value,HostError>{
    directory_entry(path, None, |path| state.file_ref(project, path))
}
fn directory_entry(path: &Path, kind: Option<fs::FileType>, file_ref: impl FnOnce(&Path) -> Result<Value, HostError>) -> Result<Value, HostError> {
    // Directory enumeration already returned the type without following links.
    // Only newly created entries or filesystems without a type need a stat.
    let meta = match kind {
        Some(kind) => kind,
        None => fs::symlink_metadata(path)?.file_type(),
    };
    let file=file_ref(path)?;
    let name=path.file_name().unwrap_or_default();
    Ok(json!({"entryId":file["fileId"],"file":file,"name":name.to_string_lossy(),"kind":if meta.is_symlink(){"symlink"}else if meta.is_dir(){"directory"}else if meta.is_file(){"file"}else{"other"},"nativeNameLossless":name.to_str().is_some(),"ignored":false}))
}
fn document_metadata(state:&HostState,call:&Call)->Result<(String,Value),HostError>{
    let document_id=string(&call.params,"documentId")?.to_owned();let meta=state.document_meta(&document_id)?;
    if meta["file"]["projectId"]!=call.project_id()?{return Err(HostError::new("PERMISSION_DENIED","文档不属于当前项目"));}
    state.registered_file_ref(call.project_id()?,string(&meta["file"],"fileId")?)?;
    Ok((document_id,meta))
}
fn document(state:&HostState,call:&Call)->Result<(String,Value,PathBuf),HostError>{
    let(document_id,meta)=document_metadata(state,call)?;
    let path=state.resolve_file(call.project_id()?,string(&meta["file"],"fileId")?)?;
    Ok((document_id,meta,path))
}
fn checkpoint_path(state:&HostState,checkpoint_id:&str)->Result<PathBuf,HostError>{
    if uuid::Uuid::parse_str(checkpoint_id).is_err(){return Err(HostError::new("INVALID_ARGUMENT","无效恢复稿标识"));}
    Ok(state.data_dir().join("recovery").join(format!("{checkpoint_id}.json")))
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoverySummary<'a> {
    checkpoint_id: String,
    document_id: String,
    project_id: String,
    file: Value,
    editor_revision: u64,
    updated_at: String,
    byte_count: String,
    // Verify the payload but never retain it in the response, even transiently.
    #[serde(borrow, skip_serializing)]
    text: std::borrow::Cow<'a, str>,
}

fn recovery_summary(entry: fs::DirEntry, project: Option<&str>) -> Result<Option<Value>, HostError> {
    let path = entry.path();
    if path.extension().and_then(|s| s.to_str()) != Some("json") { return Ok(None); }
    if !entry.file_type()?.is_file() { return Err(HostError::new("IO_ERROR", "恢复稿不是普通文件")); }
    let bytes = fs::read(&path)?;
    let item: RecoverySummary<'_> = serde_json::from_slice(&bytes)?;
    if project.is_some_and(|id| id != item.project_id) { return Ok(None); }
    if path.file_stem().and_then(|s| s.to_str()) != Some(&item.checkpoint_id)
        || uuid::Uuid::parse_str(&item.checkpoint_id).is_err()
        || item.document_id != item.checkpoint_id
        || item.file["projectId"] != item.project_id
        || !item.file["fileId"].is_string() || !item.file["displayPath"].is_string()
        || chrono::DateTime::parse_from_rfc3339(&item.updated_at).is_err()
        || item.byte_count.parse::<usize>().ok() != Some(item.text.len())
    {
        return Err(HostError::new("IO_ERROR", "恢复稿元数据不完整"));
    }
    Ok(Some(serde_json::to_value(item)?))
}

fn list_recovery(state: &HostState, project: Option<&str>) -> Result<Value, HostError> {
    let mut items = Vec::new();
    let mut skipped = 0usize;
    for entry in fs::read_dir(state.data_dir().join("recovery"))? {
        match entry.map_err(HostError::from).and_then(|entry| recovery_summary(entry, project)) {
            Ok(Some(item)) => items.push(item),
            // Saving or undoing can remove a checkpoint while we enumerate it.
            Ok(None) => {}
            Err(error) if error.code == "NOT_FOUND" => {}
            Err(_) => skipped += 1,
        }
    }
    Ok(json!({"items":items,"skippedCount":skipped}))
}

// A partial index left by a failed write must not block unrelated saves.
fn backup_versions(directory: &Path) -> Result<Vec<Value>, HostError> {
    let mut versions = Vec::new();
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        if path.extension().is_none_or(|ext| ext != "json") { continue; }
        let Ok(bytes) = fs::read(&path) else { continue };
        let Ok(meta) = serde_json::from_slice::<Value>(&bytes) else { continue };
        if meta["versionId"].as_str().is_some_and(|id| Some(id) == path.file_stem().and_then(|s| s.to_str())) {
            versions.push(meta);
        }
    }
    Ok(versions)
}

fn save_backup(state:&HostState,document_id:&str,path:&Path,revision:&Value)->Result<(),HostError>{
    let directory=state.data_dir().join("save-backups");fs::create_dir_all(&directory)?;let bytes=fs::read(path)?;
    if digest(&bytes)!=revision["contentHash"]{return Err(HostError::new("FILE_CHANGED","准备保存时磁盘再次变化"));}
    let backup_id=id();atomic_write(&directory.join(format!("{backup_id}.bin")),&bytes,None)?;
    atomic_json(&directory.join(format!("{backup_id}.json")),&json!({"versionId":backup_id,"documentId":document_id,"diskRevision":revision,"updatedAt":now(),"byteCount":bytes.len().to_string()}))?;
    let mut versions = backup_versions(&directory)?;
    versions.sort_by(|a,b|b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));let mut total=0u64;let mut per_document=std::collections::HashMap::<String,usize>::new();
    for version in versions{let count=per_document.entry(version["documentId"].as_str().unwrap_or("").into()).or_default();*count+=1;let size=version["byteCount"].as_str().and_then(|s|s.parse::<u64>().ok()).unwrap_or(0);total+=size;if *count>2||total>64*1024*1024{if let Some(id)=version["versionId"].as_str(){let _=fs::remove_file(directory.join(format!("{id}.bin")));let _=fs::remove_file(directory.join(format!("{id}.json")));}}}
    Ok(())
}
fn conditional_replace(state:&HostState,document_id:&str,path:&Path,bytes:&[u8],expected:Option<&Value>)->Result<(),HostError>{
    let parent=path.parent().ok_or_else(||HostError::new("INVALID_ARGUMENT","无效保存目标"))?.canonicalize()?;
    let target=parent.join(path.file_name().ok_or_else(||HostError::new("INVALID_ARGUMENT","无效文件名"))?);
    let mut temporary=tempfile::NamedTempFile::new_in(&parent)?;temporary.write_all(bytes)?;
    if let Some(expected)=expected{
        let metadata=fs::symlink_metadata(&target)?;if metadata.is_symlink(){return Err(HostError::new("PERMISSION_DENIED","保存不能替换符号链接"));}if metadata.permissions().readonly(){return Err(HostError::new("FILE_LOCKED","文件已设为只读"));}
        temporary.as_file().set_permissions(metadata.permissions())?;
        #[cfg(target_os="macos")]{use std::os::fd::AsRawFd;let source=fs::File::open(&target)?;let status=unsafe{libc::fcopyfile(source.as_raw_fd(),temporary.as_file().as_raw_fd(),std::ptr::null_mut(),libc::COPYFILE_ACL|libc::COPYFILE_XATTR)};if status!=0{return Err(std::io::Error::last_os_error().into());}}
        temporary.as_file().sync_all()?;let current=check_revision(&target,expected)?;save_backup(state,document_id,&target,&current)?;check_revision(&target,expected)?;
        temporary.persist(&target).map_err(|e|HostError::from(e.error))?;
    }else{temporary.as_file().sync_all()?;temporary.persist_noclobber(&target).map_err(|e|HostError::from(e.error))?;}
    // Windows uses the flushed temporary file and atomic persist; directory fsync is Unix-only.
    #[cfg(unix)] fs::File::open(&parent)?.sync_all()?;
    Ok(())
}
pub fn open_document(state:&HostState,project:&str,file_id:&str,mode:&str)->Result<Value,HostError>{
    if !["auto","simplified"].contains(&mode){return Err(HostError::new("INVALID_ARGUMENT","未知打开模式"));}
    let path=state.resolve_file(project,file_id)?;
    let metadata=fs::symlink_metadata(&path)?;
    let linked=metadata.is_symlink();
    let metadata=if linked {fs::metadata(&path)?}else{metadata};
    if !metadata.is_file(){return Err(HostError::new("INVALID_ARGUMENT","请选择普通文件"));}
    let file=state.authorized_file_ref(project,&path)?;
    if metadata.len()>=EDIT_LIMIT{
        let (rev,sample)=chunk_sample(&path,8192)?;
        if !sample.starts_with(&[0xff,0xfe])&&!sample.starts_with(&[0xfe,0xff])&&sample.contains(&0){return Ok(json!({"mode":"unsupported","file":file,"reason":"binary"}));}
        let cursor=state.register_cursor(json!({"kind":"chunk","projectId":project,"fileId":file_id,"offset":0,"revision":rev}));
        return Ok(json!({"mode":"chunked","file":file,"revision":rev,"cursor":cursor}));
    }
    let (rev,bytes)=read_for_editor(&path,&metadata,linked)?;
    let (text,encoding)=match decode(&bytes){Ok(v)=>v,Err(e)=>return Ok(json!({"mode":"unsupported","file":file,"reason":if e.message=="binary"{"binary"}else{"encoding"}}))};
    let line_ending=eol(&text);
    let long_line=text.lines().any(|line|line.encode_utf16().count()>=100_000);
    let simplified=mode=="simplified" || bytes.len()>=10*1024*1024 || long_line;
    let mut documents=state.documents.lock().unwrap();
    let old=documents.iter().find(|(_,d)|d.meta["file"]["fileId"]==file_id).map(|(id,d)|(id.clone(),d.meta.clone()));
    if let Some((_,meta))=&old {if meta["state"]!="clean"{return Err(HostError::new("RESOURCE_BUSY","文档存在未保存编辑，请使用已打开的标签"));}}
    let document_id=old.as_ref().map(|(id,_)|id.clone()).unwrap_or_else(id);
    let meta=json!({"documentId":document_id,"file":file,"editorRevision":old.map_or(0,|(_,m)|m["editorRevision"].as_u64().unwrap_or(0)),"baseDiskRevision":rev,"encoding":encoding,"eol":line_ending,"state":"clean","readOnly":metadata.permissions().readonly()||line_ending=="mixed"||simplified||encoding.starts_with("utf16")});
    documents.insert(document_id,Document{meta:meta.clone()});
    Ok(json!({"mode":"editor","meta":meta,"text":text,"simplified":simplified}))
}

const RELOCATION_PREVIEW_LIMIT:usize=256*1024;
struct RelocationCandidate {
    revision:Value, mode:&'static str, text:Option<String>, encoding:Option<&'static str>,
    eol:Option<&'static str>, read_only:bool, simplified:bool, reason:Option<&'static str>,
    text_complete:bool,
}
impl RelocationCandidate {
    fn editable(&self)->bool{self.mode=="editor"&&!self.read_only&&!self.simplified&&self.text_complete}
    fn preview(&self,display_path:String,file_id:Option<String>,can_keep:bool)->Value{
        let mut preview=json!({"displayPath":display_path,"mode":self.mode,"diskRevision":self.revision,
            "readOnly":self.read_only,"simplified":self.simplified,"canKeepBuffer":can_keep,
            "previewTruncated":!self.text_complete});
        if let Some(file_id)=file_id{preview["fileId"]=json!(file_id);}
        if let Some(encoding)=self.encoding{preview["encoding"]=json!(encoding);}
        if let Some(eol)=self.eol{preview["eol"]=json!(eol);}
        if let Some(reason)=self.reason{preview["reason"]=json!(reason);}
        if let Some(text)=&self.text{
            let mut end=text.len().min(RELOCATION_PREVIEW_LIMIT);while !text.is_char_boundary(end){end-=1;}
            preview["text"]=json!(&text[..end]);preview["previewTruncated"]=json!(!self.text_complete||end<text.len());
        }
        preview
    }
}
fn inspect_relocation_candidate(path:&Path)->Result<RelocationCandidate,HostError>{
    // The native selection was canonicalized before the plan was made. A new
    // symlink or redirected ancestor is a new target, not the approved file.
    if path.canonicalize()?!=path||fs::symlink_metadata(path)?.is_symlink(){return Err(HostError::new("FILE_CHANGED","所选文件路径已变化，请重新定位"));}
    let metadata=fs::metadata(path)?;if !metadata.is_file(){return Err(HostError::new("INVALID_ARGUMENT","请选择普通文件"));}
    let (revision,sample)=if metadata.len()>=EDIT_LIMIT {
        let (revision,sample)=chunk_sample(path,RELOCATION_PREVIEW_LIMIT)?;
        (revision,Some(sample))
    }else{(disk_revision(path)?,None)};
    let mut candidate=RelocationCandidate{revision,mode:"editor",text:None,encoding:None,eol:None,
        read_only:metadata.permissions().readonly(),simplified:false,reason:None,text_complete:true};
    if let Some(mut sample)=sample{
        candidate.mode="chunked";candidate.read_only=true;candidate.simplified=true;candidate.text_complete=false;
        if !sample.starts_with(&[0xff,0xfe])&&!sample.starts_with(&[0xfe,0xff])&&sample.iter().take(8192).any(|byte|*byte==0){candidate.mode="unsupported";candidate.reason=Some("binary");}
        else{
            // The preview may end in the middle of a UTF-8 sequence; it never
            // becomes the document body or a saving/association input.
            if !sample.starts_with(&[0xff,0xfe])&&!sample.starts_with(&[0xfe,0xff]){
                if let Err(error)=std::str::from_utf8(&sample){if error.error_len().is_none(){sample.truncate(error.valid_up_to());}}
            }
            if let Ok((text,encoding))=decode(&sample){candidate.text=Some(text);candidate.encoding=Some(encoding);}
        }
    }else{
        let bytes=fs::read(path)?;
        match decode(&bytes){
            Ok((text,encoding))=>{
                let line_ending=eol(&text);candidate.simplified=bytes.len()>=10*1024*1024||text.lines().any(|line|line.encode_utf16().count()>=100_000);
                candidate.read_only|=line_ending=="mixed"||candidate.simplified||encoding.starts_with("utf16");
                candidate.encoding=Some(encoding);candidate.eol=Some(line_ending);candidate.text=Some(text);
            }
            Err(error)=>{candidate.mode="unsupported";candidate.read_only=true;candidate.reason=Some(if error.message=="binary"{"binary"}else{"encoding"});candidate.text_complete=false;}
        }
        check_revision(path,&candidate.revision)?;
    }
    Ok(candidate)
}
fn relocation_source(state:&HostState,call:&Call)->Result<(Value,Option<Value>),HostError>{
    allowed(&call.params,&["fileId","documentId","expectedEditorRevision"])?;
    let project=call.project_id()?;let file_id=string(&call.params,"fileId")?;let file=state.registered_file_ref(project,file_id)?;
    let opened=state.documents.lock().unwrap().values().find(|document|document.meta["file"]["projectId"]==project&&document.meta["file"]["fileId"]==file_id).map(|document|document.meta.clone());
    if call.params.get("documentId").is_some(){
        let document_id=string(&call.params,"documentId")?;let meta=state.document_meta(document_id)?;
        if meta["file"]["projectId"]!=project||meta["file"]["fileId"]!=file_id{return Err(HostError::new("PERMISSION_DENIED","文档不属于待定位文件"));}
        if meta["editorRevision"].as_u64()!=Some(revision(&call.params,"expectedEditorRevision")?){return Err(HostError::new("STALE_VERSION","文档已继续编辑，请重新比较"));}
        Ok((file,Some(meta)))
    }else{
        if opened.is_some(){return Err(HostError::new("RESOURCE_BUSY","此文件已有打开文档，请从该标签重新定位"));}
        if call.params.get("expectedEditorRevision").is_some(){return Err(HostError::new("INVALID_ARGUMENT","编辑版本需要对应的文档标识"));}
        Ok((file,None))
    }
}
fn relocation_checkpoint(state:&HostState,meta:&Value)->Result<(Value,String),HostError>{
    let path=checkpoint_path(state,string(meta,"documentId")?)?;
    let bytes=fs::read(path).map_err(|error|if error.kind()==std::io::ErrorKind::NotFound{HostError::new("RESOURCE_BUSY","请先保存当前编辑的恢复稿，再重新定位")}else{error.into()})?;
    let checkpoint:Value=serde_json::from_slice(&bytes)?;
    if checkpoint["documentId"]!=meta["documentId"]||checkpoint["fileId"]!=meta["file"]["fileId"]||checkpoint["projectId"]!=meta["file"]["projectId"]||checkpoint["editorRevision"]!=meta["editorRevision"]||checkpoint["baseDiskRevision"]!=meta["baseDiskRevision"]{
        return Err(HostError::new("STALE_VERSION","恢复稿尚未匹配当前编辑，请重新比较"));
    }
    Ok((checkpoint,digest(bytes)))
}
fn existing_candidate_file(state:&HostState,project:&str,path:&Path,source_document:Option<&str>)->Result<Option<String>,HostError>{
    let file_id = state.registry.lock().unwrap().paths
        .id_for(project, &crate::state::native_encode(path)).map(str::to_owned);
    if let Some(file_id)=&file_id{
        let other=state.documents.lock().unwrap().values().find(|document|document.meta["file"]["projectId"]==project&&document.meta["file"]["fileId"]==*file_id&&Some(document.meta["documentId"].as_str().unwrap_or(""))!=source_document).map(|document|document.meta.clone());
        if let Some(other)=other{return Err(HostError::new("RESOURCE_BUSY","所选文件已在另一标签中打开，请先处理该标签").details(json!({"file":state.registered_file_ref(project,file_id)?,"documentId":other["documentId"]})));}
    }
    Ok(file_id)
}

pub async fn relocate_prepare(state:Arc<HostState>,app:tauri::AppHandle,call:Call)->Result<Value,HostError>{
    relocation_source(&state,&call)?;
    let selected=crate::picker::pick(&app,&call,crate::picker::Request::file().title("重新定位文件")).await?;
    let Some(selected)=selected else{return Ok(json!({"plan":null}))};
    state.validate_scope(&call)?;
    tauri::async_runtime::spawn_blocking(move||prepare_relocation_selection(&state,&call,&selected)).await.map_err(|error|HostError::new("IO_ERROR",error.to_string()))?
}

/// The path is supplied only by the native picker adapter, never by IPC params.
pub fn prepare_relocation_selection(state:&HostState,call:&Call,selected:&Path)->Result<Value,HostError>{
    let _guard=state.file_lock.lock().unwrap();let project=call.project_id()?;
    let(source,meta)=relocation_source(state,call)?;let source_id=string(&source,"fileId")?;
    let target=selected.canonicalize()?;let candidate=inspect_relocation_candidate(&target)?;
    let candidate_id=existing_candidate_file(state,project,&target,meta.as_ref().and_then(|meta|meta["documentId"].as_str()))?;
    let dirty=meta.as_ref().is_some_and(|meta|meta["state"]!="clean");
    let checkpoint_hash=if dirty{Some(relocation_checkpoint(state,meta.as_ref().unwrap())?.1)}else{None};
    let can_keep=dirty&&candidate.editable()&&meta.as_ref().is_some_and(|meta|meta["readOnly"]!=true&&["utf8","utf8bom"].contains(&meta["encoding"].as_str().unwrap_or(""))&&["lf","crlf"].contains(&meta["eol"].as_str().unwrap_or("")));
    let source_path=state.registry.lock().unwrap().paths.get(source_id).ok_or_else(||HostError::new("NOT_FOUND","文件标识已失效"))?.1.to_owned();
    let plan_id=id();let expires=(chrono::Utc::now()+chrono::Duration::minutes(5)).to_rfc3339();
    let mut plan=json!({"kind":"documentRelocate","planId":plan_id,"projectId":project,"projectEpoch":call.scope["projectEpoch"],"source":source,"sourcePath":source_path,"sourceMeta":meta,
        "candidatePath":crate::state::native_encode(&target),"candidateRevision":candidate.revision,"canKeepBuffer":can_keep,"checkpointHash":checkpoint_hash,"expiresAt":expires});
    plan["digest"]=json!(digest(serde_json::to_vec(&plan)?));
    let root=state.project_root(project)?;let display=target.strip_prefix(&root).unwrap_or(&target).to_string_lossy().into_owned();
    let response=json!({"plan":{"planId":plan_id,"digest":plan["digest"],"expiresAt":expires,"source":source,"hasBuffer":meta.is_some(),"dirty":dirty,"candidate":candidate.preview(display,candidate_id,can_keep)}});
    state.plans.lock().unwrap().insert(plan_id,plan);Ok(response)
}

fn relocate_apply(state:&HostState,call:&Call)->Result<Value,HostError>{
    allowed(&call.params,&["planId","digest","choice"])?;let project=call.project_id()?;let plan_id=string(&call.params,"planId")?;
    let plan=state.plans.lock().unwrap().get(plan_id).cloned().ok_or_else(||HostError::new("STALE_VERSION","文件定位确认已过期"))?;
    if plan["kind"]!="documentRelocate"||plan["projectId"]!=project{return Err(HostError::new("PERMISSION_DENIED","文件定位确认不属于当前项目"));}
    if plan["digest"]!=call.params["digest"]||plan["projectEpoch"]!=call.scope["projectEpoch"]||plan["expiresAt"].as_str().unwrap_or("")<now().as_str(){return Err(HostError::new("STALE_VERSION","文件定位确认已变化，请重新选择"));}
    let choice=string(&call.params,"choice")?;if !["useSelected","keepBuffer"].contains(&choice){return Err(HostError::new("INVALID_ARGUMENT","请选择使用新文件或保留当前编辑"));}
    let _guard=state.file_lock.lock().unwrap();let source_id=string(&plan["source"],"fileId")?;
    state.registered_file_ref(project,source_id)?;
    if state.registry.lock().unwrap().paths.get(source_id).map(|record|record.1)!=plan["sourcePath"].as_str(){return Err(HostError::new("STALE_VERSION","原文件关联已变化，请重新选择"));}
    let previous_meta=if plan["sourceMeta"].is_object(){
        let meta=state.document_meta(string(&plan["sourceMeta"],"documentId")?)?;
        if meta!=plan["sourceMeta"]{return Err(HostError::new("STALE_VERSION","文档已继续编辑或状态已变化，请重新比较"));}Some(meta)
    }else{
        if state.documents.lock().unwrap().values().any(|document|document.meta["file"]["projectId"]==project&&document.meta["file"]["fileId"]==source_id){return Err(HostError::new("STALE_VERSION","原文件已被打开，请从该标签重新定位"));}None
    };
    let dirty=previous_meta.as_ref().is_some_and(|meta|meta["state"]!="clean");
    let checkpoint=if dirty{
        let(checkpoint,hash)=relocation_checkpoint(state,previous_meta.as_ref().unwrap())?;
        if plan["checkpointHash"]!=hash{return Err(HostError::new("STALE_VERSION","恢复稿已变化，请重新比较"));}Some(checkpoint)
    }else{None};
    let target=crate::state::native_decode(string(&plan,"candidatePath")?)?;
    let candidate=inspect_relocation_candidate(&target)?;
    if candidate.revision!=plan["candidateRevision"]{return Err(HostError::new("FILE_CHANGED","所选文件在比较后已变化，请重新定位"));}
    existing_candidate_file(state,project,&target,previous_meta.as_ref().and_then(|meta|meta["documentId"].as_str()))?;
    if choice=="keepBuffer"&&(!dirty||plan["canKeepBuffer"]!=true||!candidate.editable()){
        return Err(HostError::new("RESOURCE_BUSY","只能把未保存的完整可编辑内容关联到完整可编辑文件；当前内容仍已保留，可另存副本"));
    }
    if dirty&&(candidate.mode!="editor"||!candidate.text_complete){return Err(HostError::new("RESOURCE_LIMIT","所选文件不能完整读取比较，请先另存当前草稿；未更改原文件关联"));}
    // Native selection authorizes this single file only. Persist its FileRef
    // before changing a document/checkpoint; a failure leaves the old body intact.
    let file=state.authorized_file_ref(project,&target)?;state.persist()?;
    let document_id=previous_meta.as_ref().and_then(|meta|meta["documentId"].as_str()).map(str::to_owned).unwrap_or_else(id);
    let opened=if choice=="keepBuffer"{
        let mut meta=previous_meta.clone().unwrap();meta["file"]=file.clone();meta["baseDiskRevision"]=candidate.revision.clone();
        let mut draft=checkpoint.unwrap();draft["fileId"]=file["fileId"].clone();draft["file"]=file.clone();draft["baseDiskRevision"]=candidate.revision.clone();draft["updatedAt"]=json!(now());
        atomic_json(&checkpoint_path(state,&document_id)?,&draft)?;
        state.documents.lock().unwrap().insert(document_id.clone(),Document{meta:meta.clone()});
        json!({"mode":"editor","meta":meta,"text":draft["text"],"simplified":false})
    }else{
        let opened=match candidate.mode{
            "editor"=>{
                let meta=json!({"documentId":document_id,"file":file,"editorRevision":previous_meta.as_ref().map(|meta|meta["editorRevision"].clone()).unwrap_or(json!(0)),"baseDiskRevision":candidate.revision,
                    "encoding":candidate.encoding,"eol":candidate.eol,"state":"clean","readOnly":candidate.read_only});
                json!({"mode":"editor","meta":meta,"text":candidate.text,"simplified":candidate.simplified})
            }
            "chunked"=>{
                let cursor=state.register_cursor(json!({"kind":"chunk","projectId":project,"fileId":file["fileId"],"offset":0,"revision":candidate.revision}));
                json!({"mode":"chunked","file":file,"revision":candidate.revision,"cursor":cursor})
            }
            _=>json!({"mode":"unsupported","file":file,"reason":candidate.reason}),
        };
        let old=state.documents.lock().unwrap().remove(&document_id);
        if opened["mode"]=="editor"{state.documents.lock().unwrap().insert(document_id.clone(),Document{meta:opened["meta"].clone()});}
        if previous_meta.is_some(){
            let checkpoint=checkpoint_path(state,&document_id)?;
            if let Err(error)=fs::remove_file(checkpoint){if error.kind()!=std::io::ErrorKind::NotFound{
                let mut documents=state.documents.lock().unwrap();documents.remove(&document_id);if let Some(old)=old{documents.insert(document_id.clone(),old);}return Err(error.into());
            }}
        }
        opened
    };
    state.plans.lock().unwrap().remove(plan_id);
    state.notify_project("horizon.document.v1",&document_id,opened["meta"]["editorRevision"].as_u64().unwrap_or(0),"upsert",Some(project));
    Ok(json!({"previousFileId":source_id,"choice":choice,"file":file,"opened":opened}))
}

pub fn dispatch(state:Arc<HostState>,call:Call)->Result<Value,HostError>{
    let params=&call.params;
    if call.method=="document_open"{
        allowed(params,&["fileId","mode"])?;let project=call.project_id()?;let file_id=string(params,"fileId")?;
        let file=state.registered_file_ref(project,file_id)?;
        return crate::watch::ensure(&state,project).and_then(|_|open_document(&state,project,file_id,string(params,"mode")?)).map_err(|mut error|{
            let mut details=error.details.take().filter(Value::is_object).unwrap_or_else(||json!({}));details["file"]=file;error.details=Some(details);error
        });
    }
    if call.method=="directory_list"{crate::watch::ensure(&state,call.project_id()?)?;}
    match call.method.as_str(){
        "document_relocate_apply"=>relocate_apply(&state,&call),
        "directory_list"=>{
            allowed(params,&["directoryId","cursor","limit"])?;let project=call.project_id()?;
            let directory=match params["directoryId"].as_str(){Some(file)=>state.resolve_file(project,file)?,None=>state.project_root(project)?};
            let paths=directory_paths(&directory)?;
            let mut hash = Sha256::new();
            for (i, (path, _)) in paths.iter().enumerate() {
                if i > 0 { hash.update([0]); }
                hash.update(crate::state::native_encode(path));
            }
            let fingerprint = format!("{:x}", hash.finalize());
            let revision=u64::from_str_radix(&fingerprint[..12],16).unwrap();
            let offset=if let Some(cursor)=params["cursor"].as_str(){let cursors=state.cursors.lock().unwrap();let page=cursors.get(cursor).ok_or_else(||HostError::new("STALE_CURSOR","目录分页已失效"))?;if page["fingerprint"]!=fingerprint||page["projectId"]!=project||page["directory"]!=crate::state::native_encode(&directory){return Err(HostError::new("STALE_CURSOR","目录已变化"));}page["offset"].as_u64().unwrap_or(0) as usize}else{0};
            let limit=params["limit"].as_u64().unwrap_or(200).clamp(1,1000)as usize;
            let mut file_ref = state.file_ref_mapper(project);
            let entries=paths.iter().skip(offset).take(limit).map(|(p, kind)|directory_entry(p, *kind, &mut file_ref)).collect::<Result<Vec<_>,_>>()?;
            let next=if offset+entries.len()<paths.len(){Some(state.register_cursor(json!({"kind":"directory","fingerprint":fingerprint,"projectId":project,"directory":crate::state::native_encode(&directory),"offset":offset+entries.len()})))}else{None};
            state.persist_paths()?;Ok(json!({"directoryRevision":revision,"entries":entries,"nextCursor":next,"truncated":false}))
        }
        "file_stat"=>{
            allowed(params, &["fileId"])?;
            let project = call.project_id()?;
            let file_id = string(params, "fileId")?;
            let path = state.resolve_file(project, file_id)?;
            let rev = disk_revision(&path)?;
            let display_path = path.strip_prefix(state.project_root(project)?).ok().map(|p| p.to_string_lossy());
            Ok(json!({"revision":rev,"kind":if path.is_dir(){"directory"}else{"file"},
                "displayPath":display_path,"confirmationDigest":trash_digest(file_id, &path, &rev)}))
        }
        "file_create"=>{
            allowed(params,&["parentEntryId","name","kind"])?;let project=call.project_id()?;let name=string(params,"name")?;validate_name(name)?;
            let parent=match params["parentEntryId"].as_str(){Some(file)=>state.resolve_file(project,file)?,None=>state.project_root(project)?};
            let path=parent.join(name);crate::state::ensure_inside(&state.project_root(project)?,&path)?;
            match string(params,"kind")?{"file"=>{fs::OpenOptions::new().create_new(true).write(true).open(&path)?.sync_all()?;},"directory"=>fs::create_dir(&path)?,_=>return Err(HostError::new("INVALID_ARGUMENT","未知文件类型"))};
            let result=entry(&state,project,&path)?;state.persist()?;state.notify_file(project,project,1,Some(&parent));Ok(result)
        }
        "file_rename"=>{
            allowed(params,&["entryId","newName","expectedRevision","recoveryFileIds"])?;let _guard=state.file_lock.lock().unwrap();let project=call.project_id()?;let file_id=string(params,"entryId")?;let path=state.resolve_file(project,file_id)?;
            let root = state.project_root(project)?;
            if path == root || !path.starts_with(&root) {
                return Err(HostError::new("PERMISSION_DENIED","只能重命名项目内的文件和目录"));
            }
            let name=string(params,"newName")?;validate_name(name)?;check_revision(&path,&params["expectedRevision"])?;
            let target=path.with_file_name(name);
            if target==path{return entry(&state,project,&path);}
            let same_file={#[cfg(unix)]{use std::os::unix::fs::MetadataExt;match(fs::symlink_metadata(&path),fs::symlink_metadata(&target)){(Ok(a),Ok(b))=>a.dev()==b.dev()&&a.ino()==b.ino(),_=>false}}#[cfg(windows)]{fs::canonicalize(&path).ok().zip(fs::canonicalize(&target).ok()).is_some_and(|(a,b)|a==b)}#[cfg(not(any(unix,windows)))]{false}};
            if !same_file && fs::symlink_metadata(&target).is_ok() {
                return Err(HostError::new("FILE_LOCKED","已存在同名文件或目录，请换一个名称"));
            }
            let documents = state.open_documents(Some(project));
            let mut registry = state.registry.lock().unwrap();
            // Only matching source entries displace IDs under a deleted folder.
            let displaces = |dest: &Path| dest.strip_prefix(&target).is_ok_and(|relative| {
                relative.as_os_str().is_empty() || registry.paths.id_for(project, &crate::state::native_encode(&path.join(relative))).is_some()
            });
            if let Some(drafts) = params["recoveryFileIds"].as_array() {
                for id in drafts.iter().filter_map(Value::as_str) {
                    let Some((owner, encoded)) = registry.paths.get(id) else { continue };
                    if owner == project && displaces(&crate::state::native_decode(encoded)?) {
                        return Err(HostError::new("RESOURCE_BUSY","目标路径有待恢复的草稿，请先处理草稿"));
                    }
                }
            }
            let mut moved = Vec::new();
            for doc in &documents {
                let Some(id) = doc["fileId"].as_str() else { continue };
                let Some((_, encoded)) = registry.paths.get(id) else { continue };
                let open = crate::state::native_decode(encoded)?;
                if open.starts_with(&path) {
                    if doc["state"] != "clean" {
                        return Err(HostError::new("RESOURCE_BUSY","此路径内有未保存编辑，请先保存或关闭编辑"));
                    }
                    moved.push((string(doc, "documentId")?, id));
                } else if displaces(&open) {
                    return Err(HostError::new("RESOURCE_BUSY","目标路径仍有打开的文档，请先关闭标签"));
                }
            }
            if same_file{let temporary=path.with_file_name(format!(".horizon-rename-{}",id()));rename_exclusive(&path,&temporary)?;if let Err(error)=rename_exclusive(&temporary,&target){let _=rename_exclusive(&temporary,&path);return Err(error);}}
            else{rename_exclusive(&path,&target)?;}
            let displaced = registry.relocate_paths(project, &path, &target)?;
            drop(registry);
            let mut result = entry(&state, project, &target)?;
            if !displaced.is_empty() { result["displacedEntryIds"] = json!(displaced); }
            for (document_id, file_id) in moved {
                let file = state.registered_file_ref(project, file_id)?;
                if let Some(d) = state.documents.lock().unwrap().get_mut(document_id) {
                    d.meta["file"] = file;
                }
            }
            state.persist()?;state.notify_file(project,project,1,target.parent());Ok(result)
        }
        "file_trash"=>{
            allowed(params,&["entryId","expectedRevision","confirmationDigest"])?;let _guard=state.file_lock.lock().unwrap();let project=call.project_id()?;let file_id=string(params,"entryId")?;let path=state.resolve_file(project,file_id)?;
            let rev=check_revision(&path,&params["expectedRevision"])?;
            if params["confirmationDigest"]!=trash_digest(file_id,&path,&rev){return Err(HostError::new("STALE_VERSION","删除确认已失效"));}
            if path==state.project_root(project)?||state.dirty_documents(Some(project)).iter().any(|m|state.resolve_file(project,m["fileId"].as_str().unwrap_or("")).is_ok_and(|p|p.starts_with(&path))){return Err(HostError::new("RESOURCE_BUSY","不能删除项目根目录或未保存文档"));}
            let mut trash=trash::TrashContext::new();
            #[cfg(target_os="macos")]{use trash::macos::{DeleteMethod,TrashContextExtMacos};trash.set_delete_method(DeleteMethod::NsFileManager);}
            // Move through the native file manager; Finder AppleEvents can stall
            // for minutes while their automation request waits for a response.
            trash.delete(&path).map_err(|e|HostError::new("IO_ERROR",format!("移至废纸篓失败：{e}")))?;
            state.notify_file(project,project,1,path.parent());Ok(json!({"trashed":true}))
        }
        "document_mark_dirty"=>{
            allowed(params,&["documentId","editorRevision","dirty"])?;let(doc_id,meta)=document_metadata(&state,&call)?;let rev=revision(params,"editorRevision")?;
            if rev<meta["editorRevision"].as_u64().unwrap(){return Err(HostError::new("STALE_VERSION","编辑版本已过期"));}
            let dirty=params["dirty"].as_bool().ok_or_else(||HostError::new("INVALID_ARGUMENT","dirty 必须为布尔值"))?;
            if !dirty{let checkpoint=checkpoint_path(&state,&doc_id)?;if checkpoint.exists(){let saved:Value=serde_json::from_slice(&fs::read(&checkpoint)?)?;if saved["editorRevision"].as_u64().unwrap_or(u64::MAX)<=rev{fs::remove_file(checkpoint)?;}}}
            let mut docs=state.documents.lock().unwrap();let d=docs.get_mut(&doc_id).unwrap();d.meta["editorRevision"]=json!(rev);d.meta["state"]=json!(if dirty{"dirty"}else{"clean"});Ok(json!({"revision":rev}))
        }
        "document_checkpoint"=>{
            allowed(params,&["documentId","editorRevision","baseDiskRevision","text","selection"])?;let(doc_id,meta)=document_metadata(&state,&call)?;let rev=revision(params,"editorRevision")?;let text=string(params,"text")?;
            if text.len()>CHECKPOINT_LIMIT{return Err(HostError::new("RESOURCE_LIMIT","恢复稿超过16 MiB"));}
            let used=fs::read_dir(state.data_dir().join("recovery"))?.try_fold(0u64,|sum,item|->Result<u64,HostError>{let entry=item?;let bytes=entry.metadata()?.len();Ok(sum+bytes)})?;
            let previous=fs::metadata(checkpoint_path(&state,&doc_id)?).map_or(0,|m|m.len());
            if used.saturating_sub(previous)+text.len()as u64>256*1024*1024{return Err(HostError::new("RESOURCE_LIMIT","恢复稿总空间达到256 MiB，请保存或明确清理旧稿"));}
            if rev<meta["editorRevision"].as_u64().unwrap(){return Err(HostError::new("STALE_VERSION","编辑版本已过期"));}
            let checkpoint_id=doc_id.clone();let value=json!({"checkpointId":checkpoint_id,"documentId":doc_id,"projectId":call.project_id()?,"fileId":meta["file"]["fileId"],"file":meta["file"],"editorRevision":rev,"baseDiskRevision":params["baseDiskRevision"],"text":text,"selection":params["selection"],"encoding":meta["encoding"],"eol":meta["eol"],"updatedAt":now(),"byteCount":text.len().to_string()});
            atomic_json(&checkpoint_path(&state,&checkpoint_id)?,&value)?;
            let mut docs=state.documents.lock().unwrap();if let Some(d)=docs.get_mut(&doc_id){if rev>=d.meta["editorRevision"].as_u64().unwrap(){d.meta["editorRevision"]=json!(rev);d.meta["state"]=json!("dirty");}}
            Ok(json!({"checkpointId":checkpoint_id,"editorRevision":rev}))
        }
        "document_save"|"document_save_as"=>{
            let save_as=call.method=="document_save_as";
            allowed(params,if save_as{&["documentId","editorRevision","text","encoding","eol","destinationSelectionToken","name","expectedDestinationRevision"]}else{&["documentId","editorRevision","expectedDiskRevision","text","encoding","eol"]})?;
            let _guard=state.file_lock.lock().unwrap();let(doc_id,meta)=document_metadata(&state,&call)?;let rev=revision(params,"editorRevision")?;
            if !save_as&&meta["readOnly"]==true{return Err(HostError::new("PERMISSION_DENIED","此文档只读，请规范化另存"));}
            let text=string(params,"text")?;if text.len()>CHECKPOINT_LIMIT{return Err(HostError::new("RESOURCE_LIMIT","保存内容超过16 MiB"));}
            let bytes=encode(text,string(params,"encoding")?,string(params,"eol")?)?;
            let target=if save_as{let name=string(params,"name")?;validate_name(name)?;let dir=state.resolve_selection(string(params,"destinationSelectionToken")?)?;let p=if dir.is_dir(){dir.join(name)}else{dir};if p.try_exists()?{check_revision(&p,&params["expectedDestinationRevision"])?;}else if !params["expectedDestinationRevision"].is_null(){return Err(HostError::new("FILE_CHANGED","另存目标已变化"));}p}else{let original=state.resolve_file(call.project_id()?,string(&meta["file"],"fileId")?)?;check_revision(&original,&params["expectedDiskRevision"])?;original};
            if fs::symlink_metadata(&target).is_ok_and(|m|m.is_symlink()){return Err(HostError::new("PERMISSION_DENIED","保存不能替换符号链接"));}
            let expected=if save_as{if params["expectedDestinationRevision"].is_null(){None}else{Some(&params["expectedDestinationRevision"])}}else{Some(&params["expectedDiskRevision"])};
            conditional_replace(&state,&doc_id,&target,&bytes,expected)?;let disk=disk_revision(&target)?;
            let file=state.authorized_file_ref(call.project_id()?,&target)?;
            if !save_as{let mut docs=state.documents.lock().unwrap();if let Some(d)=docs.get_mut(&doc_id){if d.meta["editorRevision"].as_u64().unwrap()<=rev{d.meta["editorRevision"]=json!(rev);d.meta["state"]=json!("clean");}d.meta["baseDiskRevision"]=disk.clone();d.meta["encoding"]=params["encoding"].clone();d.meta["eol"]=params["eol"].clone();}}
            let checkpoint=checkpoint_path(&state,&doc_id)?;if !save_as&&checkpoint.exists(){let saved:Value=serde_json::from_slice(&fs::read(&checkpoint)?)?;if saved["editorRevision"].as_u64().unwrap_or(u64::MAX)<=rev{fs::remove_file(checkpoint)?;}}
            state.persist()?;if !save_as{state.notify_project("horizon.document.v1",&doc_id,rev,"upsert",Some(call.project_id()?));}
            state.notify_file(call.project_id()?,file["fileId"].as_str().unwrap(),rev,if save_as{target.parent()}else{None});
            let result=json!({"savedEditorRevision":rev,"diskRevision":disk,"recoveryCheckpointId":null});if save_as{Ok(json!({"file":file,"result":result}))}else{Ok(result)}
        }
        "document_reload"=>{
            allowed(params,&["documentId","expectedEditorRevision","expectedDiskRevision","discardLocal"])?;let(doc_id,meta,path)=document(&state,&call)?;
            if meta["editorRevision"]!=params["expectedEditorRevision"]{return Err(HostError::new("STALE_VERSION","文档已继续编辑"));}
            if meta["state"]!="clean"&&params["discardLocal"]!=true{return Err(HostError::new("RESOURCE_BUSY","重载需要明确放弃本地编辑"));}
            check_revision(&path,&params["expectedDiskRevision"])?;let original=state.documents.lock().unwrap().remove(&doc_id);
            let mut result=match open_document(&state,call.project_id()?,string(&meta["file"],"fileId")?,"auto"){Ok(result)=>result,Err(error)=>{if let Some(original)=original{state.documents.lock().unwrap().insert(doc_id,original);}return Err(error);}};
            let checkpoint=checkpoint_path(&state,&doc_id)?;if checkpoint.exists(){fs::remove_file(checkpoint)?;}
            if result["mode"]=="editor"{let new_id=result["meta"]["documentId"].as_str().unwrap().to_owned();let mut docs=state.documents.lock().unwrap();let mut d=docs.remove(&new_id).unwrap();d.meta["documentId"]=json!(doc_id);d.meta["editorRevision"]=params["expectedEditorRevision"].clone();result["meta"]=d.meta.clone();docs.insert(doc_id,d);}Ok(result)
        }
        "document_close"=>{
            allowed(params,&["documentId","expectedEditorRevision","decision"])?;let(doc_id,meta)=document_metadata(&state,&call)?;
            if meta["editorRevision"]!=params["expectedEditorRevision"]{return Err(HostError::new("STALE_VERSION","文档已继续编辑"));}
            let decision=string(params,"decision")?;if decision!="discard"&&(decision!="saved"||meta["state"]!="clean"){return Err(HostError::new("RESOURCE_BUSY","文档尚未保存"));}
            state.documents.lock().unwrap().remove(&doc_id);if decision=="discard"{let path=checkpoint_path(&state,&doc_id)?;if path.exists(){fs::remove_file(path)?;}}Ok(json!({"closed":true}))
        }
        "file_read_chunk"=>read_chunk(&state,&call),
        "document_disk_read"=>{
            allowed(params,&["documentId"])?;let(_,_,path)=document(&state,&call)?;
            if fs::metadata(&path)?.len()>CHECKPOINT_LIMIT as u64{return Err(HostError::new("RESOURCE_LIMIT","磁盘内容超过可比较大小"));}
            let before=disk_revision(&path)?;let bytes=fs::read(&path)?;let current=check_revision(&path,&before)?;
            if digest(&bytes)!=current["contentHash"]{return Err(HostError::new("FILE_CHANGED","读取比较内容时磁盘文件已变化，请重新比较"));}
            let(text,encoding)=decode(&bytes)?;Ok(json!({"text":text,"revision":current,"encoding":encoding,"eol":eol(&text)}))
        }
        "document_versions"=>{
            allowed(params,&["documentId"])?;
            let (document_id,_,_)=document(&state,&call)?;
            let directory=state.data_dir().join("save-backups");
            let mut items = if directory.exists() { backup_versions(&directory)? } else { Vec::new() };
            items.retain(|meta| meta["documentId"] == document_id);
            Ok(json!({"items":items}))
        }
        "document_version_read"=>{allowed(params,&["documentId","versionId"])?;let(document_id,_,_)=document(&state,&call)?;let version=string(params,"versionId")?;if uuid::Uuid::parse_str(version).is_err(){return Err(HostError::new("INVALID_ARGUMENT","无效保存版本"));}let directory=state.data_dir().join("save-backups");let meta:Value=serde_json::from_slice(&fs::read(directory.join(format!("{version}.json")))?)?;if meta["documentId"]!=document_id{return Err(HostError::new("PERMISSION_DENIED","保存版本不属于此文档"));}let(text,encoding)=decode(&fs::read(directory.join(format!("{version}.bin")))?)?;Ok(json!({"text":text,"encoding":encoding,"eol":eol(&text),"diskRevision":meta["diskRevision"]}))}
        "document_proposal_get"=>{allowed(params,&["proposalId"])?;let proposal=state.plans.lock().unwrap().get(string(params,"proposalId")?).cloned().ok_or_else(||HostError::new("NOT_FOUND","修改提案已过期"))?;let meta=state.document_meta(string(&proposal,"documentId")?)?;if meta["file"]["projectId"]!=call.project_id()?{return Err(HostError::new("PERMISSION_DENIED","提案属于其他项目"));}Ok(proposal)}
        "document_proposal_result"=>{allowed(params,&["proposalId","expectedEditorRevision","editorRevision","applied"])?;let mut plans=state.plans.lock().unwrap();let proposal=plans.get_mut(string(params,"proposalId")?).ok_or_else(||HostError::new("NOT_FOUND","修改提案已过期"))?;if proposal["expectedEditorRevision"]!=params["expectedEditorRevision"]{return Err(HostError::new("STALE_VERSION","提案编辑基线不同"));}let meta=state.document_meta(string(proposal,"documentId")?)?;if meta["file"]["projectId"]!=call.project_id()?{return Err(HostError::new("PERMISSION_DENIED","提案属于其他项目"));}let rev=revision(params,"editorRevision")?;if params["applied"]==true&&rev<=revision(params,"expectedEditorRevision")?{return Err(HostError::new("INVALID_ARGUMENT","应用后编辑版本必须递增"));}proposal["state"]=json!(if params["applied"]==true{"applied"}else{"rejected"});proposal["editorRevision"]=json!(rev);Ok(json!({"proposalId":params["proposalId"],"state":proposal["state"],"editorRevision":rev}))}
        "recovery_list"=>{
            allowed(params,&["projectId"])?;
            list_recovery(&state, params["projectId"].as_str())
        }
        "recovery_read"=>{allowed(params,&["checkpointId"])?;Ok(serde_json::from_slice(&fs::read(checkpoint_path(&state,string(params,"checkpointId")?)?)?)?)}
        "recovery_resolve"=>{allowed(params,&["checkpointId","replacementDocumentId"])?;let old_id=string(params,"checkpointId")?;let new_id=string(params,"replacementDocumentId")?;if old_id==new_id{return Ok(json!({"resolved":true}));}let old_path=checkpoint_path(&state,old_id)?;let old:Value=serde_json::from_slice(&fs::read(&old_path)?)?;let new:Value=serde_json::from_slice(&fs::read(checkpoint_path(&state,new_id)?)?)?;let meta=state.document_meta(new_id)?;if old["projectId"]!=new["projectId"]||old["fileId"]!=new["fileId"]||old["text"]!=new["text"]||old["baseDiskRevision"]!=new["baseDiskRevision"]||new["editorRevision"]!=meta["editorRevision"]{return Err(HostError::new("STALE_VERSION","新恢复稿尚未完整接替旧稿"));}fs::remove_file(old_path)?;Ok(json!({"resolved":true}))}
        "recovery_export"=>{
            allowed(params,&["checkpointId","expectedEditorRevision","destinationSelectionToken","name"])?;let checkpoint=string(params,"checkpointId")?;let data:Value=serde_json::from_slice(&fs::read(checkpoint_path(&state,checkpoint)?)?)?;
            if data["editorRevision"]!=params["expectedEditorRevision"]{return Err(HostError::new("STALE_VERSION","恢复稿已变化"));}let name=string(params,"name")?;validate_name(name)?;let directory=state.resolve_selection(string(params,"destinationSelectionToken")?)?;let path=if directory.is_dir(){directory.join(name)}else{directory};
            let text=string(&data,"text")?;let mut file=fs::OpenOptions::new().write(true).create_new(true).open(path)?;file.write_all(text.as_bytes())?;file.sync_all()?;
            let receipt=json!({"exportReceiptId":id(),"checkpointId":checkpoint,"editorRevision":data["editorRevision"],"bytesWritten":text.len().to_string()});atomic_json(&state.data_dir().join("exports").join(format!("{}.json",receipt["exportReceiptId"].as_str().unwrap())),&receipt)?;Ok(receipt)
        }
        "file_reveal"|"file_open_external"=>{
            allowed(params,&["fileId"])?;let path=state.resolve_file(call.project_id()?,string(params,"fileId")?)?;
            #[cfg(windows)] {
                let result = if call.method == "file_reveal" {
                    tauri_plugin_opener::reveal_item_in_dir(&path)
                } else {
                    tauri_plugin_opener::open_path(&path, None::<&str>)
                };
                result.map_err(|error| HostError::new("IO_ERROR", format!("系统打开操作失败：{error}")))?;
            }
            #[cfg(not(windows))] {
                let mut cmd=std::process::Command::new("/usr/bin/open");if call.method=="file_reveal"{cmd.arg("-R");}let status=cmd.arg(&path).status()?;if !status.success(){return Err(HostError::new("IO_ERROR","系统打开操作失败"));}
            }
            Ok(json!({"opened":true}))
        }
        "image_read"=>{
            allowed(params,&["fileId"])?;let path=state.resolve_file(call.project_id()?,string(params,"fileId")?)?;if fs::metadata(&path)?.len()>16*1024*1024{return Err(HostError::new("RESOURCE_LIMIT","图片超过16 MiB"));}let bytes=fs::read(&path)?;
            let format=image::guess_format(&bytes).map_err(|_|HostError::new("INVALID_ARGUMENT","图片格式不支持"))?;let media=match format{image::ImageFormat::Png=>"image/png",image::ImageFormat::Jpeg=>"image/jpeg",image::ImageFormat::WebP=>"image/webp",_=>return Err(HostError::new("INVALID_ARGUMENT","仅支持静态PNG/JPEG/WebP"))};
            let cursor=std::io::Cursor::new(&bytes);let animated=match format{image::ImageFormat::Png=>image::codecs::png::PngDecoder::new(cursor).map_err(|e|HostError::new("IO_ERROR",e.to_string()))?.is_apng().map_err(|e|HostError::new("IO_ERROR",e.to_string()))?,image::ImageFormat::WebP=>image::codecs::webp::WebPDecoder::new(cursor).map_err(|e|HostError::new("IO_ERROR",e.to_string()))?.has_animation(),_=>false};if animated{return Err(HostError::new("INVALID_ARGUMENT","仅支持静态PNG/JPEG/WebP"));}
            let(width,height)=image::ImageReader::with_format(std::io::Cursor::new(&bytes),format).into_dimensions().map_err(|e|HostError::new("IO_ERROR",e.to_string()))?;if u64::from(width)*u64::from(height)>16_777_216||width>8192||height>8192{return Err(HostError::new("RESOURCE_LIMIT","图片预览上限为1600万像素、单边8192像素"));}
            Ok(json!({"dataUrl":format!("data:{media};base64,{}",STANDARD.encode(bytes)),"mediaType":media,"width":width,"height":height}))
        }
        _=>Err(HostError::new("NOT_FOUND","未知文件方法")),
    }
}

fn read_chunk(state:&HostState,call:&Call)->Result<Value,HostError>{
    let params=&call.params;allowed(params,&["fileId","cursor","limitBytes"])?;
    let cursor=state.cursors.lock().unwrap().get(string(params,"cursor")?).cloned().ok_or_else(||HostError::new("STALE_CURSOR","读取位置已失效"))?;
    if cursor["kind"]!="chunk"||cursor["fileId"]!=params["fileId"]||cursor["projectId"]!=call.project_id()?{return Err(HostError::new("PERMISSION_DENIED","读取位置不属于此文件"));}
    let path=state.resolve_file(call.project_id()?,string(params,"fileId")?)?;
    let mut file=open_chunk_file(&path)?;
    let rev=chunk_revision(&file)?;
    if rev!=cursor["revision"]{return Err(chunk_changed());}
    let start=cursor["offset"].as_u64().unwrap_or(0);
    let length=params["limitBytes"].as_u64().unwrap_or(256*1024).clamp(16,1024*1024)as usize;
    let mut bom=[0;3];let header_len=file.read(&mut bom)?;let utf16=header_len>=2&&(bom[..2]==[0xff,0xfe]||bom[..2]==[0xfe,0xff]);
    file.seek(SeekFrom::Start(start))?;let mut bytes=Vec::with_capacity(length);
    (&mut file).take(length as u64).read_to_end(&mut bytes)?;
    finish_chunk(&path,&file,&rev)?;
    let(text,consumed)=if utf16{
        if bytes.len()%2!=0{bytes.pop();}let prefix=if start==0{2}else{0};let little=bom[0]==0xff;
        if bytes.len()>prefix+2{let n=bytes.len();let last=if little{u16::from_le_bytes([bytes[n-2],bytes[n-1]])}else{u16::from_be_bytes([bytes[n-2],bytes[n-1]])};if(0xd800..=0xdbff).contains(&last){bytes.truncate(n-2);}}
        let units:Vec<_>=bytes[prefix..].chunks_exact(2).map(|c|if little{u16::from_le_bytes([c[0],c[1]])}else{u16::from_be_bytes([c[0],c[1]])}).collect();(String::from_utf16(&units).map_err(|_|HostError::new("ENCODING_UNSUPPORTED","UTF-16 解码失败"))?,bytes.len())
    }else{
        let prefix=if start==0&&bytes.starts_with(&[0xef,0xbb,0xbf]){3}else{0};
        match std::str::from_utf8(&bytes[prefix..]){Ok(text)=>(text.to_owned(),bytes.len()),Err(e)if e.error_len().is_none()=>{let n=prefix+e.valid_up_to();(String::from_utf8(bytes[prefix..n].to_vec()).unwrap(),n)},Err(_)=>return Err(HostError::new("ENCODING_UNSUPPORTED","文本不是有效UTF-8"))}
    };
    if consumed==0{return Err(HostError::new("ENCODING_UNSUPPORTED","文件末尾的字符不完整"));}
    let end=start+consumed as u64;let next=if end<rev["byteLength"].as_str().unwrap().parse::<u64>().unwrap(){let mut updated=cursor;updated["offset"]=json!(end);Some(state.register_cursor(updated))}else{None};
    Ok(json!({"text":text,"byteStart":start.to_string(),"byteEnd":end.to_string(),"nextCursor":next,"revision":rev}))
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn directory_order_matches_page_fingerprints() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in ["α", "z", "folder10", "folder2"] { fs::create_dir(root.join(name)).unwrap(); }
        for name in ["!a", "A", "zz", "中文.txt", "001"] { fs::write(root.join(name), b"x").unwrap(); }
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("z"), root.join("link")).unwrap();
        let mut expected: Vec<_> = fs::read_dir(root).unwrap().map(|e| e.unwrap().path()).collect();
        expected.sort_by(|a,b| b.is_dir().cmp(&a.is_dir()).then_with(|| a.file_name().cmp(&b.file_name())));
        let listing = directory_paths(root).unwrap();
        assert_eq!(listing.iter().map(|(p, _)| p).collect::<Vec<_>>(), expected.iter().collect::<Vec<_>>());
        for (path, kind) in listing {
            let describe = |kind| directory_entry(&path, kind, |_| Ok(json!({"fileId":"file"}))).unwrap();
            assert_eq!(describe(kind), describe(None));
        }
    }

    #[test]
    fn editor_revision_matches_disk_bytes_and_refuses_size_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("example");
        for data in [b"".as_slice(), b"\xef\xbb\xbfA\r\n", b"\xff\xfeX\0", b"binary\0bytes"] {
            fs::write(&path, data).unwrap();
            let metadata = fs::metadata(&path).unwrap();
            let (revision, bytes) = read_for_editor(&path, &metadata, false).unwrap();
            assert_eq!(bytes, data);
            assert_eq!(revision, disk_revision(&path).unwrap());
            fs::write(&path, [b'a'; 128]).unwrap();
            assert_eq!(read_for_editor(&path, &metadata, false).unwrap_err().code, "FILE_CHANGED");
        }
        assert_eq!(eol("one\r\r\ntwo"), "mixed");
        assert_eq!(eol("one\rtwo"), "mixed");
    }
    #[test]fn unicode_round_trips(){for encoding in ["utf8","utf8bom","utf16le","utf16be"]{let bytes=encode("你好 😀\nend\n",encoding,"crlf").unwrap();let(text,actual)=decode(&bytes).unwrap();assert_eq!(actual,encoding);assert_eq!(text,"你好 😀\r\nend\r\n");}}
    #[test]fn detect_mixed_lines(){assert_eq!(eol("a\r\nb\n"),"mixed");assert_eq!(eol("a\r\n"),"crlf");}
    #[test]fn revision_detects_same_size_change(){let d=tempfile::tempdir().unwrap();let p=d.path().join("a");fs::write(&p,"one").unwrap();let old=disk_revision(&p).unwrap();fs::write(&p,"two").unwrap();assert_eq!(check_revision(&p,&old).unwrap_err().code,"FILE_CHANGED");}
    #[test]fn invalid_names_cannot_escape(){for name in ["../a","a/b","", "..","a\0b"]{assert!(validate_name(name).is_err());}}
    #[cfg(windows)]
    #[test]
    fn windows_storage_roundtrip() {
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path().join("app-data");
        let state = HostState::new(data.clone()).unwrap();
        state.persist().unwrap();
        assert!(HostState::new(data).is_ok());
        let path = directory.path().join("文件 name.txt");
        conditional_replace(&state, "test-document", &path, b"first", None).unwrap();
        let before = disk_revision(&path).unwrap();
        conditional_replace(&state, "test-document", &path, b"saved", Some(&before)).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"saved");
        assert!(conditional_replace(&state, "test-document", &path, b"clobber", None).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"saved");
        let existing = directory.path().join("existing.txt");
        fs::write(&existing, b"keep").unwrap();
        assert!(rename_exclusive(&path, &existing).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"saved");
        assert_eq!(fs::read(&existing).unwrap(), b"keep");
        let renamed = directory.path().join("renamed.txt");
        rename_exclusive(&path, &renamed).unwrap();
        assert_eq!(fs::read(&renamed).unwrap(), b"saved");
        let folder = directory.path().join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("child.txt"), b"child").unwrap();
        let moved_folder = directory.path().join("moved-folder");
        rename_exclusive(&folder, &moved_folder).unwrap();
        assert_eq!(fs::read(moved_folder.join("child.txt")).unwrap(), b"child");
        for name in [r"..\escape", r"nested\file", "file:stream", "C:drive", "a?b", "a*b", "a|b", "a<b", "a>b", "a\"b", "trailing.", "trailing ", "CON", "nul.txt", "AUX", "PRN", "COM1", "LPT9.txt", "COM¹.txt", "LPT²"] {
            assert!(validate_name(name).is_err(), "accepted {name:?}");
        }
        for name in ["文件 name.txt", ".gitignore", "normal.txt", "COM10.txt", "auxiliary.txt"] {
            validate_name(name).unwrap();
        }
    }

}
