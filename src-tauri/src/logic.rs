//! Runs Universal Tracker's logic for the Checks tab through the user's own Archipelago install.
//!
//! The Python side is a small apworld (`../helper/better_text_client_logic`). This module writes it
//! into Archipelago's custom_worlds folder and starts it with
//! `ArchipelagoLauncher "Better Text Client Logic"`, from the install folder.
//! (Not with `--update_settings`: that flag makes the launcher rewrite host.yaml, and launches that
//! overlap, such as the user opening another Archipelago program at the same moment, were seen to
//! corrupt it. The cost: if the launcher cannot find the helper it opens its own window and keeps
//! running, so the webview gives up when the helper does not say it is ready in time and stops it.)
//!
//! The helper keeps running and speaks JSON lines: requests from the webview go to its stdin, and
//! the stdout lines that start with `MARK` go to the webview as `logic-message` events. Everything
//! else it prints is Archipelago's own logging, kept as a short tail that explains a failure.
//! Both stdout and stderr are always drained, so a chatty Archipelago never blocks on a full pipe.

use serde::Serialize;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread;
use tauri::{AppHandle, Emitter, State};

const MARK: &str = "@@better-text-client@@ ";
const COMPONENT: &str = "Better Text Client Logic";
const HELPER_MODULE: &str = "better_text_client_logic";
const HELPER_INIT: &str = include_str!("../helper/better_text_client_logic/__init__.py");
const HELPER_MANIFEST: &str = include_str!("../helper/better_text_client_logic/archipelago.json");
/// Lines of Archipelago's own output kept to explain a failure.
const TAIL_LINES: usize = 40;

/// The console build on Windows: the plain launcher there is a GUI program.
#[cfg(windows)]
const LAUNCHER: &str = "ArchipelagoLauncherDebug.exe";
#[cfg(not(windows))]
const LAUNCHER: &str = "ArchipelagoLauncher";

/// The running helper, if any. Cheap to clone: clones share it (the output threads hold one).
#[derive(Default, Clone)]
pub struct Logic(Arc<Mutex<Inner>>);

#[derive(Default)]
struct Inner {
    next_run: u32,
    running: Option<Running>,
}

struct Running {
    run: u32,
    child: Child,
    /// Lines for the helper's stdin. A thread writes them, so a busy helper with a full pipe never
    /// blocks the caller (commands run on the UI thread). Dropping it closes stdin.
    input: mpsc::Sender<String>,
}

impl Logic {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        // A panic while holding the lock leaves nothing half-written that matters here.
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Stop the helper, if one is running.
    pub fn stop(&self) {
        let running = self.lock().running.take();
        if let Some(mut running) = running {
            let _ = running.child.kill();
            let _ = running.child.wait();
        }
    }

    /// Install the helper into the Archipelago install at `path` and start it. Returns the run
    /// number. `on_message` gets each answer line (without the mark); `on_exit` is called once
    /// when its output ends, with the exit code and the end of Archipelago's own output.
    pub fn start(
        &self,
        path: &Path,
        on_message: impl Fn(u32, String) + Send + 'static,
        on_exit: impl FnOnce(u32, Option<i32>, Vec<String>) + Send + 'static,
    ) -> Result<u32, String> {
        self.stop();
        let install = install_folder(path).ok_or_else(|| {
            format!("{LAUNCHER} is not in {}. Choose the folder Archipelago is installed in.", path.display())
        })?;
        install_helper(&install)?;

        let mut command = Command::new(install.join(LAUNCHER));
        command
            .arg(COMPONENT)
            .current_dir(&install)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(|e| format!("Could not start {LAUNCHER}: {e}"))?;
        let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Could not connect to the helper's input and output.".into());
        };

        let (input, lines) = mpsc::channel::<String>();
        thread::spawn(move || {
            let mut stdin: ChildStdin = stdin;
            for line in lines {
                let written = stdin
                    .write_all(line.as_bytes())
                    .and_then(|()| stdin.write_all(b"\n"))
                    .and_then(|()| stdin.flush());
                if written.is_err() {
                    return; // the helper has gone; its output thread reports that
                }
            }
        });

        let run = {
            let mut inner = self.lock();
            inner.next_run += 1;
            let run = inner.next_run;
            inner.running = Some(Running { run, child, input });
            run
        };

