import Cocoa
import CoreGraphics
import ApplicationServices

/// 截屏服务
/// 使用 CGWindowListCreateImage 截取屏幕，保存后通过 Socket 返回文件路径
/// 支持截屏黑名单：按 App bundleId 和浏览器 URL 域名两种粒度过滤
class ScreenCapturer {
    private let socketClient: SocketClient
    private let screenshotDir: String
    private var isScreenLocked: Bool = false

    // MARK: - 截屏黑名单配置

    /// App 粒度黑名单：这些 App 在前台时不截屏
    private let blockedBundleIds: Set<String> = [
        "com.alibaba.alilang3.osx",         // 阿里郎
        "com.alibaba.security.AliEntSafe",   // 阿里安全客户端
    ]

    /// 浏览器 bundleId（命中时进一步检查 URL）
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

    /// 浏览器 URL 域名黑名单：当前页面域名包含以下任一关键词时不截屏
    private let blockedDomainPatterns: [String] = [
        "aliwei.alibaba-inc.com",   // 阿里味
        "alilang.alibaba-inc.com",  // 阿里郎 Web 端
        "hr.alibaba-inc.com",       // HR 系统
        "salary.",                  // 薪资相关
        "perf.alibaba-inc.com",     // 绩效系统
        "aliway.com",               // 阿里内网社区
    ]

    init(socketClient: SocketClient) {
        self.socketClient = socketClient
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        self.screenshotDir = "\(home)/cat_screenshot"

        try? FileManager.default.createDirectory(
            atPath: screenshotDir,
            withIntermediateDirectories: true,
            attributes: nil
        )

        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(onScreenLocked),
            name: NSNotification.Name("com.apple.screenIsLocked"),
            object: nil
        )
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(onScreenUnlocked),
            name: NSNotification.Name("com.apple.screenIsUnlocked"),
            object: nil
        )
    }

    @objc private func onScreenLocked() {
        isScreenLocked = true
    }

    @objc private func onScreenUnlocked() {
        isScreenLocked = false
    }

    /// 执行一次截屏，保存为 PNG，通过 socket 发回路径
    func capture() {
        if isScreenLocked {
            print("[ScreenCapturer] Skipping: screen locked")
            return
        }

        // 黑名单检查
        if let skipReason = checkBlacklist() {
            print("[ScreenCapturer] Skipping: \(skipReason)")
            sendSkipped(reason: skipReason)
            return
        }
        let timestamp = Int(Date().timeIntervalSince1970 * 1000)
        let filePath = "\(screenshotDir)/capture_\(timestamp).png"

        // CGWindowListCreateImage 截取整个屏幕（含所有窗口）
        guard let image = CGWindowListCreateImage(
            CGRect.null,  // null = 整个屏幕
            .optionOnScreenOnly,
            kCGNullWindowID,
            [.bestResolution]
        ) else {
            print("[ScreenCapturer] Failed to capture screen")
            sendError(timestamp: timestamp)
            return
        }

        // 保存为 PNG
        let bitmapRep = NSBitmapImageRep(cgImage: image)
        guard let pngData = bitmapRep.representation(using: .png, properties: [:]) else {
            print("[ScreenCapturer] Failed to encode PNG")
            sendError(timestamp: timestamp)
            return
        }

        do {
            try pngData.write(to: URL(fileURLWithPath: filePath))
        } catch {
            print("[ScreenCapturer] Failed to write file: \(error)")
            sendError(timestamp: timestamp)
            return
        }

        // 通过 socket 通知 Node.js 端
        let event: [String: Any] = [
            "type": "screenshot_ready",
            "payload": [
                "timestamp": timestamp,
                "filePath": filePath,
            ]
        ]

        if let data = try? JSONSerialization.data(withJSONObject: event),
           let jsonString = String(data: data, encoding: .utf8) {
            socketClient.send(jsonString: jsonString)
        }
    }

    private func sendError(timestamp: Int) {
        let event: [String: Any] = [
            "type": "screenshot_ready",
            "payload": [
                "timestamp": timestamp,
                "filePath": "",
                "error": "capture_failed",
            ]
        ]
        if let data = try? JSONSerialization.data(withJSONObject: event),
           let jsonString = String(data: data, encoding: .utf8) {
            socketClient.send(jsonString: jsonString)
        }
    }

    private func sendSkipped(reason: String) {
        let event: [String: Any] = [
            "type": "screenshot_skipped",
            "payload": [
                "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                "reason": reason,
            ]
        ]
        if let data = try? JSONSerialization.data(withJSONObject: event),
           let jsonString = String(data: data, encoding: .utf8) {
            socketClient.send(jsonString: jsonString)
        }
    }

    // MARK: - 黑名单检查

    /// 检查当前前台 App 是否命中黑名单，返回跳过原因（nil 表示不跳过）
    private func checkBlacklist() -> String? {
        guard let frontApp = NSWorkspace.shared.frontmostApplication,
              let bundleId = frontApp.bundleIdentifier else {
            return nil
        }

        let appName = frontApp.localizedName ?? bundleId

        // 1. App 粒度：直接匹配 bundleId
        if blockedBundleIds.contains(bundleId) {
            return "blocked app: \(appName) (\(bundleId))"
        }

        // 2. 浏览器 URL 粒度：先判断是不是浏览器，再检查 URL
        if browserBundleIds.contains(bundleId) {
            if let url = getBrowserUrl(pid: frontApp.processIdentifier, bundleId: bundleId) {
                let domain = extractDomain(from: url).lowercased()
                for pattern in blockedDomainPatterns {
                    if domain.contains(pattern.lowercased()) {
                        return "blocked url: \(pattern) in \(appName)"
                    }
                }
            }
        }

        return nil
    }

    // MARK: - 浏览器 URL 获取

    private func getBrowserUrl(pid: pid_t, bundleId: String) -> String? {
        let appElement = AXUIElementCreateApplication(pid)
        var focusedWindow: CFTypeRef?
        guard AXUIElementCopyAttributeValue(
            appElement, kAXFocusedWindowAttribute as CFString, &focusedWindow
        ) == .success else {
            return nil
        }

        let windowElement = focusedWindow as! AXUIElement

        // 优先尝试 AXDocument（Chrome/Edge/Brave/Safari 支持）
        var docValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(windowElement, "AXDocument" as CFString, &docValue) == .success,
           let urlString = docValue as? String {
            return urlString
        }

        // 降级：遍历 Toolbar 或子元素树查找地址栏（Firefox 等不支持 AXDocument 的浏览器）
        var toolbar: CFTypeRef?
        if AXUIElementCopyAttributeValue(windowElement, "AXToolbar" as CFString, &toolbar) == .success {
            return findUrlInChildren(element: toolbar as! AXUIElement, depth: 0)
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

            if let found = findUrlInChildren(element: child, depth: depth + 1) {
                return found
            }
        }

        return nil
    }

    private func looksLikeUrl(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        return trimmed.hasPrefix("http://") ||
               trimmed.hasPrefix("https://") ||
               (trimmed.contains(".") && !trimmed.contains(" ") && trimmed.count > 4)
    }

    private func normalizeUrl(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            return trimmed
        }
        return "https://\(trimmed)"
    }

    private func extractDomain(from url: String) -> String {
        guard let components = URLComponents(string: url),
              let host = components.host else {
            let cleaned = url
                .replacingOccurrences(of: "https://", with: "")
                .replacingOccurrences(of: "http://", with: "")
            return String(cleaned.prefix(while: { $0 != "/" }))
        }
        return host
    }
}
