import Cocoa
import ApplicationServices

/// 浏览器 URL 监控器
/// 当前台应用是浏览器时，通过 Accessibility API 获取地址栏 URL
/// 每 5 秒轮询一次，仅在 URL 变化时上报
class BrowserMonitor {
    private let socketClient: SocketClient
    private var pollTimer: DispatchSourceTimer?
    private var lastUrl: String = ""
    private let pollIntervalSec: TimeInterval = 5.0

    /// 主流浏览器 Bundle ID
    private let browserBundleIds: Set<String> = [
        "com.google.Chrome",
        "com.google.Chrome.canary",
        "com.apple.Safari",
        "org.mozilla.firefox",
        "com.microsoft.edgemac",
        "com.brave.Browser",
        "com.operasoftware.Opera",
        "company.thebrowser.Browser",  // Arc
        "com.vivaldi.Vivaldi",
    ]

    init(socketClient: SocketClient) {
        self.socketClient = socketClient
    }

    func start() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + 3.0, repeating: pollIntervalSec)
        timer.setEventHandler { [weak self] in
            self?.pollBrowserUrl()
        }
        timer.resume()
        pollTimer = timer

        print("[BrowserMonitor] Started")
    }

    func stop() {
        pollTimer?.cancel()
        pollTimer = nil
    }

    private func pollBrowserUrl() {
        guard let frontApp = NSWorkspace.shared.frontmostApplication,
              let bundleId = frontApp.bundleIdentifier,
              browserBundleIds.contains(bundleId) else {
            return
        }

        let appName = frontApp.localizedName ?? "Browser"
        guard let url = getUrlFromBrowser(pid: frontApp.processIdentifier, bundleId: bundleId) else {
            return
        }

        // 仅在 URL 变化时上报
        guard url != lastUrl, !url.isEmpty else { return }
        lastUrl = url

        let domain = extractDomain(from: url)

        let event: [String: Any] = [
            "type": "browser_url",
            "payload": [
                "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                "url": url,
                "domain": domain,
                "browserApp": appName,
                "browserBundleId": bundleId,
            ]
        ]

        if let data = try? JSONSerialization.data(withJSONObject: event),
           let jsonString = String(data: data, encoding: .utf8) {
            socketClient.send(jsonString: jsonString)
        }
    }

    /// 通过 Accessibility API 从浏览器窗口获取 URL
    private func getUrlFromBrowser(pid: pid_t, bundleId: String) -> String? {
        let appElement = AXUIElementCreateApplication(pid)

        // Chrome/Edge/Brave/Arc: 地址栏是 AXTextField，role description 含 "address"
        // Safari: 地址栏的结构不同，需要遍历查找

        if bundleId == "com.apple.Safari" {
            return getSafariUrl(appElement: appElement)
        } else {
            return getChromiumUrl(appElement: appElement)
        }
    }

    /// Chromium 系浏览器：查找地址栏 AXTextField
    private func getChromiumUrl(appElement: AXUIElement) -> String? {
        // 获取 focused window
        var focusedWindow: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedWindow) == .success else {
            return nil
        }

        // 获取 window 的 AXToolbar
        var toolbar: CFTypeRef?
        let windowElement = focusedWindow as! AXUIElement

        // 尝试直接获取 AXDocument（Chrome 支持）
        var docValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(windowElement, "AXDocument" as CFString, &docValue) == .success,
           let urlString = docValue as? String {
            return urlString
        }

        // 回退：遍历子元素找 toolbar 中的 text field
        guard AXUIElementCopyAttributeValue(windowElement, "AXToolbar" as CFString, &toolbar) == .success else {
            return findUrlInChildren(element: windowElement, depth: 0)
        }

        return findUrlInChildren(element: toolbar as! AXUIElement, depth: 0)
    }

    /// Safari：通过遍历 UI 层级找到地址栏
    private func getSafariUrl(appElement: AXUIElement) -> String? {
        var focusedWindow: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedWindow) == .success else {
            return nil
        }

        // Safari 也支持 AXDocument
        let windowElement = focusedWindow as! AXUIElement
        var docValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(windowElement, "AXDocument" as CFString, &docValue) == .success,
           let urlString = docValue as? String {
            return urlString
        }

        return findUrlInChildren(element: windowElement, depth: 0)
    }

    /// 递归查找 URL 文本框（限制深度避免性能问题）
    private func findUrlInChildren(element: AXUIElement, depth: Int) -> String? {
        guard depth < 6 else { return nil }

        var children: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children) == .success,
              let childArray = children as? [AXUIElement] else {
            return nil
        }

        for child in childArray {
            // 检查是否是文本字段
            var role: CFTypeRef?
            AXUIElementCopyAttributeValue(child, kAXRoleAttribute as CFString, &role)
            let roleStr = role as? String ?? ""

            if roleStr == kAXTextFieldRole as String || roleStr == kAXComboBoxRole as String {
                var value: CFTypeRef?
                if AXUIElementCopyAttributeValue(child, kAXValueAttribute as CFString, &value) == .success,
                   let text = value as? String,
                   looksLikeUrl(text) {
                    return normalizeUrl(text)
                }
            }

            // 递归子元素
            if let found = findUrlInChildren(element: child, depth: depth + 1) {
                return found
            }
        }

        return nil
    }

    /// 简单判断是否像 URL
    private func looksLikeUrl(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        return trimmed.hasPrefix("http://") ||
               trimmed.hasPrefix("https://") ||
               trimmed.contains(".") && !trimmed.contains(" ") && trimmed.count > 4
    }

    /// 标准化 URL（补全 scheme）
    private func normalizeUrl(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            return trimmed
        }
        return "https://\(trimmed)"
    }

    /// 从 URL 提取域名
    private func extractDomain(from url: String) -> String {
        guard let components = URLComponents(string: url),
              let host = components.host else {
            // 简单回退
            let cleaned = url
                .replacingOccurrences(of: "https://", with: "")
                .replacingOccurrences(of: "http://", with: "")
            return String(cleaned.prefix(while: { $0 != "/" }))
        }
        return host
    }
}
