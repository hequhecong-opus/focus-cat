import Cocoa

/// 剪贴板流向监控器
/// 通过轮询 NSPasteboard.changeCount 检测剪贴板变化
/// 记录来源应用、内容类型、内容长度（不记录具体内容）
class ClipboardMonitor {
    private let socketClient: SocketClient
    private var pollTimer: DispatchSourceTimer?
    private var lastChangeCount: Int = 0
    private let pollIntervalSec: TimeInterval = 2.0

    init(socketClient: SocketClient) {
        self.socketClient = socketClient
        self.lastChangeCount = NSPasteboard.general.changeCount
    }

    func start() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + pollIntervalSec, repeating: pollIntervalSec)
        timer.setEventHandler { [weak self] in
            self?.checkClipboard()
        }
        timer.resume()
        pollTimer = timer

        print("[ClipboardMonitor] Started")
    }

    func stop() {
        pollTimer?.cancel()
        pollTimer = nil
    }

    private func checkClipboard() {
        let currentCount = NSPasteboard.general.changeCount
        guard currentCount != lastChangeCount else { return }
        lastChangeCount = currentCount

        // 获取来源应用（当前前台应用即为复制操作的来源）
        let sourceApp: String
        let sourceBundleId: String
        if let frontApp = NSWorkspace.shared.frontmostApplication {
            sourceApp = frontApp.localizedName ?? "Unknown"
            sourceBundleId = frontApp.bundleIdentifier ?? "unknown"
        } else {
            sourceApp = "Unknown"
            sourceBundleId = "unknown"
        }

        // 判断内容类型和长度
        let (contentType, contentLength) = detectContentInfo()

        let event: [String: Any] = [
            "type": "clipboard_flow",
            "payload": [
                "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                "sourceApp": sourceApp,
                "sourceBundleId": sourceBundleId,
                "contentType": contentType,
                "contentLength": contentLength,
            ]
        ]

        if let data = try? JSONSerialization.data(withJSONObject: event),
           let jsonString = String(data: data, encoding: .utf8) {
            socketClient.send(jsonString: jsonString)
        }
    }

    private func detectContentInfo() -> (String, Int) {
        let pasteboard = NSPasteboard.general
        let types = pasteboard.types ?? []

        // 优先检查文件
        if types.contains(.fileURL) {
            let items = pasteboard.pasteboardItems?.count ?? 1
            return ("file", items)
        }

        // 检查图片
        if types.contains(.tiff) || types.contains(.png) {
            if let imgData = pasteboard.data(forType: .tiff) ?? pasteboard.data(forType: .png) {
                return ("image", imgData.count)
            }
            return ("image", 0)
        }

        // 检查文本
        if let text = pasteboard.string(forType: .string) {
            return ("text", text.count)
        }

        return ("other", 0)
    }
}
