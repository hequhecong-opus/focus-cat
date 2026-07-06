import Foundation
import Cocoa

/// agent 任务派发员 Swift Helper
/// 通过 Unix Domain Socket 向 Node.js 主进程推送截屏事件
/// 采集内容：定时截屏（ScreenCapturer）—— 活动监听器已迁 friday，本 helper 只保留截屏

guard CommandLine.arguments.count > 1 else {
    print("Usage: AgentDispatcherHelper <socket_path>")
    exit(1)
}

let socketPath = CommandLine.arguments[1]
print("[AgentDispatcherHelper] Starting with socket: \(socketPath)")

// 初始化 Socket 客户端
let socketClient = SocketClient(socketPath: socketPath)
socketClient.connect()

// 初始化截屏器（活动监听器已迁 friday，只留 ScreenCapturer）
let screenCapturer = ScreenCapturer(socketClient: socketClient)

// 定时截屏（每 30 秒）
let screenshotTimer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
screenshotTimer.schedule(deadline: .now() + 10.0, repeating: 30.0)
screenshotTimer.setEventHandler {
    screenCapturer.capture()
}
screenshotTimer.resume()

print("[AgentDispatcherHelper] Screenshot monitor started (activity monitors migrated to friday)")

// 注册退出信号处理
func shutdownAll() {
    socketClient.disconnect()
}

let signalSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
signalSource.setEventHandler {
    print("[AgentDispatcherHelper] Received SIGTERM, shutting down...")
    shutdownAll()
    exit(0)
}
signalSource.resume()
signal(SIGTERM, SIG_IGN)

let interruptSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
interruptSource.setEventHandler {
    print("[AgentDispatcherHelper] Received SIGINT, shutting down...")
    shutdownAll()
    exit(0)
}
interruptSource.resume()
signal(SIGINT, SIG_IGN)

print("[AgentDispatcherHelper] Running... Press Ctrl+C to stop.")

// 运行主 RunLoop（必须在主线程，CGEventTap 需要）
RunLoop.main.run()
