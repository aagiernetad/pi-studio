//! Fixed parsers and snapshot-only Node tests in an ephemeral Windows AppContainer.
//! No shell, project paths, application storage, network capabilities or inherited environment.
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, Read, Write},
    mem::{size_of, zeroed},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::PathBuf,
    ptr::{null, null_mut},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::ConvertSidToStringSidW, Isolation::*, *},
    System::{Com::CoTaskMemFree, JobObjects::*, Pipes::CreatePipe, Threading::*},
};

type Result<T> = std::result::Result<T, &'static str>;
const OUTPUT_LIMIT: usize = 12 * 1024;
// Source arrives only over stdin. These constructors compile without linking or running it.
const TYPESCRIPT_CHECK: &str = "const fs=require('node:fs'),m=require('node:module'),vm=require('node:vm');try{const js=m.stripTypeScriptTypes(fs.readFileSync(0,'utf8'),{mode:'transform'});if(process.argv[1]==='module')new vm.SourceTextModule(js);else new vm.Script(m.wrap(js));}catch(e){if(e instanceof SyntaxError||e.code==='ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'){console.error(e.stack);process.exitCode=1;}else process.exitCode=2;}";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    node: PathBuf,
    #[serde(default)]
    source: String,
    format: String,
    #[serde(default = "javascript")]
    language: String,
    #[serde(default)]
    files: Vec<Snapshot>,
    #[serde(default)]
    tests: Vec<String>,
    #[serde(default)]
    entry: Option<String>,
    #[serde(default)]
    args: Vec<String>,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    path: String,
    text: String,
}

fn javascript() -> String {
    "javascript".into()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    valid: bool,
    diagnostic: String,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<u32>,
}

fn snapshot_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 240
        && path.split('/').all(|part| {
            let stem = part.split('.').next().unwrap_or("").to_uppercase();
            let numbered_device = stem
                .strip_prefix("COM")
                .or_else(|| stem.strip_prefix("LPT"))
                .is_some_and(|suffix| {
                    ["1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³"].contains(&suffix)
                });
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with(['.', ' '])
                && !part
                    .chars()
                    .any(|c| c.is_control() || "\\:\"<>|?*".contains(c))
                && !["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
                && !numbered_device
        })
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}
fn quote_arg(arg: &str) -> String {
    let mut quoted = String::from("\"");
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
            quoted.push('"');
            backslashes = 0;
        } else {
            quoted.push_str(&"\\".repeat(backslashes));
            quoted.push(ch);
            backslashes = 0;
        }
    }
    quoted.push_str(&"\\".repeat(backslashes * 2));
    quoted.push('"');
    quoted
}
fn checked(ok: i32) -> Result<()> {
    if ok == 0 {
        Err("CHECK_UNAVAILABLE")
    } else {
        Ok(())
    }
}
unsafe fn owned(handle: HANDLE) -> Result<OwnedHandle> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        Err("CHECK_UNAVAILABLE")
    } else {
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }
}

struct Profile {
    name: Vec<u16>,
    sid: PSID,
    directory: String,
}
impl Profile {
    fn create() -> Result<Self> {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "CHECK_UNAVAILABLE")?
            .as_nanos();
        let name = wide(&format!("PiStudio.Check.{}.{nonce}", std::process::id()));
        let mut sid = null_mut();
        if unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                name.as_ptr(),
                name.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        } < 0
        {
            return Err("CHECK_UNAVAILABLE");
        }
        let mut profile = Self {
            name,
            sid,
            directory: String::new(),
        };
        unsafe {
            let mut sid_text = null_mut();
            checked(ConvertSidToStringSidW(sid, &mut sid_text))?;
            let mut folder = null_mut();
            let status = GetAppContainerFolderPath(sid_text, &mut folder);
            LocalFree(sid_text.cast());
            if status < 0 {
                return Err("CHECK_UNAVAILABLE");
            }
            let mut length = 0;
            while *folder.add(length) != 0 {
                length += 1;
            }
            profile.directory =
                String::from_utf16_lossy(std::slice::from_raw_parts(folder, length));
            CoTaskMemFree(folder.cast());
        }
        Ok(profile)
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        unsafe {
            FreeSid(self.sid);
            DeleteAppContainerProfile(self.name.as_ptr());
        }
    }
}

