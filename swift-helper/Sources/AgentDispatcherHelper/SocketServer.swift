import Foundation

/// Unix Domain Socket 服务端，用于向 Node.js 主进程发送采集数据
class SocketClient {
    private var socketPath: String
    private var outputStream: OutputStream?
    private let queue = DispatchQueue(label: "com.agentdispatcher.socket", qos: .utility)
    private var isConnected = false
    private var retryTimer: DispatchSourceTimer?

    init(socketPath: String) {
        self.socketPath = socketPath
    }

    func connect() {
        queue.async { [weak self] in
            self?.attemptConnection()
        }
    }

    private func attemptConnection() {
        var readStream: Unmanaged<CFReadStream>?
        var writeStream: Unmanaged<CFWriteStream>?

        CFStreamCreatePairWithSocketToHost(nil, socketPath as CFString, 0, &readStream, &writeStream)

        // 使用 Unix Domain Socket
        let socketFD = socket(AF_UNIX, SOCK_STREAM, 0)
        guard socketFD >= 0 else {
            print("[SocketClient] Failed to create socket")
            scheduleRetry()
            return
        }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = socketPath.utf8CString
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            let bound = MemoryLayout.size(ofValue: ptr.pointee)
            pathBytes.withUnsafeBufferPointer { buf in
                let count = min(buf.count, bound)
                memcpy(ptr, buf.baseAddress!, count)
            }
        }

        let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let result = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Foundation.connect(socketFD, sockPtr, addrLen)
            }
        }

        guard result == 0 else {
            print("[SocketClient] Failed to connect: \(String(cString: strerror(errno)))")
            close(socketFD)
            scheduleRetry()
            return
        }

        outputStream = OutputStream(toFileAtPath: "/dev/fd/\(socketFD)", append: true)
        // 使用文件描述符直接写入
        self.isConnected = true
        self.socketFileDescriptor = socketFD
        print("[SocketClient] Connected to \(socketPath)")
    }

    private var socketFileDescriptor: Int32 = -1

    func send(jsonString: String) {
        queue.async { [weak self] in
            guard let self = self, self.isConnected, self.socketFileDescriptor >= 0 else { return }
            let message = jsonString + "\n"
            message.withCString { ptr in
                let length = strlen(ptr)
                let written = write(self.socketFileDescriptor, ptr, length)
                if written < 0 {
                    print("[SocketClient] Write error: \(String(cString: strerror(errno)))")
                    self.isConnected = false
                    close(self.socketFileDescriptor)
                    self.socketFileDescriptor = -1
                    self.scheduleRetry()
                }
            }
        }
    }

    private func scheduleRetry() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 3.0)
        timer.setEventHandler { [weak self] in
            self?.attemptConnection()
        }
        timer.resume()
        retryTimer = timer
    }

    func disconnect() {
        queue.async { [weak self] in
            guard let self = self else { return }
            self.retryTimer?.cancel()
            self.retryTimer = nil
            if self.socketFileDescriptor >= 0 {
                close(self.socketFileDescriptor)
                self.socketFileDescriptor = -1
            }
            self.isConnected = false
        }
    }
}
