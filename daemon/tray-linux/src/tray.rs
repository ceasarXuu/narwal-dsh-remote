use crate::http::{http_post_json, LoopbackEndpoint};
use crate::icon::encode_dot_png;
use crate::model::{format_device_label, ActionEnvelope, TrayMenuItemModel, TrayModel};
use ksni::menu::{CheckmarkItem, StandardItem};
use ksni::{Icon, MenuItem, OfflineReason, ToolTip};
use serde_json::json;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

#[derive(Clone)]
pub struct AppConfig {
    pub endpoint: LoopbackEndpoint,
    pub token: String,
    pub locale: String,
}

pub struct SharedNotifier {
    state: Mutex<NotifyState>,
    cond: Condvar,
    pub shutdown: AtomicBool,
    pub state_epoch: AtomicU64,
}

struct NotifyState {
    refresh_pending: bool,
}

impl SharedNotifier {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(NotifyState {
                refresh_pending: false,
            }),
            cond: Condvar::new(),
            shutdown: AtomicBool::new(false),
            state_epoch: AtomicU64::new(0),
        })
    }

    pub fn request_refresh(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.refresh_pending = true;
            self.cond.notify_all();
        }
    }

    pub fn request_shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.cond.notify_all();
    }

    pub fn bump_epoch(&self) -> u64 {
        self.state_epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn current_epoch(&self) -> u64 {
        self.state_epoch.load(Ordering::SeqCst)
    }

    /// Waits until either a refresh is requested, shutdown is signaled, or `timeout` elapses.
    /// Returns `true` if a refresh was requested.
    pub fn wait_for_refresh(&self, timeout: Duration) -> bool {
        if self.shutdown.load(Ordering::SeqCst) {
            return false;
        }
        let Ok(mut guard) = self.state.lock() else {
            return false;
        };
        if guard.refresh_pending {
            guard.refresh_pending = false;
            return true;
        }
        if let Ok((mut g, _)) = self.cond.wait_timeout(guard, timeout) {
            if g.refresh_pending {
                g.refresh_pending = false;
                return true;
            }
        }
        false
    }
}

pub struct NarwalTray {
    pub config: AppConfig,
    pub notifier: Arc<SharedNotifier>,
    pub icon: Icon,
    pub model: Option<TrayModel>,
    pub in_flight: Arc<Mutex<HashSet<String>>>,
    dot_lan: Vec<u8>,
    dot_relay: Vec<u8>,
    dot_offline: Vec<u8>,
    // Handle reference set after spawn so background action threads can trigger UI redraws.
    handle: Arc<Mutex<Option<ksni::blocking::Handle<NarwalTray>>>>,
}

impl NarwalTray {
    pub fn new(
        config: AppConfig,
        notifier: Arc<SharedNotifier>,
        icon: Icon,
        handle: Arc<Mutex<Option<ksni::blocking::Handle<NarwalTray>>>>,
    ) -> Self {
        Self {
            config,
            notifier,
            icon,
            model: None,
            in_flight: Arc::new(Mutex::new(HashSet::new())),
            dot_lan: encode_dot_png(Some("lan")),
            dot_relay: encode_dot_png(Some("relay")),
            dot_offline: encode_dot_png(Some("offline")),
            handle,
        }
    }

    fn dot_for_mode(&self, mode: Option<&str>) -> Vec<u8> {
        match mode {
            Some("lan") => self.dot_lan.clone(),
            Some("relay") => self.dot_relay.clone(),
            _ => self.dot_offline.clone(),
        }
    }

    fn is_in_flight(&self, action: &str) -> bool {
        self.in_flight
            .lock()
            .map(|set| set.contains(action))
            .unwrap_or(false)
    }

