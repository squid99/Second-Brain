// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{create_dir_all, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

struct BackendProcess(Mutex<Option<Child>>);
struct HibernateFlag(AtomicBool);

fn brain_port() -> u16 {
    std::env::var("BRAIN_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(8765)
}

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

/// Sends an HTTP GET /api/health request and returns true only when HTTP 200 OK is received.
fn backend_is_healthy(port: u16) -> bool {
    let addr: SocketAddr = match format!("127.0.0.1:{}", port).parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn log_line(log_file: &Arc<Mutex<Option<std::fs::File>>>, tag: &str, line: &str) {
    eprintln!("[second-brain:{}] {}", tag, line);
    if let Ok(mut guard) = log_file.lock() {
        if let Some(f) = guard.as_mut() {
            let _ = writeln!(f, "[{}] {}", tag, line);
            let _ = f.flush();
        }
    }
}

fn spawn_python_backend(root: &PathBuf, port: u16) -> Option<Child> {
    let log_dir = root.join("vault").join(".brain");
    let _ = create_dir_all(&log_dir);
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("tauri-backend.log"))
        .ok();
    let log_file = Arc::new(Mutex::new(file));

    if backend_is_healthy(port) {
        log_line(
            &log_file,
            "tauri",
            &format!("Backend already healthy on http://127.0.0.1:{}", port),
        );
        return None;
    }

    let py = if cfg!(target_os = "windows") {
        root.join(".venv").join("Scripts").join("python.exe")
    } else {
        root.join(".venv").join("bin").join("python")
    };
    let backend_dir = root.join("backend");
    if !py.exists() || !backend_dir.exists() {
        log_line(
            &log_file,
            "error",
            &format!(
                "Missing Python venv ({:?}) or backend dir ({:?})",
                py, backend_dir
            ),
        );
        return None;
    }

    log_line(
        &log_file,
        "tauri",
        &format!(
            "Spawning Python backend: {:?} -m brain (port={}, root={:?})",
            py, port, root
        ),
    );

    let mut cmd = Command::new(&py);
    cmd.args(["-u", "-m", "brain"])
        .current_dir(&backend_dir)
        .env("BRAIN_ROOT", root)
        .env("BRAIN_PORT", port.to_string())
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            log_line(&log_file, "error", &format!("Failed to spawn Python backend: {}", e));
            return None;
        }
    };

    // Stream Python stdout & stderr to terminal and tauri-backend.log
    if let Some(stdout) = child.stdout.take() {
        let lf = Arc::clone(&log_file);
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                log_line(&lf, "stdout", &line);
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        let lf = Arc::clone(&log_file);
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log_line(&lf, "stderr", &line);
            }
        });
    }

    // Readiness loop: wait until http://127.0.0.1:<port>/api/health responds 200 OK (up to 20s)
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if backend_is_healthy(port) {
            log_line(
                &log_file,
                "tauri",
                &format!("Backend /api/health returned 200 OK on port {}", port),
            );
            return Some(child);
        }
        if let Ok(Some(status)) = child.try_wait() {
            log_line(
                &log_file,
                "error",
                &format!("Python backend exited prematurely with status: {}", status),
            );
            return None;
        }
        std::thread::sleep(Duration::from_millis(200));
    }

    log_line(
        &log_file,
        "warn",
        &format!(
            "Timed out waiting 20s for /api/health on port {}; showing window anyway",
            port
        ),
    );
    Some(child)
}

fn kill_child_tree(child: &mut Child) {
    #[cfg(target_os = "windows")]
    {
        let pid = child.id().to_string();
        let mut tk = Command::new("taskkill");
        tk.args(["/F", "/T", "/PID", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x08000000); // CREATE_NO_WINDOW
        let _ = tk.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn shutdown_backend(state: &BackendProcess) {
    if let Ok(mut guard) = state.0.lock() {
        if let Some(mut child) = guard.take() {
            kill_child_tree(&mut child);
        }
    }
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let root = find_brain_root();
            let port = brain_port();
            let child = spawn_python_backend(&root, port);
            app.manage(BackendProcess(Mutex::new(child)));
            app.manage(HibernateFlag(AtomicBool::new(false)));

            // Native System Tray with WebView2 Hibernate (reclaims ~150-250 MB RAM while keeping MCP alive)
            let show_item = MenuItem::with_id(app, "show", "Show Second Brain", true, None::<&str>)?;
            let hib_item = MenuItem::with_id(app, "hibernate", "Hibernate UI (Free WebView RAM)", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit (Stop Port 8765)", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &hib_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .tooltip("Second Brain")
                .menu(&menu)
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(h) = app_handle.try_state::<HibernateFlag>() {
                            h.0.store(false, Ordering::SeqCst);
                        }
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        } else if let Ok(win) = WebviewWindowBuilder::new(
                            app_handle,
                            "main",
                            WebviewUrl::App("index.html".into()),
                        )
                        .title("Second Brain — Human + AI Neural Knowledge Graph")
                        .inner_size(1440.0, 900.0)
                        .min_inner_size(1024.0, 680.0)
                        .center()
                        .build()
                        {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "hibernate" => {
                        if let Some(h) = app_handle.try_state::<HibernateFlag>() {
                            h.0.store(true, Ordering::SeqCst);
                        }
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.destroy();
                        }
                    }
                    "quit" => {
                        if let Some(h) = app_handle.try_state::<HibernateFlag>() {
                            h.0.store(false, Ordering::SeqCst);
                        }
                        if let Some(state) = app_handle.try_state::<BackendProcess>() {
                            shutdown_backend(&state);
                        }
                        app_handle.exit(0);
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app);

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(
                event,
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
            ) {
                let is_hibernating = window
                    .try_state::<HibernateFlag>()
                    .map(|h| h.0.load(Ordering::SeqCst))
                    .unwrap_or(false);
                if !is_hibernating {
                    if let Some(state) = window.try_state::<BackendProcess>() {
                        shutdown_backend(&state);
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Second Brain Tauri application");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { api, .. } => {
            let is_hibernating = app_handle
                .try_state::<HibernateFlag>()
                .map(|h| h.0.load(Ordering::SeqCst))
                .unwrap_or(false);
            if is_hibernating {
                api.prevent_exit();
            } else if let Some(state) = app_handle.try_state::<BackendProcess>() {
                shutdown_backend(&state);
            }
        }
        tauri::RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<BackendProcess>() {
                shutdown_backend(&state);
            }
        }
        _ => {}
    });
}