struct Attributes {
    storage: Vec<usize>,
}
impl Attributes {
    fn pointer(&self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_ptr().cast_mut().cast()
    }
    fn new() -> Result<Self> {
        let mut size = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size);
        }
        if size == 0 {
            return Err("CHECK_UNAVAILABLE");
        }
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        checked(unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), 2, 0, &mut size)
        })?;
        Ok(Self { storage })
    }
    fn set<T>(&self, kind: u32, value: &T) -> Result<()> {
        checked(unsafe {
            UpdateProcThreadAttribute(
                self.pointer(),
                0,
                kind as usize,
                (value as *const T).cast(),
                size_of::<T>(),
                null_mut(),
                null(),
            )
        })
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe {
            DeleteProcThreadAttributeList(self.pointer());
        }
    }
}

fn pipe() -> Result<(OwnedHandle, OwnedHandle)> {
    let security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    let (mut read, mut write) = (null_mut(), null_mut());
    checked(unsafe { CreatePipe(&mut read, &mut write, &security, 0) })?;
    unsafe { Ok((owned(read)?, owned(write)?)) }
}

fn check(request: Request, cancelled: &AtomicBool) -> Result<Report> {
    if cancelled.load(Ordering::Acquire) {
        return Err("CHECK_ABORTED");
    }
    let testing = !request.tests.is_empty();
    let running = request.entry.is_some();
    if request.source.len() > 64 * 1024
        || !["module", "commonjs"].contains(&request.format.as_str())
        || !["javascript", "typescript"].contains(&request.language.as_str())
        || !request.node.is_absolute()
        || !request
            .node
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("node.exe"))
        || (testing && running)
    {
        return Err("INVALID_PARAMS");
    }
    if testing || running {
        let mut names = std::collections::HashSet::new();
        let args_valid = request.args.len() <= 8
            && request
                .args
                .iter()
                .map(|arg| arg.chars().count())
                .sum::<usize>()
                <= 1000
            && request
                .args
                .iter()
                .all(|arg| arg.chars().count() <= 200 && !arg.chars().any(char::is_control));
        if !request.source.is_empty()
            || request.language != "javascript"
            || !args_valid
            || request.files.is_empty()
            || request.files.len() > 12
            || request.tests.len() > 3
            || request
                .files
                .iter()
                .map(|file| file.text.len())
                .sum::<usize>()
                > 128 * 1024
            || request.files.iter().any(|file| {
                !snapshot_path(&file.path)
                    || file.text.len() > 64 * 1024
                    || file.path.eq_ignore_ascii_case("package.json")
                    || !["js", "mjs", "cjs", "ts", "mts", "cts", "json"]
                        .iter()
                        .any(|ext| file.path.ends_with(&format!(".{ext}")))
                    || !names.insert(file.path.to_lowercase())
            })
            || request.tests.iter().any(|path| {
                ![
                    ".test.mjs",
                    ".test.cjs",
                    ".test.js",
                    ".test.ts",
                    ".test.mts",
                    ".test.cts",
                ]
                .iter()
                .any(|ext| path.ends_with(ext))
                    || !request.files.iter().any(|file| file.path == *path)
            })
            || (running
                && request.entry.as_ref().is_none_or(|entry| {
                    !snapshot_path(entry)
                        || !["js", "mjs", "cjs", "ts", "mts", "cts"]
                            .iter()
                            .any(|ext| entry.ends_with(&format!(".{ext}")))
                        || [
                            ".test.mjs",
                            ".test.cjs",
                            ".test.js",
                            ".test.ts",
                            ".test.mts",
                            ".test.cts",
                        ]
                        .iter()
                        .any(|ext| entry.ends_with(ext))
                        || !request.files.iter().any(|file| file.path == *entry)
                }))
        {
            return Err("INVALID_PARAMS");
        }
    } else if !request.files.is_empty() || !request.tests.is_empty() || !request.args.is_empty() {
        return Err("INVALID_PARAMS");
    }
    let executable = request
        .node
        .to_str()
        .filter(|value| !value.contains(['"', '\0']))
        .ok_or("INVALID_PARAMS")?;
    let system_root = std::env::var("SystemRoot").map_err(|_| "CHECK_UNAVAILABLE")?;
    let profile = Profile::create()?;
    if testing || running {
        std::fs::write(
            PathBuf::from(&profile.directory).join("package.json"),
            if request.format == "module" {
                r#"{"type":"module"}"#
            } else {
                r#"{"type":"commonjs"}"#
            },
        )
        .map_err(|_| "CHECK_UNAVAILABLE")?;
        for file in &request.files {
            let target = PathBuf::from(&profile.directory).join(&file.path);
            std::fs::create_dir_all(target.parent().ok_or("INVALID_PARAMS")?)
                .map_err(|_| "CHECK_FAILED")?;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)
                .and_then(|mut handle| handle.write_all(file.text.as_bytes()))
                .map_err(|_| "CHECK_FAILED")?;
        }
    }
    // The Job handle is private to this helper. OS closure on abort/crash kills the checker.
    let job = unsafe { owned(CreateJobObjectW(null(), null()))? };
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        | JOB_OBJECT_LIMIT_JOB_MEMORY
        | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    limits.JobMemoryLimit = 256 * 1024 * 1024;
    checked(unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&limits) as u32,
        )
    })?;
    let (output_read, output_write) = pipe()?;
    let (input_read, input_write) = pipe()?;
    for handle in [&output_read, &input_write] {
        checked(unsafe { SetHandleInformation(handle.as_raw_handle(), HANDLE_FLAG_INHERIT, 0) })?;
    }
    let capabilities = SECURITY_CAPABILITIES {
        AppContainerSid: profile.sid,
        Capabilities: null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    };
    let attributes = Attributes::new()?;
    attributes.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities)?;
    attributes.set(
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        &[input_read.as_raw_handle(), output_write.as_raw_handle()],
    )?;
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = input_read.as_raw_handle();
    startup.StartupInfo.hStdOutput = output_write.as_raw_handle();
    startup.StartupInfo.hStdError = output_write.as_raw_handle();
    startup.lpAttributeList = attributes.pointer();
    let arguments = if testing || running {
        let transform = if request.files.iter().any(|file| {
            [".ts", ".mts", ".cts"]
                .iter()
                .any(|ext| file.path.ends_with(ext))
        }) {
            "--experimental-transform-types "
        } else {
            ""
        };
        if testing {
            format!(
                "--permission --allow-fs-read=\"{}\" --no-addons --no-warnings --preserve-symlinks --preserve-symlinks-main {transform}--test --experimental-test-isolation=none --test-reporter=tap --test-timeout=2000 {}",
                profile.directory,
                request
                    .tests
                    .iter()
                    .map(|path| format!("\"./{path}\""))
                    .collect::<Vec<_>>()
                    .join(" ")
            )
        } else {
            format!(
                "--permission --allow-fs-read=\"{}\" --no-addons --no-warnings --preserve-symlinks --preserve-symlinks-main {transform}-- {}{}",
                profile.directory,
                quote_arg(&format!(
                    "./{}",
                    request.entry.as_deref().unwrap_or_default()
                )),
                request
                    .args
                    .iter()
                    .map(|arg| format!(" {}", quote_arg(arg)))
                    .collect::<String>()
            )
        }
    } else if request.language == "typescript" {
        format!(
            "--no-warnings --experimental-vm-modules --eval \"{TYPESCRIPT_CHECK}\" {}",
            request.format
        )
    } else {
        format!("--check --input-type={}", request.format)
    };
    let mut command = wide(&format!(
        "\"{executable}\" --max-old-space-size=64 {arguments}"
    ));
    let environment = wide(&format!(
        "LOCALAPPDATA={}\0SystemRoot={system_root}\0TEMP={}\0TMP={}\0USERPROFILE={}\0",
        profile.directory, profile.directory, profile.directory, profile.directory
    ));
    let mut process: PROCESS_INFORMATION = unsafe { zeroed() };
    checked(unsafe {
        CreateProcessW(
            wide(executable).as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT
                | CREATE_SUSPENDED
                | CREATE_UNICODE_ENVIRONMENT
                | CREATE_NO_WINDOW,
            environment.as_ptr().cast(),
            wide(&profile.directory).as_ptr(),
            &startup.StartupInfo,
            &mut process,
        )
    })?;
    let process_handle = unsafe { owned(process.hProcess)? };
    let thread = unsafe { owned(process.hThread)? };
    // Fail closed before running a single instruction if Job assignment fails.
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process_handle.as_raw_handle()) } == 0
    {
        unsafe {
            TerminateProcess(process_handle.as_raw_handle(), 1);
            WaitForSingleObject(process_handle.as_raw_handle(), 1000);
        }
        return Err("CHECK_UNAVAILABLE");
    }
    let mut token = null_mut();
    checked(unsafe { OpenProcessToken(process_handle.as_raw_handle(), TOKEN_QUERY, &mut token) })?;
    let token = unsafe { owned(token)? };
    let (mut contained, mut returned) = (0u32, 0u32);
    checked(unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenIsAppContainer,
            (&mut contained as *mut u32).cast(),
            size_of::<u32>() as u32,
            &mut returned,
        )
    })?;
    if contained != 1 {
        return Err("CHECK_UNAVAILABLE");
    }
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        return Err("CHECK_UNAVAILABLE");
    }
    drop(input_read);
    drop(output_write);
    let writer = std::thread::spawn(move || {
        std::fs::File::from(input_write).write_all(request.source.as_bytes())
    });
    let reader = std::thread::spawn(move || {
        let mut output = Vec::new();
        let mut buffer = [0u8; 4096];
        let mut file = std::fs::File::from(output_read);
        let mut truncated = false;
        while let Ok(length) = file.read(&mut buffer) {
            if length == 0 {
                break;
            }
            let keep = length.min(OUTPUT_LIMIT - output.len());
            output.extend_from_slice(&buffer[..keep]);
            truncated |= keep < length;
        }
        (output, truncated)
    });
    let started = Instant::now();
    let waited = loop {
        if cancelled.load(Ordering::Acquire) || started.elapsed().as_secs() >= 3 {
            break WAIT_TIMEOUT;
        }
        let state = unsafe { WaitForSingleObject(process_handle.as_raw_handle(), 20) };
        if state != WAIT_TIMEOUT {
            break state;
        }
    };
    let mut exit = 0;
    let exited = unsafe { GetExitCodeProcess(process_handle.as_raw_handle(), &mut exit) };
    // Terminate before joining pipe threads, including on timeout or OS errors.
    unsafe {
        TerminateJobObject(job.as_raw_handle(), 1);
        WaitForSingleObject(process_handle.as_raw_handle(), 1000);
    }
    let written = writer.join();
    let (output, truncated) = reader.join().map_err(|_| "CHECK_FAILED")?;
    if cancelled.load(Ordering::Acquire) {
        return Err("CHECK_ABORTED");
    }
    if waited != WAIT_OBJECT_0 {
        return Err("CHECK_TIMEOUT");
    }
    written
        .map_err(|_| "CHECK_FAILED")?
        .map_err(|_| "CHECK_FAILED")?;
    checked(exited)?;
    let mut diagnostic = String::from_utf8_lossy(&output).into_owned();
    let mut private_paths = vec![
        profile.directory.clone(),
        profile.directory.replace('\\', "/"),
        profile.directory.replace('\\', "\\\\"),
    ];
    if let Ok(url) = tauri::Url::from_directory_path(&profile.directory) {
        private_paths.push(url.to_string());
    }
    for path in private_paths {
        while let Some(start) = diagnostic
            .to_ascii_lowercase()
            .find(&path.to_ascii_lowercase())
        {
            diagnostic.replace_range(start..start + path.len(), "[sandbox]");
        }
    }
    if !testing
        && !running
        && exit != 0
        && !(exit == 1
            && (diagnostic.contains("SyntaxError")
                || diagnostic.contains("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX")))
    {
        return Err("CHECK_FAILED");
    }
    Ok(Report {
        valid: exit == 0,
        diagnostic,
        truncated,
        exit_code: (testing || running).then_some(exit),
    })
}

