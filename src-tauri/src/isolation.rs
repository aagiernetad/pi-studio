//! Fixed JavaScript / TypeScript parsers, supervised in an ephemeral Windows AppContainer.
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
    source: String,
    format: String,
    #[serde(default = "javascript")]
    language: String,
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
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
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
    if request.source.len() > 64 * 1024
        || !["module", "commonjs"].contains(&request.format.as_str())
        || !["javascript", "typescript"].contains(&request.language.as_str())
        || !request.node.is_absolute()
        || !request
            .node
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("node.exe"))
    {
        return Err("INVALID_PARAMS");
    }
    let executable = request
        .node
        .to_str()
        .filter(|value| !value.contains(['"', '\0']))
        .ok_or("INVALID_PARAMS")?;
    let system_root = std::env::var("SystemRoot").map_err(|_| "CHECK_UNAVAILABLE")?;
    let profile = Profile::create()?;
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
    let arguments = if request.language == "typescript" {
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
    let diagnostic = String::from_utf8_lossy(&output).replace(&profile.directory, "[sandbox]");
    if exit != 0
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
                },
                &AtomicBool::new(false),
            )
            .unwrap();
            assert_eq!(report.valid, valid, "{source}");
            assert_eq!(report.diagnostic.is_empty(), valid);
            assert!(!report.diagnostic.contains("PiStudio.Check."));
        }
    }
}
