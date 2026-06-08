import Cocoa
import CoreGraphics

/// 鼠标活动监控器
/// 通过 CGEventTap 监听鼠标移动、点击、滚动，每 10 秒汇总上报
class MouseMonitor {
    private let socketClient: SocketClient
    fileprivate var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var reportTimer: DispatchSourceTimer?

    // 10 秒窗口内的累计数据
    private var movePixels: Double = 0
    private var moveCount: Int = 0
    private var clickCount: Int = 0
    private var scrollDeltaY: Double = 0
    private var lastMouseLocation: CGPoint?

    private let reportIntervalSec: TimeInterval = 10.0

    init(socketClient: SocketClient) {
        self.socketClient = socketClient
    }

    func start() {
        let eventMask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue) |
            (1 << CGEventType.leftMouseDragged.rawValue) |
            (1 << CGEventType.rightMouseDragged.rawValue)

        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: eventMask,
            callback: mouseEventCallback,
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            print("[MouseMonitor] Failed to create event tap. Accessibility permission required.")
            return
        }

        eventTap = tap
        runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)

        // 定期汇报
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + reportIntervalSec, repeating: reportIntervalSec)
        timer.setEventHandler { [weak self] in
            self?.report()
        }
        timer.resume()
        reportTimer = timer

        print("[MouseMonitor] Started")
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

    func onMouseMove(location: CGPoint) {
        if let last = lastMouseLocation {
            let dx = Double(location.x - last.x)
            let dy = Double(location.y - last.y)
            movePixels += (dx * dx + dy * dy).squareRoot()
        }
        lastMouseLocation = location
        moveCount += 1
    }

    func onClick() {
        clickCount += 1
    }

    func onScroll(deltaY: Double) {
        scrollDeltaY += abs(deltaY)
    }

    private func report() {
        // 没有活动就不上报
        guard moveCount > 0 || clickCount > 0 || scrollDeltaY > 0 else { return }

        let event: [String: Any] = [
            "type": "mouse_activity",
            "payload": [
                "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                "movePixels": Int(movePixels),
                "moveCount": moveCount,
                "clickCount": clickCount,
                "scrollDeltaY": Int(scrollDeltaY),
            ]
        ]

        if let data = try? JSONSerialization.data(withJSONObject: event),
           let jsonString = String(data: data, encoding: .utf8) {
            socketClient.send(jsonString: jsonString)
        }

        // 重置
        movePixels = 0
        moveCount = 0
        clickCount = 0
        scrollDeltaY = 0
    }
}

/// CGEventTap 回调
private func mouseEventCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let userInfo = userInfo {
            let monitor = Unmanaged<MouseMonitor>.fromOpaque(userInfo).takeUnretainedValue()
            if let tap = monitor.eventTap {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
        }
        return Unmanaged.passUnretained(event)
    }

    guard let userInfo = userInfo else {
        return Unmanaged.passUnretained(event)
    }
    let monitor = Unmanaged<MouseMonitor>.fromOpaque(userInfo).takeUnretainedValue()

    switch type {
    case .mouseMoved, .leftMouseDragged, .rightMouseDragged:
        monitor.onMouseMove(location: event.location)
    case .leftMouseDown, .rightMouseDown:
        monitor.onClick()
    case .scrollWheel:
        let deltaY = event.getDoubleValueField(.scrollWheelEventDeltaAxis1)
        monitor.onScroll(deltaY: deltaY)
    default:
        break
    }

    return Unmanaged.passUnretained(event)
}


