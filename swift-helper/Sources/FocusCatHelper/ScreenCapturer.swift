import Cocoa
import CoreGraphics

/// 截屏服务
/// 接收 Node.js 端的截屏请求，使用 CGWindowListCreateImage 截取完整屏幕
/// 保存到指定目录后通过 Socket 返回文件路径
class ScreenCapturer {
    private let socketClient: SocketClient
    private let screenshotDir: String
    private var isScreenLocked: Bool = false

    init(socketClient: SocketClient) {
        self.socketClient = socketClient
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        self.screenshotDir = "\(home)/cat_screenshot"

        // 确保目录存在
        try? FileManager.default.createDirectory(
            atPath: screenshotDir,
            withIntermediateDirectories: true,
            attributes: nil
        )

        // 监听锁屏/解锁事件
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
}