        let tail = Arc::new(Mutex::new(VecDeque::with_capacity(TAIL_LINES)));
        {
            let tail = Arc::clone(&tail);
            thread::spawn(move || for_each_line(stderr, |line| remember(&tail, line)));
        }
        let logic = self.clone();
        thread::spawn(move || {
            for_each_line(stdout, |line| match line.strip_prefix(MARK) {
                Some(data) => on_message(run, data.to_owned()),
                None => remember(&tail, line),
            });
            // Output closed: the helper has ended (or was stopped). Collect it if it is still ours.
            let ended = logic.lock().running.take_if(|running| running.run == run);
            let code = ended.and_then(|mut running| {
                let _ = running.child.kill(); // in case it closed its output but kept running
                running.child.wait().ok().and_then(|status| status.code())
            });
            let tail = tail.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).iter().cloned().collect();
            on_exit(run, code, tail);
        });
        Ok(run)
    }

    /// Queue one request line for the helper of this run. Never waits for the helper.
    pub fn send(&self, run: u32, line: &str) -> Result<(), String> {
        let inner = self.lock();
        let running = inner
            .running
            .as_ref()
            .filter(|running| running.run == run)
            .ok_or("The helper is not running.")?;
        // One request per line: a newline inside would split it.
        running
            .input
            .send(line.replace(['\r', '\n'], " "))
            .map_err(|_| "The helper is not running.".to_owned())
    }
}

#[derive(Clone, Serialize)]
struct MessageEvent {
    run: u32,
    data: String,
}

#[derive(Clone, Serialize)]
struct ExitEvent {
    run: u32,
    code: Option<i32>,
    tail: Vec<String>,
}

/// Where an Archipelago install usually is. The user can choose another folder.
fn candidates() -> Vec<PathBuf> {
    let mut list = Vec::new();
    let env_dir = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    if cfg!(windows) {
        if let Some(dir) = env_dir("ProgramData") {
            list.push(dir.join("Archipelago")); // the installer's default
        }
        list.push(PathBuf::from(r"C:\ProgramData\Archipelago"));
        if let Some(dir) = env_dir("LOCALAPPDATA") {
            list.push(dir.join("Programs").join("Archipelago"));
        }
        for name in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(dir) = env_dir(name) {
                list.push(dir.join("Archipelago"));
            }
        }
    } else {
        let home = env_dir("HOME");
        if let Some(dir) = env_dir("XDG_DATA_HOME").or_else(|| home.as_ref().map(|h| h.join(".local/share"))) {
            list.push(dir.join("Archipelago"));
        }
        if let Some(home) = &home {
            list.push(home.join("Archipelago"));
        }
        list.push(PathBuf::from("/opt/Archipelago"));
        list.push(PathBuf::from("/opt/archipelago"));
    }
    list
}

/// The install folder for a path the user chose: the folder itself, or the folder of a file in it.
fn install_folder(path: &Path) -> Option<PathBuf> {
    let folder = if path.is_file() { path.parent()?.to_path_buf() } else { path.to_path_buf() };
    folder.join(LAUNCHER).is_file().then_some(folder)
}

/// Find an Archipelago install in the usual places.
#[tauri::command]
pub fn logic_find() -> Option<String> {
    candidates()
        .iter()
        .find_map(|dir| install_folder(dir))
        .map(|dir| dir.to_string_lossy().into_owned())
}

/// Check a folder the user chose. Returns the install folder to use.
#[tauri::command]
pub fn logic_check(path: String) -> Result<String, String> {
    install_folder(Path::new(&path))
        .map(|dir| dir.to_string_lossy().into_owned())
        .ok_or_else(|| format!("{LAUNCHER} is not in that folder. Choose the folder Archipelago is installed in."))
}

/// The helper as an .apworld (a zip). Fixed timestamps, so the same helper is always the same bytes.
fn helper_zip() -> Result<Vec<u8>, String> {
    use zip::write::SimpleFileOptions;
    let options = SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored)
        .last_modified_time(zip::DateTime::default());
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let result: zip::result::ZipResult<()> = (|| {
        writer.add_directory(format!("{HELPER_MODULE}/"), options)?;
        writer.start_file(format!("{HELPER_MODULE}/__init__.py"), options)?;
        writer.write_all(HELPER_INIT.as_bytes())?;
        writer.start_file(format!("{HELPER_MODULE}/archipelago.json"), options)?;
        writer.write_all(HELPER_MANIFEST.as_bytes())?;
        Ok(())
    })();
    result.map_err(|e| e.to_string())?;
    writer.finish().map(|cursor| cursor.into_inner()).map_err(|e| e.to_string())
}

/// Where Archipelago loads extra worlds from: `custom_worlds` in the install when the install is
/// writable, else (Linux) `worlds` in the home data folder. Tried in that order.
fn worlds_folders(install: &Path) -> Vec<PathBuf> {
    let mut list = vec![install.join("custom_worlds")];
    if !cfg!(windows) {
        let data = std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")));
        if let Some(data) = data {
            list.push(data.join("Archipelago").join("worlds"));
        }
    }
    list
}

