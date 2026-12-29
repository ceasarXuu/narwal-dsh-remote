mod http;
mod icon;
mod model;
mod tray;

use crate::http::{http_get, parse_loopback_url, percent_encode_query};
use crate::icon::{fallback_tray_icon, load_png_icon};
use crate::model::{detect_locale_from_env, parse_status_tray};
use crate::tray::{spawn_sleep_wake_listener, AppConfig, NarwalTray, SharedNotifier};
use ksni::blocking::TrayMethods;
use std::env;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const POLL_INTERVAL: Duration = Duration::from_secs(30);
const POLL_WAIT_SLICE: Duration = Duration::from_millis(250);
const HTTP_STATUS_TIMEOUT: Duration = Duration::from_millis(1800);
const MAX_CONSECUTIVE_FAILURES: u32 = 5;

const SIGINT: i32 = 2;
const SIGTERM: i32 = 15;

static SIGNAL_SHUTDOWN: AtomicBool = AtomicBool::new(false);

extern "C" {
    fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
}

extern "C" fn handle_termination_signal(_sig: i32) {
    SIGNAL_SHUTDOWN.store(true, Ordering::SeqCst);
}

fn install_signal_handlers() {
    unsafe {
        signal(SIGTERM, handle_termination_signal);
        signal(SIGINT, handle_termination_signal);
    }
}

fn poll_once(config: &AppConfig) -> Result<Option<model::TrayModel>, String> {
    let encoded_locale = percent_encode_query(&config.locale);
    let path = format!("/v1/status?locale={encoded_locale}");
    let resp = http_get(
        &config.endpoint,
        &path,
        &config.token,
        &config.locale,
        HTTP_STATUS_TIMEOUT,
    )?;
    if resp.status_code != 200 {
        return Err(format!("http-{}", resp.status_code));
    }
    Ok(parse_status_tray(&resp.body))
}

fn has_session_dbus() -> bool {
    if let Ok(addr) = env::var("DBUS_SESSION_BUS_ADDRESS") {
        if !addr.trim().is_empty() {
            return true;
        }
    }
    if let Ok(runtime_dir) = env::var("XDG_RUNTIME_DIR") {
        let trimmed = runtime_dir.trim();
        if !trimmed.is_empty() && std::path::Path::new(trimmed).join("bus").exists() {
            return true;
        }
    }
    false
}

fn main() {
    install_signal_handlers();

    let raw_url = env::var("NARWAL_IPC_URL").unwrap_or_default();
    let ipc_token = env::var("NARWAL_IPC_TOKEN").unwrap_or_default();
    if raw_url.trim().is_empty() || ipc_token.trim().is_empty() {
        eprintln!("narwal-tray: missing NARWAL_IPC_URL or NARWAL_IPC_TOKEN");
        std::process::exit(2);
    }

    let endpoint = match parse_loopback_url(&raw_url) {
        Ok(ep) => ep,
        Err(err) => {
            eprintln!("narwal-tray: invalid NARWAL_IPC_URL ({err})");
            std::process::exit(2);
        }
    };

    if !has_session_dbus() {
        // Headless session without D-Bus: exit cleanly instead of crashing.
        return;
    }

    let locale = detect_locale_from_env(|key| env::var(key).ok());
    let tray_icon = env::var("NARWAL_TRAY_ICON")
        .ok()
        .filter(|p| !p.trim().is_empty())
        .and_then(|p| load_png_icon(&p))
        .unwrap_or_else(fallback_tray_icon);

    let config = AppConfig {
        endpoint,
        token: ipc_token,
        locale,
    };
    let notifier = SharedNotifier::new();
    let handle_slot: Arc<Mutex<Option<ksni::blocking::Handle<NarwalTray>>>> =
        Arc::new(Mutex::new(None));

    let tray = NarwalTray::new(config.clone(), notifier.clone(), tray_icon, handle_slot.clone());
    let handle = match tray.assume_sni_available(true).spawn() {
        Ok(h) => h,
        Err(err) => {
            eprintln!("narwal-tray: session D-Bus unavailable ({err}); exiting headless");
            return;
        }
    };
    if let Ok(mut slot) = handle_slot.lock() {
        *slot = Some(handle.clone());
    }

    spawn_sleep_wake_listener(config.clone(), notifier.clone());

    let mut consecutive_failures: u32 = 0;
    let mut next_poll_at = Instant::now();

    loop {
        if SIGNAL_SHUTDOWN.load(Ordering::SeqCst) || notifier.shutdown.load(Ordering::SeqCst) {
            break;
        }

        let now = Instant::now();
        if now >= next_poll_at {
            let epoch = notifier.current_epoch();
            match poll_once(&config) {
                Ok(Some(tray_model)) => {
                    if epoch == notifier.current_epoch() {
                        consecutive_failures = 0;
                        let next_model = tray_model.clone();
                        handle.update(move |tray| {
                            if tray.model.as_ref() != Some(&next_model) {
                                tray.model = Some(next_model);
                            }
                        });
                    }
                }
                Ok(None) => {
                    // Valid HTTP 200 without tray payload; do not increment failure count.
                }
                Err(_) => {
                    if epoch == notifier.current_epoch() {
                        consecutive_failures += 1;
                        if consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
                            break;
                        }
                    }
                }
            }
            next_poll_at = Instant::now() + POLL_INTERVAL;
            continue;
        }

        let remaining = next_poll_at.saturating_duration_since(now);
        let wait_for = remaining.min(POLL_WAIT_SLICE);
        if notifier.wait_for_refresh(wait_for) {
            next_poll_at = Instant::now();
        }
    }

    handle.shutdown();
}
