import AppKit
import Foundation

// Lightweight native macOS menu bar helper for Narwal Daemon.
// Communicates strictly over authenticated loopback HTTP IPC (127.0.0.1).
// Zero external packages or native Node addons required.

struct TrayMenuItemModel: Decodable, Equatable {
    let id: String
    let kind: String?
    let label: String?
    let action: String?
    let enabled: Bool?
    let checked: Bool?
    let separator: Bool?
    let connected: Bool?
    let connectionMode: String?
    let statusText: String?
}

struct TrayModel: Decodable, Equatable {
    let locale: String?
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

private func addQuadCurve(to path: NSBezierPath, from p0: NSPoint, control c: NSPoint, to p1: NSPoint) {
    let cp1 = NSPoint(x: p0.x + (2.0 / 3.0) * (c.x - p0.x), y: p0.y + (2.0 / 3.0) * (c.y - p0.y))
    let cp2 = NSPoint(x: p1.x + (2.0 / 3.0) * (c.x - p1.x), y: p1.y + (2.0 / 3.0) * (c.y - p1.y))
    path.curve(to: p1, controlPoint1: cp1, controlPoint2: cp2)
}

/// Renders the exact NarwalMark silhouette natively as a monochrome template NSImage.
/// Uses flipped=true so top-left 32x32 coordinates match SwiftUI/SVG 1:1.
private func makeNarwalTemplateImage(size: CGFloat = 18.0) -> NSImage {
    let image = NSImage(size: NSSize(width: size, height: size), flipped: true) { rect in
        let path = NSBezierPath()
        path.windingRule = .evenOdd

        var cur = NSPoint(x: 16, y: 5)
        path.move(to: cur)
        func q(_ ax: CGFloat, _ ay: CGFloat, _ x: CGFloat, _ y: CGFloat) {
            let next = NSPoint(x: x, y: y)
            addQuadCurve(to: path, from: cur, control: NSPoint(x: ax, y: ay), to: next)
            cur = next
        }
        // Hair and outer silhouette
        q(14, 2, 9, 5)
        q(14, -3, 19, 5)
        q(26, 6, 27, 15)
        q(31, 16, 32, 23)
        q(29, 24, 27, 22)
        q(27, 30, 16, 30)
        q(5, 30, 5, 22)
        q(3, 24, 0, 23)
        q(1, 16, 5, 15)
        q(6, 5, 16, 5)
        path.close()

        // Headband
        cur = NSPoint(x: 7, y: 15)
        path.move(to: cur)
        q(16, -1, 25, 15)
        q(16, 5, 7, 15)
        path.close()

        // Face and fringe
        cur = NSPoint(x: 7, y: 19)
        path.move(to: cur)
        q(7, 15, 12, 13)
        q(13, 15, 17, 16)
        q(16, 14, 17, 12)
        q(25, 14, 25, 19)
        q(25, 27, 16, 27)
        q(7, 27, 7, 19)
        path.close()

        // Eyes and mouth
        path.appendOval(in: NSRect(x: 9, y: 17, width: 4, height: 6))
        path.appendOval(in: NSRect(x: 19, y: 17, width: 4, height: 6))
        path.appendOval(in: NSRect(x: 14, y: 23, width: 4, height: 2))

        let scale = min(rect.width, rect.height) / 32.0
        var transform = AffineTransform.identity
        transform.translate(x: rect.midX - 16.0 * scale, y: rect.midY - 16.0 * scale)
        transform.scale(x: scale, y: scale)
        path.transform(using: transform)

        NSColor.black.setFill()
        path.fill()
        return true
    }
    image.isTemplate = true
    return image
}

private func statusDotColor(for mode: String?) -> NSColor {
    switch mode {
    case "lan":
        return NSColor(srgbRed: 0x34 / 255.0, green: 0xC7 / 255.0, blue: 0x59 / 255.0, alpha: 1.0)
    case "relay":
        return NSColor(srgbRed: 0x0A / 255.0, green: 0x84 / 255.0, blue: 0xFF / 255.0, alpha: 1.0)
    default:
        return NSColor(srgbRed: 0x8E / 255.0, green: 0x8E / 255.0, blue: 0x93 / 255.0, alpha: 1.0)
    }
}

private final class StatusDotView: NSView {
    private let color: NSColor

    init(color: NSColor, size: CGFloat = 7.0) {
        self.color = color
        super.init(frame: NSRect(x: 0, y: 0, width: size, height: size))
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: size),
            heightAnchor.constraint(equalToConstant: size),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(ovalIn: bounds)
        color.setFill()
        path.fill()
    }
}