/// Write the helper into Archipelago's worlds folder, unless the same file is already there.
fn install_helper(install: &Path) -> Result<PathBuf, String> {
    let bytes = helper_zip()?;
    let mut failures = Vec::new();
    for folder in worlds_folders(install) {
        let file = folder.join(format!("{HELPER_MODULE}.apworld"));
        if std::fs::read(&file).is_ok_and(|old| old == bytes) {
            return Ok(file);
        }
        match std::fs::create_dir_all(&folder).and_then(|()| std::fs::write(&file, &bytes)) {
            Ok(()) => return Ok(file),
            Err(e) => failures.push(format!("{}: {e}", file.display())),
        }
    }
    Err(format!("Could not install the helper: {}", failures.join("; ")))
}

/// Keep the last lines of Archipelago's own output.
fn remember(tail: &Mutex<VecDeque<String>>, line: String) {
    let mut tail = tail.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if tail.len() == TAIL_LINES {
        tail.pop_front();
    }
    tail.push_back(line);
}

/// Read lines as bytes: Archipelago's logging on Windows is not necessarily UTF-8.
fn for_each_line(stream: impl Read, mut each: impl FnMut(String)) {
    let mut reader = BufReader::new(stream);
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        match reader.read_until(b'\n', &mut buffer) {
            Ok(0) | Err(_) => return,
            Ok(_) => each(String::from_utf8_lossy(&buffer).trim_end_matches(['\r', '\n']).to_owned()),
        }
    }
}

/// Install the helper and start it. Returns the run number its events carry. Off the UI thread:
/// it writes a file and may first stop (and wait for) the previous helper.
#[tauri::command(async)]
pub fn logic_start(app: AppHandle, state: State<'_, Logic>, path: String) -> Result<u32, String> {
    let messages = app.clone();
    state.start(
        Path::new(&path),
        move |run, data| {
            let _ = messages.emit("logic-message", MessageEvent { run, data });
        },
        move |run, code, tail| {
            let _ = app.emit("logic-exit", ExitEvent { run, code, tail });
        },
    )
}

/// Send one request line to the helper of this run.
#[tauri::command]
pub fn logic_send(state: State<'_, Logic>, run: u32, line: String) -> Result<(), String> {
    state.send(run, &line)
}

/// Off the UI thread: stopping waits for the process to end.
#[tauri::command(async)]
pub fn logic_stop(state: State<'_, Logic>) -> Result<(), String> {
    state.stop();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helper_zip_is_stable_and_well_formed() {
        let first = helper_zip().unwrap();
        assert_eq!(first, helper_zip().unwrap(), "same bytes every time, so an installed copy is recognised");
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(first)).unwrap();
        let mut init = String::new();
        archive.by_name(&format!("{HELPER_MODULE}/__init__.py")).unwrap().read_to_string(&mut init).unwrap();
        assert!(init.contains(COMPONENT) && init.contains(MARK.trim_end()));
        assert!(archive.by_name(&format!("{HELPER_MODULE}/archipelago.json")).is_ok());
    }

    #[test]
    fn a_folder_without_the_launcher_is_not_an_install() {
        assert!(install_folder(&std::env::temp_dir().join("no-archipelago-here")).is_none());
    }

    /// Runs the real helper through an Archipelago install, the way the app does (it installs the
    /// helper into that install's worlds folder):
    ///
    /// `BTC_ARCHIPELAGO=<install folder> BTC_LOGIC_REQUESTS=<file, one request per line> cargo test -- --ignored --nocapture`
    ///
    /// Prints every answer, and fails unless the helper gets ready and answers every request with ok.
    #[test]
    #[ignore = "needs an Archipelago install with Universal Tracker (see the comment)"]
    fn runs_the_real_helper() {
        use std::sync::mpsc;
        use std::time::Duration;
        let install = std::env::var("BTC_ARCHIPELAGO").expect("set BTC_ARCHIPELAGO to the install folder");
        let requests =
            std::fs::read_to_string(std::env::var("BTC_LOGIC_REQUESTS").expect("set BTC_LOGIC_REQUESTS")).unwrap();
        let (answers, received) = mpsc::channel::<Option<String>>();
        let ended = answers.clone();
        let logic = Logic::default();
        let run = logic
            .start(
                Path::new(&install),
                move |_, data| {
                    let _ = answers.send(Some(data));
                },
                move |_, code, tail| {
                    eprintln!("helper ended ({code:?}):\n{}", tail.join("\n"));
                    let _ = ended.send(None);
                },
            )
            .unwrap();
        let next = || {
            received
                .recv_timeout(Duration::from_secs(300))
                .expect("an answer within 5 minutes")
                .expect("the helper ended early")
        };
        let ready = next();
        println!("{ready}");
        assert!(ready.contains(r#""type":"ready""#), "{ready}");
        for line in requests.lines().filter(|line| !line.trim().is_empty()) {
            logic.send(run, line).unwrap();
            let answer = next();
            println!("{}", answer.chars().take(400).collect::<String>());
            assert!(answer.contains(r#""ok":true"#), "{answer}");
        }
        logic.stop();
    }
}
