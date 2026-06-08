import Cocoa
import ApplicationServices

/// 窗口焦点监控器
/// 监听当前活跃窗口变化和 App 切换事件
class WindowMonitor {
    private let socketClient: SocketClient
    private var lastAppBundleId: String = ""
    private var lastAppName: String = ""
    private var lastWindowTitle: String = ""
    private var pollTimer: DispatchSourceTimer?

    init(socketClient: SocketClient) {
        self.socketClient = socketClient
    }

    func start() {
        // 注册 App 激活通知
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(activeAppChanged(_:)),
            name: NSWorkspace.didActivateApplicationNotification,
            object: nil
        )

        // 定时轮询窗口标题（标题变化没有通知）
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now(), repeating: 1.0)
        timer.setEventHandler { [weak self] in
            self?.pollCurrentWindow()
        }
        timer.resume()
        pollTimer = timer

        print("[WindowMonitor] Started")
    }

    func stop() {
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        pollTimer?.cancel()
        pollTimer = nil
    }

    @objc private func activeAppChanged(_ notification: Notification) {
        guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
            return
        }

        let newBundleId = app.bundleIdentifier ?? "unknown"
        let newAppName = app.localizedName ?? "Unknown"

        // 发送 App 切换事件
        if !lastAppBundleId.isEmpty && lastAppBundleId != newBundleId {
            let switchEvent: [String: Any] = [
                "type": "app_switch",
                "payload": [
                    "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                    "fromApp": lastAppName,
                    "toApp": newAppName,
                    "fromBundleId": lastAppBundleId,
                    "toBundleId": newBundleId,
                ]
            ]
            sendJSON(switchEvent)
        }

        lastAppBundleId = newBundleId
        lastAppName = newAppName
    }

    private func pollCurrentWindow() {
        guard let frontApp = NSWorkspace.shared.frontmostApplication else { return }

        let bundleId = frontApp.bundleIdentifier ?? "unknown"
        let appName = frontApp.localizedName ?? "Unknown"
        let windowTitle = getActiveWindowTitle(pid: frontApp.processIdentifier) ?? appName

        // 仅在窗口标题或 App 发生变化时发送事件
        if windowTitle != lastWindowTitle || bundleId != lastAppBundleId {
            lastWindowTitle = windowTitle
            lastAppBundleId = bundleId
            lastAppName = appName

            let focusEvent: [String: Any] = [
                "type": "window_focus",
                "payload": [
                    "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                    "appName": appName,
                    "windowTitle": windowTitle,
                    "bundleId": bundleId,
                ]
            ]
            sendJSON(focusEvent)
        }
    }

    /// 通过 Accessibility API 获取当前活跃窗口标题
    private func getActiveWindowTitle(pid: pid_t) -> String? {
        let appElement = AXUIElementCreateApplication(pid)
        var focusedWindow: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedWindow)

        guard result == .success, let windowElement = focusedWindow else {
            return nil
        }

        var titleValue: CFTypeRef?
        let titleResult = AXUIElementCopyAttributeValue(windowElement as! AXUIElement, kAXTitleAttribute as CFString, &titleValue)

        guard titleResult == .success, let title = titleValue as? String else {
            return nil
        }

        return title
    }

    private func sendJSON(_ dict: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: dict),
              let jsonString = String(data: data, encoding: .utf8) else {
            return
        }
        socketClient.send(jsonString: jsonString)
    }
}