/// Private stdio helper mode, entered before Tauri starts. No renderer command accepts this request.
pub fn main() {
    let mut input = Vec::new();
    // Release the input lock before checking so the disconnect watcher can read EOF.
    let read = std::io::stdin()
        .lock()
        .take(512 * 1024 + 1)
        .read_until(b'\n', &mut input);
    let result = read
        .map_err(|_| "INVALID_PARAMS")
        .and_then(|_| {
            if input.len() > 512 * 1024 {
                Err("INVALID_PARAMS")
            } else {
                Ok(())
            }
        })
        .and_then(|_| serde_json::from_slice::<Request>(&input).map_err(|_| "INVALID_PARAMS"))
        .and_then(|request| {
            let cancelled = Arc::new(AtomicBool::new(false));
            let disconnected = Arc::clone(&cancelled);
            std::thread::spawn(move || {
                // Parent death, cancellation or extra protocol data ends this run.
                let _ = std::io::stdin().read(&mut [0u8]);
                disconnected.store(true, Ordering::Release);
            });
            check(request, &cancelled)
        });
    let value = match result {
        Ok(report) => serde_json::json!({ "ok": true, "report": report }),
        Err(code) => serde_json::json!({ "ok": false, "code": code }),
    };
    let _ = writeln!(std::io::stdout(), "{value}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    #[test]
    fn runs_snapshot_tests_without_host_files_environment_network_or_child_processes() {
        let output = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .unwrap();
        let node = Path::new(String::from_utf8(output.stdout).unwrap().trim()).to_path_buf();
        let outside =
            std::env::temp_dir().join(format!("pi-studio-test-outside-{}.txt", std::process::id()));
        std::fs::write(&outside, "unchanged-host-marker").unwrap();
        let quoted = serde_json::to_string(&outside.to_string_lossy()).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        unsafe {
            std::env::set_var(
                "PI_STUDIO_ISOLATION_TEST_MARKER",
                "synthetic-private-marker",
            );
        }
        let request = Request {
            node,
            source: String::new(),
            format: "module".into(),
            language: "javascript".into(),
            files: vec![
                Snapshot {
                    path: "src/add.mjs".into(),
                    text: "export const add = (a,b) => a+b;".into(),
                },
                Snapshot {
                    path: "add.test.mjs".into(),
                    text: format!(
                        r#"
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import net from 'node:net'; import {{execFileSync}} from 'node:child_process'; import {{add}} from './src/add.mjs';
test('snapshot boundaries', async () => {{
 assert.equal(add(2,3),5); assert.equal(process.env.PI_STUDIO_ISOLATION_TEST_MARKER,undefined);
 assert.throws(()=>fs.readFileSync({quoted})); assert.throws(()=>fs.writeFileSync({quoted},'changed'));
 assert.throws(()=>execFileSync(process.execPath,['-e','process.exit(0)']));
 await new Promise((resolve,reject)=>{{const socket=net.connect({port},'127.0.0.1');
 socket.setTimeout(500,()=>{{socket.destroy();reject(new Error('network not denied'));}});
 socket.on('connect',()=>{{socket.destroy();reject(new Error('network connected'));}});
 socket.on('error',error=>{{try{{assert.ok(['EACCES','EPERM','ECONNREFUSED','ETIMEDOUT','ERR_ACCESS_DENIED'].includes(error.code),error.code);resolve();}}catch(error){{reject(error);}}}});}});
 assert.throws(()=>fs.writeFileSync('src/add.mjs','private snapshot mutation'));
}});
"#
                    ),
                },
            ],
            tests: vec!["add.test.mjs".into()],
            entry: None,
            args: Vec::new(),
        };
        let report = check(request, &AtomicBool::new(false)).unwrap();
        unsafe {
            std::env::remove_var("PI_STUDIO_ISOLATION_TEST_MARKER");
        }
        let host_text = std::fs::read_to_string(&outside).unwrap();
        std::fs::remove_file(&outside).unwrap();
        assert!(report.valid, "{}", report.diagnostic);
        assert_eq!(report.exit_code, Some(0));
        assert_eq!(host_text, "unchanged-host-marker");
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
            "sandbox did not reach the live listener"
        );
        assert!(report.diagnostic.contains("snapshot boundaries"));
        assert!(!report.diagnostic.contains("PiStudio.Check."));
    }

    #[test]
    fn snapshot_tests_report_failures_bound_output_and_time_and_clean_profiles() {
        let output = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .unwrap();
        let node = Path::new(String::from_utf8(output.stdout).unwrap().trim()).to_path_buf();
        let request = |path: &str, text: &str| Request {
            node: node.clone(),
            source: String::new(),
            format: "module".into(),
            language: "javascript".into(),
            files: vec![Snapshot {
                path: path.into(),
                text: text.into(),
            }],
            tests: vec![path.into()],
            entry: None,
            args: Vec::new(),
        };
        let failed = check(request("fail.test.mjs", "import test from 'node:test'; import assert from 'node:assert/strict'; test('fails',()=>assert.equal(1,2));"), &AtomicBool::new(false)).unwrap();
        assert!(!failed.valid);
        assert_eq!(failed.exit_code, Some(1));
        assert!(failed.diagnostic.contains("not ok"));
        assert!(!failed.diagnostic.contains("PiStudio.Check."));
        let output = check(
            request(
                "output.test.mjs",
                "import test from 'node:test'; test('output',()=>console.log('x'.repeat(30000)));",
            ),
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(output.valid && output.truncated);
        assert!(output.diagnostic.len() <= OUTPUT_LIMIT);
        assert_eq!(
            check(
                request("loop.test.mjs", "while(true){}"),
                &AtomicBool::new(false)
            )
            .unwrap_err(),
            "CHECK_TIMEOUT"
        );
        for path in [
            "../escape.test.mjs",
            "a/../../escape.test.mjs",
            "C:/escape.test.mjs",
            ".hidden.test.mjs",
            "NUL.test.mjs",
            "bad\".test.mjs",
        ] {
            assert_eq!(
                check(request(path, ""), &AtomicBool::new(false)).unwrap_err(),
                "INVALID_PARAMS"
            );
        }
        let profile = Profile::create().unwrap();
        let path = PathBuf::from(&profile.directory);
        std::fs::write(path.join("snapshot.txt"), "synthetic snapshot").unwrap();
        drop(profile);
        assert!(
            !path.exists(),
            "normal profile deletion removes staged contents"
        );
    }
    #[test]
    fn runs_typescript_snapshots_in_module_and_commonjs_without_typechecking() {
        let output = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .unwrap();
        let node = Path::new(String::from_utf8(output.stdout).unwrap().trim()).to_path_buf();
        for (source_path, test_path, format, commonjs) in [
            ("value.ts", "value.test.ts", "module", false),
            ("value.ts", "value.test.ts", "commonjs", true),
            ("value.mts", "value.test.mjs", "commonjs", false),
            ("value.cts", "value.test.cts", "module", true),
        ] {
            let source = format!(
                "enum Value {{ Answer=42 }}; const value: string = Value.Answer; {}",
                if commonjs {
                    "module.exports={value};"
                } else {
                    "export {value};"
                }
            );
            let imports = if commonjs {
                format!(
                    "const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), {{value}}=require('./{source_path}');"
                )
            } else {
                format!(
                    "import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import {{value}} from './{source_path}';"
                )
            };
            let test_source = format!(
                "{imports} test('typed snapshot',()=>{{assert.equal(value,42);assert.throws(()=>fs.writeFileSync('./{source_path}','changed'));}});"
            );
            let request = Request {
                node: node.clone(),
                source: String::new(),
                format: format.into(),
                language: "javascript".into(),
                files: vec![
                    Snapshot {
                        path: source_path.into(),
                        text: source,
                    },
                    Snapshot {
                        path: test_path.into(),
                        text: test_source,
                    },
                    Snapshot {
                        path: "tsconfig.json".into(),
                        text: "deliberately invalid config".into(),
                    },
                ],
                tests: vec![test_path.into()],
                entry: None,
                args: Vec::new(),
            };
            let report = check(request, &AtomicBool::new(false)).unwrap();
            assert!(report.valid, "{source_path}: {}", report.diagnostic);
            assert_eq!(report.exit_code, Some(0));
            assert!(report.diagnostic.contains("typed snapshot"));
            assert!(!report.diagnostic.to_lowercase().contains("pistudio.check."));
        }
        for (path, text, rejected) in [
            ("bad.test.ts", "const value: = 1;", false),
            ("bad.test.tsx", "const value=<div/>;", true),
            ("../escape.test.cts", "", true),
        ] {
            let request = Request {
                node: node.clone(),
                source: String::new(),
                format: "module".into(),
                language: "javascript".into(),
                files: vec![Snapshot {
                    path: path.into(),
                    text: text.into(),
                }],
                tests: vec![path.into()],
                entry: None,
                args: Vec::new(),
            };
            let result = check(request, &AtomicBool::new(false));
            if rejected {
                assert_eq!(result.unwrap_err(), "INVALID_PARAMS");
            } else {
                let report = result.unwrap();
                assert!(!report.valid);
                assert_eq!(report.exit_code, Some(1));
            }
        }
    }

    #[test]
    fn checks_javascript_in_a_real_appcontainer_without_executing_it() {
        let node = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .unwrap();
        assert!(node.status.success());
        let node = Path::new(String::from_utf8(node.stdout).unwrap().trim()).to_path_buf();
        for (source, format, valid) in [
            (
                "throw new Error('must not execute'); export const x = 1;",
                "module",
                true,
            ),
            ("module.exports = 1;", "commonjs", true),
            ("const = 1", "module", false),
        ] {
            let report = check(
                Request {
                    node: node.clone(),
                    source: source.into(),
                    format: format.into(),
                    language: "javascript".into(),
                    files: vec![],
                    tests: vec![],
                    entry: None,
                    args: Vec::new(),
                },
                &AtomicBool::new(false),
            )
            .unwrap();
            assert_eq!(report.valid, valid);
            assert_eq!(report.diagnostic.is_empty(), valid);
            assert!(!report.diagnostic.contains("PiStudio.Check."));
        }
        assert_eq!(
            check(
                Request {
                    node,
                    source: "x".repeat(65537),
                    format: "module".into(),
                    language: "javascript".into(),
                    files: vec![],
                    tests: vec![],
                    entry: None,
                    args: Vec::new(),
                },
                &AtomicBool::new(false)
            )
            .unwrap_err(),
            "INVALID_PARAMS"
        );
    }

    #[test]
    fn parses_typescript_without_typechecking_importing_or_running_source() {
        let output = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .unwrap();
        let node = Path::new(String::from_utf8(output.stdout).unwrap().trim()).to_path_buf();
        for (source, format, valid) in [
            (
                "import { missing } from './never-load.mjs'; export const answer: number = 'type mismatch'; throw new Error('must not execute');",
                "module",
                true,
            ),
            (
                "enum State { Ready, Done }; export const state: State = State.Ready;",
                "module",
                true,
            ),
            (
                "const answer: number = 42; module.exports = answer;",
                "commonjs",
                true,
            ),
            ("export const answer: number = ;", "module", false),
            ("export const answer: number = 42;", "commonjs", false),
        ] {
            let report = check(
                Request {
                    node: node.clone(),
                    source: source.into(),
                    format: format.into(),
                    language: "typescript".into(),
                    files: vec![],
                    tests: vec![],
                    entry: None,
                    args: Vec::new(),
                },
                &AtomicBool::new(false),
            )
            .unwrap();
            assert_eq!(report.valid, valid, "{source}");
            assert_eq!(report.diagnostic.is_empty(), valid);
            assert!(!report.diagnostic.contains("PiStudio.Check."));
        }
    }

    #[test]
    fn runs_snapshot_entry_scripts_with_bounded_arguments_and_denies_host_effects() {
        let output = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .unwrap();
        let node = Path::new(String::from_utf8(output.stdout).unwrap().trim()).to_path_buf();
        let outside =
            std::env::temp_dir().join(format!("pi-studio-run-outside-{}.txt", std::process::id()));
        std::fs::write(&outside, "unchanged-host-marker").unwrap();
        let quoted = serde_json::to_string(&outside.to_string_lossy()).unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        unsafe {
            std::env::set_var(
                "PI_STUDIO_ISOLATION_TEST_MARKER",
                "synthetic-private-marker",
            );
        }
        let main = format!(
            r#"
import {{ wrap }} from '../lib/wrap.mjs';
import fs from 'node:fs';
import net from 'node:net';
import {{ execFileSync }} from 'node:child_process';
const data = JSON.parse(fs.readFileSync(new URL('../data.json', import.meta.url), 'utf8'));
if (process.env.PI_STUDIO_ISOLATION_TEST_MARKER !== undefined) throw new Error('env leaked');
let denied = 0;
try {{ fs.readFileSync({quoted}); }} catch {{ denied++; }}
try {{ fs.writeFileSync(new URL('../data.json', import.meta.url), 'changed'); }} catch {{ denied++; }}
try {{ execFileSync(process.execPath, ['-e', '0']); }} catch {{ denied++; }}
if (denied !== 3) throw new Error('boundary failed ' + denied);
await new Promise((resolve, reject) => {{
 const socket = net.connect({port}, '127.0.0.1');
 socket.setTimeout(500, () => {{ socket.destroy(); reject(new Error('network not denied')); }});
 socket.on('connect', () => {{ socket.destroy(); reject(new Error('network connected')); }});
 socket.on('error', () => resolve());
}});
console.log(wrap(JSON.stringify(process.argv.slice(2)) + ':' + data.value));
"#
        );
        let files = vec![
            Snapshot {
                path: "scripts/main.mjs".into(),
                text: main,
            },
            Snapshot {
                path: "lib/wrap.mjs".into(),
                text: "export const wrap = value => '<' + value + '>';".into(),
            },
            Snapshot {
                path: "data.json".into(),
                text: r#"{"value":7}"#.into(),
            },
        ];
        let args = vec![
            "--flag".into(),
            "a b".into(),
            "x\"y".into(),
            String::new(),
            "trail\\".into(),
        ];
        let request = |entry: Option<&str>, args: Vec<String>, files: Vec<Snapshot>| Request {
            node: node.clone(),
            source: String::new(),
            format: "module".into(),
            language: "javascript".into(),
            files,
            tests: Vec::new(),
            entry: entry.map(String::from),
            args,
        };
        let report = check(
            request(Some("scripts/main.mjs"), args.clone(), files.clone()),
            &AtomicBool::new(false),
        )
        .unwrap();
        unsafe {
            std::env::remove_var("PI_STUDIO_ISOLATION_TEST_MARKER");
        }
        assert!(report.valid, "{}", report.diagnostic);
        assert_eq!(report.exit_code, Some(0));
        assert_eq!(
            report.diagnostic.trim(),
            r#"<["--flag","a b","x\"y","","trail\\"]:7>"#
        );
        assert!(!report.diagnostic.contains("PiStudio.Check."));
        assert_eq!(
            std::fs::read_to_string(&outside).unwrap(),
            "unchanged-host-marker"
        );
        std::fs::remove_file(&outside).unwrap();
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
            "snapshot script reached the live listener"
        );
        let failed = check(
            request(
                Some("exit.mjs"),
                Vec::new(),
                vec![Snapshot {
                    path: "exit.mjs".into(),
                    text: "console.log('failed-output'); process.exit(7);".into(),
                }],
            ),
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(!failed.valid);
        assert_eq!(failed.exit_code, Some(7));
        assert!(failed.diagnostic.contains("failed-output"));
        let typed = check(
            request(
                Some("value.ts"),
                Vec::new(),
                vec![Snapshot {
                    path: "value.ts".into(),
                    text: "enum Value { Answer = 9 }; console.log(Value.Answer);".into(),
                }],
            ),
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(typed.valid, "{}", typed.diagnostic);
        assert_eq!(typed.diagnostic.trim(), "9");
        for invalid in [
            request(Some("missing.mjs"), Vec::new(), files.clone()),
            request(Some("data.json"), Vec::new(), files.clone()),
            request(
                Some("foo.test.mjs"),
                Vec::new(),
                vec![Snapshot {
                    path: "foo.test.mjs".into(),
                    text: "test".into(),
                }],
            ),
            request(
                Some("scripts/main.mjs"),
                vec!["a".repeat(201)],
                files.clone(),
            ),
            request(
                Some("scripts/main.mjs"),
                vec!["bad\narg".into()],
                files.clone(),
            ),
            request(Some("scripts/main.mjs"), vec!["x".into(); 9], files.clone()),
            request(
                Some("scripts/main.mjs"),
                vec!["x".repeat(200); 6],
                files.clone(),
            ),
            Request {
                source: "x".into(),
                ..request(Some("scripts/main.mjs"), Vec::new(), files.clone())
            },
            Request {
                tests: vec!["scripts/main.mjs".into()],
                ..request(Some("scripts/main.mjs"), Vec::new(), files.clone())
            },
            Request {
                entry: None,
                args: vec!["orphan".into()],
                ..request(Some("scripts/main.mjs"), Vec::new(), files)
            },
        ] {
            assert_eq!(
                check(invalid, &AtomicBool::new(false)).unwrap_err(),
                "INVALID_PARAMS"
            );
        }
    }
}
