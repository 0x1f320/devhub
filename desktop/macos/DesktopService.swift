import Foundation

@MainActor
final class DesktopService {
    let name: String
    private var process: Process?
    private var input: FileHandle?
    private(set) var stopping = false

    var running: Bool { process != nil }

    init(_ name: String) { self.name = name }

    func start(resources: URL, directory: URL, environment: [String: String],
               onReady: (@MainActor @Sendable () -> Void)? = nil,
               onExit: @escaping @MainActor (String?) -> Void) throws {
        guard process == nil else { return }
        let process = Process()
        let pipe = Pipe()
        let logURL = directory.appendingPathComponent("\(name).log")
        try Data().write(to: logURL, options: .atomic)
        let log = try FileHandle(forWritingTo: logURL)
        defer { try? log.close() }

        process.executableURL = resources.appendingPathComponent("node")
        process.arguments = [resources.appendingPathComponent("devhub/src/desktop-service.ts").path, name]
        process.currentDirectoryURL = directory
        process.environment = environment
        process.standardInput = pipe
        if let onReady {
            let output = Pipe()
            output.fileHandleForReading.readabilityHandler = { handle in
                let data = handle.availableData
                handle.readabilityHandler = nil
                if data == Data("ready\n".utf8) { Task { @MainActor in onReady() } }
            }
            process.standardOutput = output
        } else {
            process.standardOutput = log
        }
        process.standardError = log
        process.terminationHandler = { [weak self] child in
            Task { @MainActor in
                guard let self else { return }
                let expected = self.stopping
                let status = child.terminationStatus
                self.process = nil
                try? self.input?.close()
                self.input = nil
                self.stopping = false
                let message = expected ? nil : "The \(self.name) exited (\(status)). See \(logURL.lastPathComponent) in the data folder."
                onExit(message)
            }
        }
        try process.run()
        self.process = process
        input = pipe.fileHandleForWriting
    }

    func stop() {
        guard running, !stopping else { return }
        stopping = true
        try? input?.close()
        input = nil
    }
}
