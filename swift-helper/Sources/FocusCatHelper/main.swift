import Foundation
import Cocoa

/// 专注喵 Swift Helper
/// 负责系统级数据采集，通过 Unix Domain Socket 向 Node.js 主进程推送事件流
/// 采集内容：窗口焦点、App 切换、键盘节奏（仅频率，不记录内容）

guard CommandLine.arguments.count > 1 else {
    print("Usage: FocusCatHelper <socket_path>")
    exit(1)
}

let socketPath = CommandLine.arguments[1]
print("[FocusCatHelper] Starting with socket: \(socketPath)")

// 初始化 Socket 客户端
let socketClient = SocketClient(socketPath: socketPath)
socketClient.connect()

// 初始化所有监控器
let windowMonitor = WindowMonitor(socketClient: socketClient)
let keyboardMonitor = KeyboardMonitor(socketClient: socketClient)
let mouseMonitor = MouseMonitor(socketClient: socketClient)
let systemMonitor = SystemMonitor(socketClient: socketClient)
let browserMonitor = BrowserMonitor(socketClient: socketClient)
let clipboardMonitor = ClipboardMonitor(socketClient: socketClient)
let screenCapturer = ScreenCapturer(socketClient: socketClient)

// 启动所有监控
windowMonitor.start()
keyboardMonitor.start()
mouseMonitor.start()
systemMonitor.start()
browserMonitor.start()
clipboardMonitor.start()

// 定时截屏（每 60 秒）
let screenshotTimer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
screenshotTimer.schedule(deadline: .now() + 10.0, repeating: 60.0)
screenshotTimer.setEventHandler {
    screenCapturer.capture()
}
screenshotTimer.resume()

print("[FocusCatHelper] All monitors started (window, keyboard, mouse, system, browser, clipboard, screenshot)")

// 注册退出信号处理
func shutdownAll() {
    windowMonitor.stop()
    keyboardMonitor.stop()
    mouseMonitor.stop()
    systemMonitor.stop()
    browserMonitor.stop()
    clipboardMonitor.stop()
    socketClient.disconnect()
}

let signalSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
signalSource.setEventHandler {
    print("[FocusCatHelper] Received SIGTERM, shutting down...")
    shutdownAll()
    exit(0)
}
signalSource.resume()
signal(SIGTERM, SIG_IGN)

let interruptSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
interruptSource.setEventHandler {
    print("[FocusCatHelper] Received SIGINT, shutting down...")
    shutdownAll()
    exit(0)
}
interruptSource.resume()
signal(SIGINT, SIG_IGN)

print("[FocusCatHelper] Running... Press Ctrl+C to stop.")

// 运行主 RunLoop（必须在主线程，CGEventTap 需要）
RunLoop.main.run()