    fn dispatch_switch(&mut self, action: String, target_enabled: bool) {
        if action.is_empty() {
            return;
        }
        if let Ok(mut set) = self.in_flight.lock() {
            if !set.insert(action.clone()) {
                return;
            }
        }
        // Optimistically show target state while request is in flight.
        if let Some(model) = self.model.as_mut() {
            if let Some(items) = model.items.as_mut() {
                for item in items.iter_mut() {
                    if item.action.as_deref() == Some(action.as_str()) {
                        item.checked = Some(target_enabled);
                    }
                }
            }
        }

        let config = self.config.clone();
        let notifier = self.notifier.clone();
        let in_flight = self.in_flight.clone();
        let handle = self.handle.clone();
        thread::spawn(move || {
            let body = serde_json::to_vec(&json!({
                "action": action,
                "enabled": target_enabled,
            }))
            .unwrap_or_default();
            let result = http_post_json(
                &config.endpoint,
                "/v1/action",
                &config.token,
                &body,
                Duration::from_secs(5),
            );
            let ok = is_action_ok(&result);
            if !ok {
                log_action_failure(&action, &result);
            }
            if let Ok(mut set) = in_flight.lock() {
                set.remove(&action);
            }
            notifier.bump_epoch();
            if let Ok(guard) = handle.lock() {
                if let Some(h) = guard.as_ref() {
                    let prev_revert = !ok;
                    let action_copy = action.clone();
                    h.update(move |tray| {
                        if prev_revert {
                            if let Some(model) = tray.model.as_mut() {
                                if let Some(items) = model.items.as_mut() {
                                    for item in items.iter_mut() {
                                        if item.action.as_deref() == Some(action_copy.as_str()) {
                                            item.checked = Some(!target_enabled);
                                        }
                                    }
                                }
                            }
                        }
                    });
                }
            }
            notifier.request_refresh();
        });
    }

    fn dispatch_action(&mut self, action: String) {
        if action.is_empty() {
            return;
        }
        if let Ok(mut set) = self.in_flight.lock() {
            if !set.insert(action.clone()) {
                return;
            }
        }

        let config = self.config.clone();
        let notifier = self.notifier.clone();
        let in_flight = self.in_flight.clone();
        let handle = self.handle.clone();
        thread::spawn(move || {
            let is_update = action == "apply-plugin-update";
            let timeout = if is_update {
                Duration::from_secs(10)
            } else {
                Duration::from_secs(25)
            };
            let payload = if is_update {
                json!({ "action": action, "async": true })
            } else {
                json!({ "action": action })
            };
            let body = serde_json::to_vec(&payload).unwrap_or_default();
            let result =
                http_post_json(&config.endpoint, "/v1/action", &config.token, &body, timeout);
            let ok = is_action_ok(&result);
            if !ok {
                log_action_failure(&action, &result);
            }
            if let Ok(mut set) = in_flight.lock() {
                set.remove(&action);
            }
            if action == "quit-daemon" && ok {
                notifier.request_shutdown();
                return;
            }
            notifier.bump_epoch();
            if let Ok(guard) = handle.lock() {
                if let Some(h) = guard.as_ref() {
                    h.update(|_| {});
                }
            }
            notifier.request_refresh();
            if is_update {
                let n1 = notifier.clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(400));
                    n1.request_refresh();
                    thread::sleep(Duration::from_millis(1600));
                    n1.request_refresh();
                });
            }
        });
    }

    fn build_menu_item(&self, item: &TrayMenuItemModel) -> MenuItem<Self> {
        if item.separator == Some(true) {
            return MenuItem::Separator;
        }
        match item.kind.as_deref() {
            Some("hint") | Some("header") | Some("empty") => StandardItem {
                label: item.label.clone().unwrap_or_default(),
                enabled: false,
                ..Default::default()
            }
            .into(),
            Some("device") => StandardItem {
                label: format_device_label(item),
                icon_data: self.dot_for_mode(item.connection_mode.as_deref()),
                enabled: false,
                ..Default::default()
            }
            .into(),
            Some("switch") => {
                let action = item.action.clone().unwrap_or_default();
                let checked = item.checked.unwrap_or(false);
                let in_flight = !action.is_empty() && self.is_in_flight(&action);
                let enabled = !action.is_empty() && item.enabled.unwrap_or(true) && !in_flight;
                let next_enabled = !checked;
                CheckmarkItem {
                    label: item.label.clone().unwrap_or_default(),
                    checked,
                    enabled,
                    activate: Box::new(move |this: &mut Self| {
                        this.dispatch_switch(action.clone(), next_enabled);
                    }),
                    ..Default::default()
                }
                .into()
            }
            Some("action") => {
                let action = item.action.clone().unwrap_or_default();
                let in_flight = !action.is_empty() && self.is_in_flight(&action);
                let enabled = !action.is_empty() && item.enabled.unwrap_or(true) && !in_flight;
                StandardItem {
                    label: item.label.clone().unwrap_or_default(),
                    enabled,
                    activate: Box::new(move |this: &mut Self| {
                        this.dispatch_action(action.clone());
                    }),
                    ..Default::default()
                }
                .into()
            }
            _ => StandardItem {
                label: item.label.clone().unwrap_or_default(),
                enabled: item.enabled.unwrap_or(false),
                ..Default::default()
            }
            .into(),
        }
    }
}

