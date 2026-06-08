import Cocoa
import CoreGraphics

/// 键盘节奏监控器
/// 通过 CGEventTap 监听键盘事件，统计打字密度和节奏（不记录任何按键内容）
class KeyboardMonitor {
    private let socketClient: SocketClient
    fileprivate var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var keyCountInWindow: Int = 0
    private var windowStartTime: Date = Date()
    private let reportIntervalSec: TimeInterval = 5.0
    private var reportTimer: DispatchSourceTimer?

    init(socketClient: SocketClient) {
        self.socketClient = socketClient
    }

    func start() {
        // 创建 CGEventTap 监听键盘按下事件
        let eventMask: CGEventMask = (1 << CGEventType.keyDown.rawValue)

        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: eventMask,
            callback: keyboardEventCallback,
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            print("[KeyboardMonitor] Failed to create event tap. Accessibility permission required.")
            return
        }

        eventTap = tap
        runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)

        // 定期汇报键盘节奏
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + reportIntervalSec, repeating: reportIntervalSec)
        timer.setEventHandler { [weak self] in
            self?.reportKeyboardRhythm()
        }
        timer.resume()
        reportTimer = timer

        print("[KeyboardMonitor] Started")
    }

    func stop() {
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        if let source = runLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
        }
        reportTimer?.cancel()
        reportTimer = nil
        eventTap = nil
        runLoopSource = nil
    }

    /// 由 CGEventTap 回调调用，统计按键次数
    func onKeyEvent() {
        keyCountInWindow += 1
    }

    private func reportKeyboardRhythm() {
        let now = Date()
        let intervalMs = Int(now.timeIntervalSince(windowStartTime) * 1000)
        let count = keyCountInWindow

        // 重置窗口
        keyCountInWindow = 0
        windowStartTime = now

        let event: [String: Any] = [
            "type": "keyboard_rhythm",
            "payload": [
                "timestamp": Int(now.timeIntervalSince1970 * 1000),
                "keyCount": count,
                "intervalMs": intervalMs,
            ]
        ]

        guard let data = try? JSONSerialization.data(withJSONObject: event),
              let jsonString = String(data: data, encoding: .utf8) else {
            return
        }
        socketClient.send(jsonString: jsonString)
    }
}

/// CGEventTap 的 C 风格回调函数
private func keyboardEventCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    // 如果 tap 被系统禁用（超时等），重新启用
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let userInfo = userInfo {
            let monitor = Unmanaged<KeyboardMonitor>.fromOpaque(userInfo).takeUnretainedValue()
            if let tap = monitor.eventTap {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
        }
        return Unmanaged.passUnretained(event)
    }

    if type == .keyDown, let userInfo = userInfo {
        let monitor = Unmanaged<KeyboardMonitor>.fromOpaque(userInfo).takeUnretainedValue()
        monitor.onKeyEvent()
    }

    return Unmanaged.passUnretained(event)
}


