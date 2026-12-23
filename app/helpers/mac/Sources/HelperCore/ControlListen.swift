import Darwin
import Foundation

/// `control.listen` and `control.respond`: a Unix socket in a directory of this
/// user (0700), connections of this user only, one request of at most 64 KiB per connection, and at most 4
/// connections reading their request at once. Each request goes to the main process as `control.request`;
/// `control.respond` writes the answer and closes the connection.
enum ControlListen {
    private static let maxConnections = 4

    private final class Listener {
        let fd: Int32
        let source: DispatchSourceRead
        let endpoint: String
        let token: [UInt8]?
        var accepting = false

        init(fd: Int32, source: DispatchSourceRead, endpoint: String, token: [UInt8]?) {
            self.fd = fd
            self.source = source
            self.endpoint = endpoint
            self.token = token
        }
    }

    /// A connection whose request went out and waits for `control.respond`; its source sees the peer hang up.
    private struct Waiting {
        let fd: Int32
        let source: DispatchSourceRead
    }

    private static let lock = NSLock()
    private static var listener: Listener?
    private static var waiting: [Int: Waiting] = [:]
    private static var open = 0  // connections accepted and still reading their request
    private static var lastConn = 0
    private static let queue = DispatchQueue(label: "ac-helper.control-listen")

    /// Without an early exit on the first byte that differs.
    private static func constantTimeEqual(_ a: [UInt8], _ b: [UInt8]) -> Bool {
        a.count == b.count && zip(a, b).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
    }