impl ksni::Tray for NarwalTray {
    fn id(&self) -> String {
        "narwal-daemon".to_string()
    }

    fn category(&self) -> ksni::Category {
        ksni::Category::ApplicationStatus
    }

    fn title(&self) -> String {
        self.model
            .as_ref()
            .and_then(|m| m.title.clone())
            .unwrap_or_else(|| "Narwal".to_string())
    }

    fn tool_tip(&self) -> ToolTip {
        let title = self.title();
        let description = self
            .model
            .as_ref()
            .and_then(|m| m.tooltip.clone().or_else(|| m.status_text.clone()))
            .unwrap_or_else(|| "Narwal".to_string());
        ToolTip {
            title,
            description,
            ..Default::default()
        }
    }

    fn icon_pixmap(&self) -> Vec<Icon> {
        vec![self.icon.clone()]
    }

    fn watcher_offline(&self, _reason: OfflineReason) -> bool {
        // Stay alive quietly when StatusNotifierWatcher restarts or starts later.
        true
    }

    fn menu_about_to_show(&mut self) {
        self.notifier.request_refresh();
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        let Some(model) = self.model.as_ref() else {
            return vec![StandardItem {
                label: "Narwal".to_string(),
                enabled: false,
                ..Default::default()
            }
            .into()];
        };
        let Some(items) = model.items.as_ref() else {
            return vec![];
        };
        items.iter().map(|item| self.build_menu_item(item)).collect()
    }
}

fn is_action_ok(result: &Result<crate::http::HttpResponse, String>) -> bool {
    let Ok(resp) = result else {
        return false;
    };
    if resp.status_code != 200 {
        return false;
    }
    serde_json::from_slice::<ActionEnvelope>(&resp.body)
        .map(|env| env.ok)
        .unwrap_or(false)
}

fn log_action_failure(action: &str, result: &Result<crate::http::HttpResponse, String>) {
    match result {
        Err(err) => eprintln!("narwal-tray: action {action} failed: {err}"),
        Ok(resp) => {
            let detail = serde_json::from_slice::<ActionEnvelope>(&resp.body)
                .ok()
                .and_then(|env| env.error)
                .unwrap_or_else(|| format!("http-{}", resp.status_code));
            eprintln!("narwal-tray: action {action} failed: {detail}");
        }
    }
}

/// Spawns a non-fatal System D-Bus listener for `org.freedesktop.login1.Manager::PrepareForSleep`.
pub fn spawn_sleep_wake_listener(config: AppConfig, notifier: Arc<SharedNotifier>) {
    let _ = thread::Builder::new()
        .name("narwal-logind-wake".to_string())
        .spawn(move || {
            let Ok(conn) = zbus::blocking::Connection::system() else {
                return;
            };
            let Ok(proxy) = zbus::blocking::Proxy::new(
                &conn,
                "org.freedesktop.login1",
                "/org/freedesktop/login1",
                "org.freedesktop.login1.Manager",
            ) else {
                return;
            };
            let Ok(mut stream) = proxy.receive_signal("PrepareForSleep") else {
                return;
            };
            for msg in &mut stream {
                if notifier.shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(start) = msg.body().deserialize::<bool>() else {
                    continue;
                };
                if !start {
                    let body = serde_json::to_vec(&json!({
                        "action": "system-wake",
                        "source": "linux-logind",
                    }))
                    .unwrap_or_default();
                    let _ = http_post_json(
                        &config.endpoint,
                        "/v1/action",
                        &config.token,
                        &body,
                        Duration::from_secs(5),
                    );
                    notifier.request_refresh();
                }
            }
        });
}
