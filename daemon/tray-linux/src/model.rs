use serde::Deserialize;

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuItemModel {
    pub id: String,
    pub kind: Option<String>,
    pub label: Option<String>,
    pub action: Option<String>,
    pub enabled: Option<bool>,
    pub checked: Option<bool>,
    pub separator: Option<bool>,
    pub connected: Option<bool>,
    pub connection_mode: Option<String>,
    pub status_text: Option<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrayModel {
    pub locale: Option<String>,
    pub title: Option<String>,
    pub tone: Option<String>,
    pub badge: Option<String>,
    pub status_text: Option<String>,
    pub plugin_text: Option<String>,
    pub tooltip: Option<String>,
    pub items: Option<Vec<TrayMenuItemModel>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DaemonStatusPayload {
    pub tray: Option<TrayModel>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StatusEnvelope {
    pub ok: bool,
    pub status: Option<DaemonStatusPayload>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ActionEnvelope {
    pub ok: bool,
    pub error: Option<String>,
}

pub fn detect_locale_from_env<F>(get_var: F) -> String
where
    F: Fn(&str) -> Option<String>,
{
    for key in ["NARWAL_TRAY_LOCALE", "LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Some(val) = get_var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() && trimmed != "C" && trimmed != "POSIX" {
                // Strip encoding/modifier suffixes like "zh_CN.UTF-8@euro" -> "zh-CN".
                let without_mod = trimmed.split('@').next().unwrap_or(trimmed);
                let without_enc = without_mod.split('.').next().unwrap_or(without_mod);
                return without_enc.replace('_', "-");
            }
        }
    }
    "en".to_string()
}

pub fn parse_status_tray(body: &[u8]) -> Option<TrayModel> {
    let envelope: StatusEnvelope = serde_json::from_slice(body).ok()?;
    if !envelope.ok {
        return None;
    }
    envelope.status?.tray
}

pub fn format_device_label(item: &TrayMenuItemModel) -> String {
    let name = item.label.as_deref().unwrap_or("").trim();
    let status = item.status_text.as_deref().unwrap_or("").trim();
    if status.is_empty() {
        name.to_string()
    } else if name.is_empty() {
        status.to_string()
    } else {
        format!("{name}  ·  {status}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_full_tray_status_envelope() {
        let json = br#"{
            "ok": true,
            "status": {
                "tray": {
                    "locale": "zh",
                    "title": "Narwal",
                    "tone": "online",
                    "tooltip": "Narwal - online",
                    "items": [
                        { "id": "purpose-hint", "kind": "hint", "label": "Wake DSH", "enabled": false },
                        { "id": "sep-0", "separator": true },
                        {
                            "id": "device-1",
                            "kind": "device",
                            "label": "Phone",
                            "connected": true,
                            "connectionMode": "lan",
                            "statusText": "Connected",
                            "enabled": false
                        },
                        {
                            "id": "toggle-autostart",
                            "kind": "switch",
                            "label": "Launch at Login",
                            "action": "toggle-autostart",
                            "checked": true,
                            "enabled": true
                        },
                        {
                            "id": "quit-daemon",
                            "kind": "action",
                            "label": "Quit",
                            "action": "quit-daemon",
                            "enabled": true
                        }
                    ]
                }
            }
        }"#;

        let tray = parse_status_tray(json).unwrap();
        assert_eq!(tray.title.as_deref(), Some("Narwal"));
        let items = tray.items.unwrap();
        assert_eq!(items.len(), 5);
        assert_eq!(items[1].separator, Some(true));
        assert_eq!(items[2].connection_mode.as_deref(), Some("lan"));
        assert_eq!(format_device_label(&items[2]), "Phone  ·  Connected");
        assert_eq!(items[3].kind.as_deref(), Some("switch"));
        assert_eq!(items[3].checked, Some(true));
        assert_eq!(items[4].action.as_deref(), Some("quit-daemon"));
    }

    #[test]
    fn rejects_error_status_envelope() {
        let json = br#"{"ok":false,"status":{"tray":{"title":"Narwal"}}}"#;
        assert!(parse_status_tray(json).is_none());
    }

    #[test]
    fn detect_locale_prefers_narwal_env_and_strips_encoding() {
        let l = detect_locale_from_env(|k| match k {
            "NARWAL_TRAY_LOCALE" => Some("zh-Hant".to_string()),
            "LANG" => Some("en_US.UTF-8".to_string()),
            _ => None,
        });
        assert_eq!(l, "zh-Hant");

        let l2 = detect_locale_from_env(|k| match k {
            "LANG" => Some("zh_CN.UTF-8".to_string()),
            _ => None,
        });
        assert_eq!(l2, "zh-CN");

        let l3 = detect_locale_from_env(|k| match k {
            "LC_ALL" => Some("C".to_string()),
            _ => None,
        });
        assert_eq!(l3, "en");
    }
}
