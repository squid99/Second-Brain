// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

struct BackendProcess(Mutex<Option<Child>>);

fn find_brain_root() -> PathBuf {
    if let Ok(env_root) = std::env::var("BRAIN_ROOT") {
        let p = PathBuf::from(env_root);
        if p.join("backend").exists() {
            return p;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        while let Some(dir) = cur {
            if dir.join("backend").exists() && dir.join(".venv").exists() {
                return dir.to_path_buf();
            }
            cur = dir.parent();
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("backend").exists() {
            return cwd;
        }
        if let Some(p) = cwd.parent() {
            if p.join("backend").exists() {
                return p.to_path_buf();
            }
        }
    }
    PathBuf::from(".")
}

fn port_open() -> bool {
    TcpStream::connect_timeout(&"127.0.0.1:8765".parse().unwrap(), Duration::from_millis(180)).is_ok()
}

fn spawn_python_backend(root: &PathBuf) -> Option<Child> {
    if port_open() {
        return None;
    }
    let py = if cfg!(target_os = "windows") {
        root.join(".venv").join("Scripts").join("python.exe")
    } else {
        root.join(".venv").join("bin").join("python")
    };
    let backend_dir = root.join("backend");
    if !py.exists() || !backend_dir.exists() {
        return None;
    }
    let mut cmd = Command::new(py);
    cmd.args(["-m", "brain"])
        .current_dir(backend_dir)
        .env("BRAIN_ROOT", root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

    let child = cmd.spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if port_open() {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Some(child)
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let root = find_brain_root();
            let child = spawn_python_backend(&root);
            app.manage(BackendProcess(Mutex::new(child)));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(state) = window.try_state::<BackendProcess>() {
                    if let Ok(mut guard) = state.0.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                        }
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Second Brain Tauri application");
}
