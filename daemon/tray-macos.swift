import AppKit
import Foundation

// Lightweight native macOS menu bar helper for Narwal Daemon.
// Communicates strictly over authenticated loopback HTTP IPC (127.0.0.1).
// Zero external packages or native Node addons required.

struct TrayMenuItemModel: Decodable, Equatable {
    let id: String
    let label: String?
    let action: String?
    let enabled: Bool?
    let checked: Bool?
    let separator: Bool?
}

struct TrayModel: Decodable, Equatable {
    let title: String?
    let tone: String?
    let badge: String?
    let statusText: String?
    let pluginText: String?
    let tooltip: String?
    let items: [TrayMenuItemModel]?
}

struct DaemonStatusPayload: Decodable {
    let tray: TrayModel?
}

struct StatusEnvelope: Decodable {
    let ok: Bool
    let status: DaemonStatusPayload?
}

struct ActionEnvelope: Decodable {
    let ok: Bool
    let error: String?
}

final class NarwalTrayApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let ipcURL: URL
    private let ipcToken: String
    private let iconPath: String?
    private let locale: String
    private var statusItem: NSStatusItem!
    private var menu: NSMenu!
    private var lastAppliedModel: TrayModel?
    private var lastTooltip: String?
    private var lastAppearsDisabled: Bool?
    private var pollTimer: Timer?
    private var consecutiveFailures = 0

    init(ipcURL: URL, ipcToken: String, iconPath: String?, locale: String) {
        self.ipcURL = ipcURL
        self.ipcToken = ipcToken
        self.iconPath = iconPath
        self.locale = locale
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            if let iconPath = iconPath, let image = NSImage(contentsOfFile: iconPath) {
                image.size = NSSize(width: 18, height: 18)
                image.isTemplate = false
                button.image = image
            } else {
                button.title = "N"
            }
            button.toolTip = "Narwal Daemon"
        }

        menu = NSMenu()
        menu.autoenablesItems = false
        menu.delegate = self
        statusItem.menu = menu

        renderPlaceholderMenu()
        pollStatus()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 30.0, repeats: true) { [weak self] _ in
            self?.pollStatus()
        }
        pollTimer?.tolerance = 10.0
    }

    func menuWillOpen(_ menu: NSMenu) {
        pollStatus()
    }

    private func renderPlaceholderMenu() {
        menu.removeAllItems()
        let connectingLabel = locale.hasPrefix("zh") ? "正在连接守护进程…" : "Connecting to Narwal Daemon…"
        let statusEntry = NSMenuItem(title: connectingLabel, action: nil, keyEquivalent: "")
        statusEntry.isEnabled = false
        menu.addItem(statusEntry)
        menu.addItem(NSMenuItem.separator())
        let quitLabel = locale.hasPrefix("zh") ? "退出图标" : "Close Menu Icon"
        let quitItem = NSMenuItem(title: quitLabel, action: #selector(closeHelper), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)
    }

    private func applyModel(_ model: TrayModel) {
        if let button = statusItem.button {
            let nextTooltip = model.tooltip ?? model.title ?? "Narwal Daemon"
            if lastTooltip != nextTooltip {
                button.toolTip = nextTooltip
                lastTooltip = nextTooltip
            }
            let nextDisabled = (model.tone == "stopped")
            if lastAppearsDisabled != nextDisabled {
                button.appearsDisabled = nextDisabled
                lastAppearsDisabled = nextDisabled
            }
        }

        if lastAppliedModel == model {
            return
        }
        lastAppliedModel = model

        menu.removeAllItems()
        for item in model.items ?? [] {
            if item.separator == true {
                menu.addItem(NSMenuItem.separator())
                continue
            }
            let menuItem = NSMenuItem(
                title: item.label ?? "",
                action: item.action != nil ? #selector(handleMenuAction(_:)) : nil,
                keyEquivalent: ""
            )
            menuItem.isEnabled = item.enabled ?? false
            menuItem.state = (item.checked == true) ? .on : .off
            menuItem.representedObject = item.action
            menuItem.target = self
            menu.addItem(menuItem)
        }
    }

    private func pollStatus() {
        var request = URLRequest(url: ipcURL.appendingPathComponent("v1/status"))
        request.httpMethod = "GET"
        request.timeoutInterval = 1.8
        request.setValue("Bearer \(ipcToken)", forHTTPHeaderField: "Authorization")

        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            if error != nil || (response as? HTTPURLResponse)?.statusCode != 200 {
                DispatchQueue.main.async {
                    self.consecutiveFailures += 1
                    if self.consecutiveFailures >= 5 {
                        NSApp.terminate(nil)
                    }
                }
                return
            }
            guard let data = data,
                  let envelope = try? JSONDecoder().decode(StatusEnvelope.self, from: data),
                  let tray = envelope.status?.tray else {
                return
            }
            DispatchQueue.main.async {
                self.consecutiveFailures = 0
                self.applyModel(tray)
            }
        }.resume()
    }

    @objc private func handleMenuAction(_ sender: NSMenuItem) {
        guard let action = sender.representedObject as? String, !action.isEmpty else { return }
        var request = URLRequest(url: ipcURL.appendingPathComponent("v1/action"))
        request.httpMethod = "POST"
        request.timeoutInterval = 5.0
        request.setValue("Bearer \(ipcToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["action": action], options: [])

        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
            let decoded = data.flatMap { try? JSONDecoder().decode(ActionEnvelope.self, from: $0) }
            let actionOK = (error == nil) && (statusCode == 200) && (decoded?.ok ?? false)
            if !actionOK {
                let detail = error?.localizedDescription ?? decoded?.error ?? "http-\(statusCode)"
                fputs("narwal-tray: action \(action) failed: \(detail)\n", stderr)
            }
            DispatchQueue.main.async {
                if action == "quit-daemon" && actionOK {
                    NSApp.terminate(nil)
                } else {
                    self.pollStatus()
                }
            }
        }.resume()
    }

    @objc private func closeHelper() {
        NSApp.terminate(nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        pollTimer?.invalidate()
        pollTimer = nil
    }
}

let env = ProcessInfo.processInfo.environment
guard let rawURL = env["NARWAL_IPC_URL"],
      let ipcURL = URL(string: rawURL),
      let ipcToken = env["NARWAL_IPC_TOKEN"], !ipcToken.isEmpty else {
    fputs("narwal-tray: missing NARWAL_IPC_URL or NARWAL_IPC_TOKEN\n", stderr)
    exit(2)
}

let iconPath = env["NARWAL_TRAY_ICON"]
let locale = env["NARWAL_TRAY_LOCALE"] ?? Locale.preferredLanguages.first ?? "en"

signal(SIGTERM) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
signal(SIGINT) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = NarwalTrayApp(ipcURL: ipcURL, ipcToken: ipcToken, iconPath: iconPath, locale: locale)
app.delegate = delegate
app.run()
