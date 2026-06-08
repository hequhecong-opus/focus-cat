import Cocoa
import IOKit
import IOKit.ps
import CoreAudio

/// 系统状态监控器
/// 每 30 秒采集一次：系统空闲时长、屏幕数量、电池电量、充电状态、麦克风使用状态
/// 锁屏/解锁事件通过 DistributedNotificationCenter 实时推送
class SystemMonitor {
    private let socketClient: SocketClient
    private var pollTimer: DispatchSourceTimer?
    private let pollIntervalSec: TimeInterval = 30.0

    init(socketClient: SocketClient) {
        self.socketClient = socketClient
    }

    func start() {
        // 定时采集系统状态
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + 5.0, repeating: pollIntervalSec)
        timer.setEventHandler { [weak self] in
            self?.reportSystemState()
        }
        timer.resume()
        pollTimer = timer

        // 监听锁屏/解锁事件
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(screenLocked),
            name: NSNotification.Name("com.apple.screenIsLocked"),
            object: nil
        )
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(screenUnlocked),
            name: NSNotification.Name("com.apple.screenIsUnlocked"),
            object: nil
        )

        print("[SystemMonitor] Started")
    }

    func stop() {
        pollTimer?.cancel()
        pollTimer = nil
        DistributedNotificationCenter.default().removeObserver(self)
    }

    // MARK: - 系统状态采集

    private func reportSystemState() {
        let idleSeconds = getSystemIdleTime()
        let screenCount = NSScreen.screens.count
        let battery = getBatteryInfo()
        let micInUse = isMicrophoneInUse()

        let event: [String: Any] = [
            "type": "system_state",
            "payload": [
                "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                "idleSeconds": Int(idleSeconds),
                "screenCount": screenCount,
                "batteryLevel": battery.level,
                "isCharging": battery.isCharging,
                "micInUse": micInUse,
            ]
        ]
        sendJSON(event)
    }

    // MARK: - 系统空闲时间（IOKit HIDIdleTime）

    private func getSystemIdleTime() -> Double {
        var iterator: io_iterator_t = 0
        let result = IOServiceGetMatchingServices(
            kIOMainPortDefault,
            IOServiceMatching("IOHIDSystem"),
            &iterator
        )
        guard result == KERN_SUCCESS else { return 0 }
        defer { IOObjectRelease(iterator) }

        let entry = IOIteratorNext(iterator)
        guard entry != 0 else { return 0 }
        defer { IOObjectRelease(entry) }

        var unmanagedDict: Unmanaged<CFMutableDictionary>?
        let kr = IORegistryEntryCreateCFProperties(entry, &unmanagedDict, kCFAllocatorDefault, 0)
        guard kr == KERN_SUCCESS, let dict = unmanagedDict?.takeRetainedValue() as? [String: Any] else {
            return 0
        }

        if let idleTime = dict["HIDIdleTime"] as? Int64 {
            return Double(idleTime) / 1_000_000_000.0 // 纳秒转秒
        }
        return 0
    }

    // MARK: - 电池状态（IOKit PowerSource）

    private func getBatteryInfo() -> (level: Int, isCharging: Bool) {
        guard let snapshot = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let sources = IOPSCopyPowerSourcesList(snapshot)?.takeRetainedValue() as? [Any],
              let firstSource = sources.first,
              let desc = IOPSGetPowerSourceDescription(snapshot, firstSource as CFTypeRef)?.takeUnretainedValue() as? [String: Any] else {
            return (level: 100, isCharging: true) // 台式机默认
        }

        let level = desc[kIOPSCurrentCapacityKey] as? Int ?? 100
        let isCharging = (desc[kIOPSPowerSourceStateKey] as? String) == kIOPSACPowerValue

        return (level: level, isCharging: isCharging)
    }

    // MARK: - 麦克风使用状态（CoreAudio）

    private func isMicrophoneInUse() -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )

        var deviceID: AudioDeviceID = 0
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)

        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address, 0, nil, &size, &deviceID
        )
        guard status == noErr, deviceID != 0 else { return false }

        // 检查输入设备是否正在运行
        var isRunning: UInt32 = 0
        var runningSize = UInt32(MemoryLayout<UInt32>.size)
        var runningAddress = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
            mScope: kAudioObjectPropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )

        let runStatus = AudioObjectGetPropertyData(
            deviceID, &runningAddress, 0, nil, &runningSize, &isRunning
        )
        return runStatus == noErr && isRunning != 0
    }

    // MARK: - 锁屏/解锁事件

    @objc private func screenLocked() {
        let event: [String: Any] = [
            "type": "screen_lock",
            "payload": [
                "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                "isLocked": true,
            ]
        ]
        sendJSON(event)
    }

    @objc private func screenUnlocked() {
        let event: [String: Any] = [
            "type": "screen_lock",
            "payload": [
                "timestamp": Int(Date().timeIntervalSince1970 * 1000),
                "isLocked": false,
            ]
        ]
        sendJSON(event)
    }

    // MARK: - 工具方法

    private func sendJSON(_ dict: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: dict),
              let jsonString = String(data: data, encoding: .utf8) else { return }
        socketClient.send(jsonString: jsonString)
    }
}