private final class GreenToggleSwitch: NSControl {
    private let trackLayer = CALayer()
    private let thumbLayer = CALayer()
    private let switchWidth: CGFloat = 32.0
    private let switchHeight: CGFloat = 18.0
    private let thumbSize: CGFloat = 14.0
    private let thumbInset: CGFloat = 2.0

    var state: NSControl.StateValue = .off {
        didSet {
            if oldValue != state {
                updateAppearance(animated: window != nil)
            } else {
                updateAppearance(animated: false)
            }
        }
    }

    override var isEnabled: Bool {
        didSet {
            alphaValue = isEnabled ? 1.0 : 0.48
        }
    }

    override var intrinsicContentSize: NSSize {
        return NSSize(width: switchWidth, height: switchHeight)
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: switchWidth),
            heightAnchor.constraint(equalToConstant: switchHeight),
        ])

        trackLayer.cornerRadius = switchHeight / 2.0
        layer?.addSublayer(trackLayer)

        thumbLayer.cornerRadius = thumbSize / 2.0
        thumbLayer.backgroundColor = NSColor.white.cgColor
        thumbLayer.shadowColor = NSColor.black.cgColor
        thumbLayer.shadowOpacity = 0.25
        thumbLayer.shadowRadius = 1.5
        thumbLayer.shadowOffset = CGSize(width: 0, height: -0.5)
        layer?.addSublayer(thumbLayer)

        updateAppearance(animated: false)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layout() {
        super.layout()
        updateAppearance(animated: false)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateAppearance(animated: false)
    }

    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        state = (state == .on) ? .off : .on
        if let action = action {
            sendAction(action, to: target)
        }
    }

    override func isAccessibilityElement() -> Bool {
        return true
    }

    override func accessibilityRole() -> NSAccessibility.Role? {
        return .checkBox
    }

    override func accessibilitySubrole() -> NSAccessibility.Subrole? {
        return .switch
    }

    override func accessibilityValue() -> Any? {
        return state == .on ? 1 : 0
    }

    private func updateAppearance(animated: Bool) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let onColor = NSColor(srgbRed: 0x34 / 255.0, green: 0xC7 / 255.0, blue: 0x59 / 255.0, alpha: 1.0)
        let offColor = isDark
            ? NSColor.white.withAlphaComponent(0.24)
            : NSColor.black.withAlphaComponent(0.16)
        let targetTrackColor = (state == .on) ? onColor.cgColor : offColor.cgColor
        let thumbX: CGFloat = (state == .on) ? (switchWidth - thumbSize - thumbInset) : thumbInset
        let thumbFrame = CGRect(x: thumbX, y: thumbInset, width: thumbSize, height: thumbSize)
        let trackFrame = CGRect(x: 0, y: 0, width: switchWidth, height: switchHeight)

        CATransaction.begin()
        if animated {
            CATransaction.setAnimationDuration(0.15)
            CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .easeInEaseOut))
        } else {
            CATransaction.setDisableActions(true)
        }
        trackLayer.frame = trackFrame
        trackLayer.backgroundColor = targetTrackColor
        thumbLayer.frame = thumbFrame
        CATransaction.commit()
    }
}

final class NarwalTrayApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private final class SwitchBinding {
        weak var control: GreenToggleSwitch?
        let id: String
        let action: String
        var state: NSControl.StateValue
        var inFlight: Bool = false