    /// Ops runs one listen at a time.
    static func listen(_ params: [String: Any], _ request: Request) throws(Outcome) -> Outcome {
        let endpoint = params["endpoint"] as! String
        func unavailable(_ why: String) -> Outcome { .failure(code: "endpoint_unavailable", message: why) }
        guard lock.withLock({ listener == nil }) else { throw .failure(code: "already_running", message: "this helper listens already") }
        guard endpoint.hasPrefix("/") else { throw unavailable("the endpoint needs an absolute path") }
        guard endpoint.utf8.count <= 103 else { throw unavailable("the endpoint is longer than 103 bytes") }
        let dir = (endpoint as NSString).deletingLastPathComponent
        do {
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch {
            throw unavailable("the endpoint's directory could not be made")
        }
        var info = stat()
        guard lstat(dir, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(), chmod(dir, 0o700) == 0 else {
            throw unavailable("the endpoint's directory is no directory of this user")
        }
        if accepts(endpoint) { throw .failure(code: "already_running", message: "another process listens on the endpoint") }
        // Only what an earlier listener leaves is replaced: this user's socket.
        if lstat(endpoint, &info) == 0 {
            guard info.st_mode & S_IFMT == S_IFSOCK, info.st_uid == getuid() else {
                throw unavailable("\(endpoint) exists and is no socket of this user")
            }
        }
        unlink(endpoint)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw unavailable("no socket could be made") }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        let bound = withAddress(endpoint) { bind(fd, $0, $1) == 0 }
        guard bound, chmod(endpoint, 0o600) == 0, Darwin.listen(fd, Int32(maxConnections)) == 0 else {
            close(fd)
            unlink(endpoint)
            throw unavailable("the endpoint could not be bound")
        }
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        let made = Listener(fd: fd, source: source, endpoint: endpoint,
                            token: (params["token"] as? String).map { Array($0.utf8) })
        source.setEventHandler { acceptAll(made) }
        source.setCancelHandler { close(fd) }
        guard request.commit() else {
            // Cancelled first, so that it takes no connection; a suspended source runs its cancel handler only once resumed.
            source.cancel()
            source.resume()
            unlink(endpoint)
            throw .cancelled
        }
        lock.withLock { listener = made }
        return .success(["endpoint": endpoint])
    }

    /// control.listen's answer is out: connections are taken from now on, so control.request follows it.
    static func answered(_ params: [String: Any]) {
        lock.withLock {
            guard let listener, !listener.accepting else { return }
            listener.accepting = true
            listener.source.resume()
        }
    }

    static func respond(_ params: [String: Any]) throws(Outcome) -> Outcome {
        let conn = JSON.int(params["conn"])!
        guard let found = lock.withLock({ waiting.removeValue(forKey: conn) }) else {
            throw .failure(code: "conn_gone", message: "connection \(conn) is closed or already answered")
        }
        defer { found.source.cancel() }
        guard var line = JSON.dump(params["response"] as! [String: Any]) else {
            throw .failure(code: "internal", message: "the response cannot be written as JSON")
        }
        line.append(0x0A)
        guard writeAll(found.fd, Array(line)) else {
            throw .failure(code: "conn_gone", message: "connection \(conn) hung up")
        }
        return .success(["sent": true])
    }

    /// Shutdown and stdin closing: the endpoint goes.
    static func stop() {
        lock.withLock {
            guard let listener else { return }
            if !listener.accepting { listener.source.resume() }
            listener.source.cancel()
            unlink(listener.endpoint)
            self.listener = nil
            for (_, conn) in waiting { conn.source.cancel() }
            waiting.removeAll()
        }
    }

    private static func accepts(_ path: String) -> Bool {
        let probe = socket(AF_UNIX, SOCK_STREAM, 0)
        guard probe >= 0 else { return false }
        defer { close(probe) }
        return withAddress(path) { connect(probe, $0, $1) == 0 }
    }

    /// `path`, at most 103 bytes, as a socket address.
    static func withAddress<T>(_ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T) -> T {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
    }

    private static func acceptAll(_ from: Listener) {
        while true {
            let client = accept(from.fd, nil, nil)
            guard client >= 0 else { return }
            let admitted = lock.withLock { () -> Bool in
                guard listener === from, open < maxConnections else { return false }
                open += 1
                return true
            }
            guard admitted else {
                close(client)
                continue
            }
            DispatchQueue.global(qos: .userInitiated).async { serve(client, from) }
        }
    }

    private static func closed(_ fd: Int32) {
        close(fd)
        lock.withLock { open -= 1 }
    }

    private static func serve(_ fd: Int32, _ from: Listener) {
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        // Accepted sockets inherit O_NONBLOCK from the listener; the timeouts below govern reads and writes.
        _ = fcntl(fd, F_SETFL, 0)
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        var uid: uid_t = 0, gid: gid_t = 0
        guard getpeereid(fd, &uid, &gid) == 0, uid == getuid() else { return closed(fd) }
        var timeout = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        guard let line = readLine(fd, most: C12Ops.Limits.controlListenLineBytes),
              var request = JSON.parse(line) as? [String: Any] else { return closed(fd) }
        let providedToken = request.removeValue(forKey: "token")
        if let expectedToken = from.token {
            guard let tokenString = providedToken as? String,
                  constantTimeEqual(expectedToken, Array(tokenString.utf8)) else {
                let reply: [String: Any] = [
                    "id": request["id"] ?? NSNull(),
                    "error": ["code": "unauthorized", "message": "Desktop control authentication failed", "retryable": false],
                ]
                if var payload = JSON.dump(reply) {
                    payload.append(0x0A)
                    _ = writeAll(fd, Array(payload))
                }
                return closed(fd)
            }
        }
        // The slot is for reading: the main process bounds the requests it runs and lets desktop_cancel past them.
        lock.withLock { open -= 1 }
        let hangUp = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        hangUp.setCancelHandler { close(fd) }
        let conn = lock.withLock { () -> Int? in
            guard listener === from else { return nil }
            lastConn += 1
            waiting[lastConn] = Waiting(fd: fd, source: hangUp)
            return lastConn
        }
        guard let conn else {
            hangUp.resume()
            return hangUp.cancel()
        }
        hangUp.setEventHandler {
            // One request per connection: more bytes are dropped; the end of the stream frees the slot.
            var scratch = [UInt8](repeating: 0, count: 512)
            let got = read(fd, &scratch, scratch.count)
            guard got == 0 || (got < 0 && errno != EINTR && errno != EAGAIN) else { return }
            if lock.withLock({ waiting.removeValue(forKey: conn) }) != nil { hangUp.cancel() }
        }
        hangUp.resume()
        Events.emit("control.request", ["conn": conn, "request": request], live: { lock.withLock { listener === from } })
    }

    /// One line of at most `most` bytes before its newline; nil on a longer line, a timeout or the end of the stream.
    private static func readLine(_ fd: Int32, most: Int) -> ArraySlice<UInt8>? {
        var data: [UInt8] = []
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            guard data.count <= most else { return nil }
            let got = read(fd, &buffer, buffer.count)
            if got < 0 && errno == EINTR { continue }
            guard got > 0 else { return nil }
            if let found = buffer[..<got].firstIndex(of: 0x0A) {
                guard data.count + found <= most else { return nil }
                data += buffer[..<found]
                return data[...]
            }
            data += buffer[..<got]
        }
    }
}

func writeAll(_ fd: Int32, _ bytes: [UInt8]) -> Bool {
    var offset = 0
    while offset < bytes.count {
        let wrote = bytes[offset...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        if wrote < 0 && errno == EINTR { continue }
        guard wrote > 0 else { return false }
        offset += wrote
    }
    return true
}