        init(control: GreenToggleSwitch, id: String, action: String, state: NSControl.StateValue) {
            self.control = control
            self.id = id
            self.action = action
            self.state = state
        }
    }

    private let ipcURL: URL
    private let ipcToken: String
    private let locale: String
    private var statusItem: NSStatusItem!
    private var menu: NSMenu!
    private var lastAppliedModel: TrayModel?
    private var lastTooltip: String?
    private var pollTimer: Timer?
    private var consecutiveFailures = 0
    private var pollInFlight = false
    private var stateEpoch = 0
    private var menuIsOpen = false
    private var inFlightActions: Set<String> = []
    private var switchBindingsById: [String: SwitchBinding] = [:]
    private var switchIdByControl: [ObjectIdentifier: String] = [:]

    private var anySwitchInFlight: Bool {
        return switchBindingsById.values.contains { $0.inFlight }
    }

    private let menuWidth: CGFloat = 248.0

    init(ipcURL: URL, ipcToken: String, locale: String) {
        self.ipcURL = ipcURL
        self.ipcToken = ipcToken
        self.locale = locale
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = makeNarwalTemplateImage(size: 18.0)
            button.imagePosition = .imageOnly
            button.toolTip = "Narwal"
        }

        menu = NSMenu()
        menu.autoenablesItems = false
        menu.minimumWidth = menuWidth
        menu.delegate = self
        statusItem.menu = menu

        renderPlaceholderMenu()
        pollStatus()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 30.0, repeats: true) { [weak self] _ in
            self?.pollStatus()
        }
        pollTimer?.tolerance = 10.0

        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleSystemDidWake(_:)),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )
    }

    @objc private func handleSystemDidWake(_ notification: Notification) {
        var request = URLRequest(url: ipcURL.appendingPathComponent("v1/action"))
        request.httpMethod = "POST"
        request.timeoutInterval = 5.0
        request.setValue("Bearer \(ipcToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(
            withJSONObject: ["action": "system-wake", "source": "macos-workspace"],
            options: []
        )
        URLSession.shared.dataTask(with: request) { [weak self] _, _, _ in
            DispatchQueue.main.async {
                self?.pollStatus()
            }
        }.resume()
    }

    func menuWillOpen(_ menu: NSMenu) {
        menuIsOpen = true
        pollStatus()
    }

    func menuDidClose(_ menu: NSMenu) {
        menuIsOpen = false
    }

    private func renderPlaceholderMenu() {
        menu.removeAllItems()
        let connectingItem = NSMenuItem(title: "Narwal", action: nil, keyEquivalent: "")
        connectingItem.isEnabled = false
        connectingItem.attributedTitle = NSAttributedString(
            string: "Narwal",
            attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: NSColor.secondaryLabelColor,
            ]
        )
        menu.addItem(connectingItem)
    }

    private func makeHintItem(label: String) -> NSMenuItem {
        let horizontalInset: CGFloat = 14.0
        let verticalInset: CGFloat = 6.0
        let labelWidth = menuWidth - horizontalInset * 2.0

        let field = NSTextField(wrappingLabelWithString: label)
        field.translatesAutoresizingMaskIntoConstraints = false
        field.font = NSFont.systemFont(ofSize: 11, weight: .regular)
        field.textColor = .secondaryLabelColor
        field.preferredMaxLayoutWidth = labelWidth
        field.isSelectable = false

        let fitted = field.fittingSize
        let rowHeight = max(24.0, ceil(fitted.height) + verticalInset * 2.0)
        let container = NSView(frame: NSRect(x: 0, y: 0, width: menuWidth, height: rowHeight))
        container.autoresizingMask = [.width]
        container.addSubview(field)

        NSLayoutConstraint.activate([
            container.heightAnchor.constraint(equalToConstant: rowHeight),
            field.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: horizontalInset),
            field.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -horizontalInset),
            field.topAnchor.constraint(equalTo: container.topAnchor, constant: verticalInset),
            field.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -verticalInset),
        ])

        let item = NSMenuItem()
        item.isEnabled = false
        item.view = container
        return item
    }

    private func makeHeaderItem(label: String) -> NSMenuItem {
        let item = NSMenuItem(title: label, action: nil, keyEquivalent: "")
        item.isEnabled = false
        item.attributedTitle = NSAttributedString(
            string: label,
            attributes: [
                .font: NSFont.systemFont(ofSize: 11, weight: .semibold),
                .foregroundColor: NSColor.secondaryLabelColor,
            ]
        )
        return item
    }

    private func makeEmptyItem(label: String) -> NSMenuItem {
        let item = NSMenuItem(title: label, action: nil, keyEquivalent: "")
        item.isEnabled = false
        item.attributedTitle = NSAttributedString(
            string: label,
            attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .regular),
                .foregroundColor: NSColor.secondaryLabelColor,
            ]
        )
        return item
    }

    private func makeDeviceItem(_ model: TrayMenuItemModel) -> NSMenuItem {
        let rowHeight: CGFloat = 26.0
        let container = NSView(frame: NSRect(x: 0, y: 0, width: menuWidth, height: rowHeight))
        container.autoresizingMask = [.width]

        let dotColor = statusDotColor(for: model.connectionMode)
        let dot = StatusDotView(color: dotColor, size: 7.0)

        let titleLabel = NSTextField(labelWithString: model.label ?? "")
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        titleLabel.textColor = (model.connected == true) ? .labelColor : .secondaryLabelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let badgeText = model.statusText ?? ""
        let badgeLabel = NSTextField(labelWithString: badgeText)
        badgeLabel.translatesAutoresizingMaskIntoConstraints = false
        badgeLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        badgeLabel.textColor = (model.connectionMode == "lan" || model.connectionMode == "relay")
            ? dotColor
            : .secondaryLabelColor
        badgeLabel.setContentHuggingPriority(.required, for: .horizontal)
        badgeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

        container.addSubview(dot)
        container.addSubview(titleLabel)
        container.addSubview(badgeLabel)

        NSLayoutConstraint.activate([
            container.heightAnchor.constraint(equalToConstant: rowHeight),
            dot.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 14),
            dot.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            titleLabel.leadingAnchor.constraint(equalTo: dot.trailingAnchor, constant: 8),
            titleLabel.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            badgeLabel.leadingAnchor.constraint(greaterThanOrEqualTo: titleLabel.trailingAnchor, constant: 10),
            badgeLabel.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -14),
            badgeLabel.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        ])

        let item = NSMenuItem()
        item.isEnabled = false
        item.view = container
        return item
    }

    private func makeSwitchItem(_ model: TrayMenuItemModel) -> NSMenuItem {
        let rowHeight: CGFloat = 30.0
        let container = NSView(frame: NSRect(x: 0, y: 0, width: menuWidth, height: rowHeight))
        container.autoresizingMask = [.width]

        let titleLabel = NSTextField(labelWithString: model.label ?? "")
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let toggle = GreenToggleSwitch()
        let state: NSControl.StateValue = (model.checked == true) ? .on : .off
        toggle.state = state
        toggle.isEnabled = (model.enabled ?? true)
        toggle.target = self
        toggle.action = #selector(handleSwitchChanged(_:))
        toggle.setContentHuggingPriority(.required, for: .horizontal)

        container.addSubview(titleLabel)
        container.addSubview(toggle)

        NSLayoutConstraint.activate([
            container.heightAnchor.constraint(equalToConstant: rowHeight),
            titleLabel.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 14),
            titleLabel.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            toggle.leadingAnchor.constraint(greaterThanOrEqualTo: titleLabel.trailingAnchor, constant: 12),
            toggle.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -14),
            toggle.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        ])

        let actionName = model.action ?? ""
        let binding = SwitchBinding(control: toggle, id: model.id, action: actionName, state: state)
        switchBindingsById[model.id] = binding
        switchIdByControl[ObjectIdentifier(toggle)] = model.id

        let item = NSMenuItem()
        item.isEnabled = model.enabled ?? true
        item.view = container
        return item
    }

    private func makeActionItem(_ model: TrayMenuItemModel) -> NSMenuItem {
        let actionName = model.action ?? ""
        let isThisActionInFlight = !actionName.isEmpty && inFlightActions.contains(actionName)
        let isClickable = !actionName.isEmpty && (model.enabled ?? true) && !isThisActionInFlight
        let item = NSMenuItem(
            title: model.label ?? "",
            action: isClickable ? #selector(handleActionItemClicked(_:)) : nil,
            keyEquivalent: ""
        )
        item.target = self
        item.representedObject = actionName
        item.isEnabled = isClickable
        return item
    }

    private func applyModel(_ model: TrayModel) {
        if let button = statusItem.button {
            let nextTooltip = model.tooltip ?? model.title ?? "Narwal"
            if lastTooltip != nextTooltip {
                button.toolTip = nextTooltip
                lastTooltip = nextTooltip
            }
        }

        if lastAppliedModel == model {
            return
        }

        // Avoid tearing down an open menu while the user is interacting with NSSwitch.
        if menuIsOpen && anySwitchInFlight {
            return
        }
        if menuIsOpen, let prev = lastAppliedModel, let prevItems = prev.items, let nextItems = model.items {
            let prevIds = prevItems.map { $0.id }
            let nextIds = nextItems.map { $0.id }
            if prevIds == nextIds {
                let nonSwitchChanged = zip(prevItems, nextItems).contains { a, b in
                    a.kind != "switch" && a != b
                }
                if !nonSwitchChanged {
                    for sw in nextItems where sw.kind == "switch" {
                        guard let binding = switchBindingsById[sw.id], !binding.inFlight else { continue }
                        let nextState: NSControl.StateValue = (sw.checked == true) ? .on : .off
                        binding.state = nextState
                        binding.control?.state = nextState
                        binding.control?.isEnabled = (sw.enabled ?? true) && !binding.inFlight
                    }
                    lastAppliedModel = model
                    return
                }
            }
        }

        lastAppliedModel = model
        switchBindingsById.removeAll()
        switchIdByControl.removeAll()

        menu.removeAllItems()
        for item in model.items ?? [] {
            if item.separator == true {
                menu.addItem(NSMenuItem.separator())
                continue
            }
            switch item.kind {
            case "hint":
                menu.addItem(makeHintItem(label: item.label ?? ""))
            case "header":
                menu.addItem(makeHeaderItem(label: item.label ?? ""))
            case "device":
                menu.addItem(makeDeviceItem(item))
            case "empty":
                menu.addItem(makeEmptyItem(label: item.label ?? ""))
            case "action":
                menu.addItem(makeActionItem(item))
            case "switch":
                menu.addItem(makeSwitchItem(item))
            default:
                let menuItem = NSMenuItem(title: item.label ?? "", action: nil, keyEquivalent: "")
                menuItem.isEnabled = item.enabled ?? false
                menu.addItem(menuItem)
            }
        }
    }

    private func buildStatusRequest() -> URLRequest {
        var components = URLComponents(url: ipcURL.appendingPathComponent("v1/status"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "locale", value: locale)]
        let url = components?.url ?? ipcURL.appendingPathComponent("v1/status")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 1.8
        request.setValue("Bearer \(ipcToken)", forHTTPHeaderField: "Authorization")
        request.setValue(locale, forHTTPHeaderField: "Accept-Language")
        return request
    }

    private func pollStatus() {
        if pollInFlight {
            return
        }
        pollInFlight = true
        let requestEpoch = stateEpoch
        let request = buildStatusRequest()
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            defer {
                DispatchQueue.main.async {
                    self.pollInFlight = false
                }
            }
            if error != nil || (response as? HTTPURLResponse)?.statusCode != 200 {
                DispatchQueue.main.async {
                    if requestEpoch != self.stateEpoch { return }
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
                if requestEpoch != self.stateEpoch || self.anySwitchInFlight {
                    return
                }
                self.consecutiveFailures = 0
                self.applyModel(tray)
            }
        }.resume()
    }

    @objc private func handleSwitchChanged(_ sender: GreenToggleSwitch) {
        guard let switchId = switchIdByControl[ObjectIdentifier(sender)],
              let binding = switchBindingsById[switchId],
              !binding.inFlight,
              !binding.action.isEmpty else {
            return
        }
        let previousState = binding.state
        let targetEnabled = (sender.state == .on)
        binding.inFlight = true
        sender.isEnabled = false

        var request = URLRequest(url: ipcURL.appendingPathComponent("v1/action"))
        request.httpMethod = "POST"
        request.timeoutInterval = 5.0
        request.setValue("Bearer \(ipcToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(
            withJSONObject: ["action": binding.action, "enabled": targetEnabled],
            options: []
        )

        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
            let decoded = data.flatMap { try? JSONDecoder().decode(ActionEnvelope.self, from: $0) }
            let actionOK = (error == nil) && (statusCode == 200) && (decoded?.ok ?? false)
            if !actionOK {
                let detail = error?.localizedDescription ?? decoded?.error ?? "http-\(statusCode)"
                fputs("narwal-tray: action \(binding.action) failed: \(detail)\n", stderr)
            }
            DispatchQueue.main.async {
                binding.inFlight = false
                self.stateEpoch += 1
                if actionOK {
                    binding.state = targetEnabled ? .on : .off
                    sender.state = binding.state
                } else {
                    binding.state = previousState
                    sender.state = previousState
                }
                sender.isEnabled = true
                self.pollStatus()
            }
        }.resume()
    }

    @objc private func handleActionItemClicked(_ sender: NSMenuItem) {
        guard let action = sender.representedObject as? String,
              !action.isEmpty,
              !inFlightActions.contains(action) else {
            return
        }
        inFlightActions.insert(action)
        sender.isEnabled = false

        var request = URLRequest(url: ipcURL.appendingPathComponent("v1/action"))
        request.httpMethod = "POST"
        request.timeoutInterval = (action == "apply-plugin-update") ? 10.0 : 25.0
        request.setValue("Bearer \(ipcToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload: [String: Any] = (action == "apply-plugin-update")
            ? ["action": action, "async": true]
            : ["action": action]
        request.httpBody = try? JSONSerialization.data(
            withJSONObject: payload,
            options: []
        )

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
                self.inFlightActions.remove(action)
                if action == "quit-daemon" && actionOK {
                    NSApp.terminate(nil)
                    return
                }
                self.stateEpoch += 1
                self.lastAppliedModel = nil
                self.pollStatus()
                if action == "apply-plugin-update" {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
                        self?.pollStatus()
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                        self?.pollStatus()
                    }
                }
            }
        }.resume()
    }

    func applicationWillTerminate(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.removeObserver(self)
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

let locale = Locale.preferredLanguages.first ?? env["NARWAL_TRAY_LOCALE"] ?? "en"

signal(SIGTERM) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
signal(SIGINT) { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = NarwalTrayApp(ipcURL: ipcURL, ipcToken: ipcToken, locale: locale)
app.delegate = delegate
app.run()
