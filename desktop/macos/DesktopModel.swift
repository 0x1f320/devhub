import AppKit
import Foundation

struct Device: Decodable, Identifiable {
    struct Scenario: Decodable { let id: String; let kind: String }
    let id: String
    let os: String
    let online: Bool
    let available: Int
    let capacity: Int
    let scenarios: [Scenario]?
    let desktopSessionAvailable: Bool?
}

struct Target: Hashable, Identifiable {
    let os: String
    let scenarioId: String?
    var id: Self { self }
    var name: String { scenarioId ?? "Chromium title check" }
    var platformName: String { os == "darwin" ? "macOS" : "Windows" }
}

struct Job: Decodable, Identifiable {
    let id: String
    let scenarioId: String?
    let fixture: String?
    let status: String
    var name: String { scenarioId ?? (fixture == "welcome" ? "Chromium title check" : (fixture ?? "Verification")) }
}

@MainActor
final class DesktopModel: ObservableObject {
    @Published var devices: [Device] = []
    @Published var jobs: [Job] = []
    @Published var selectedJob: String?
    @Published var details = ""
    @Published var notice: String?
    @Published var connectionError: String?
    @Published var hostReady = false
    @Published var hostRunning = false
    @Published var workerRunning = false
    @Published var stoppingHost = false
    @Published var stoppingWorker = false
    @Published var submitting = false
    @Published private(set) var registry: URL?

    private let host = DesktopService("host")
    private let worker = DesktopService("worker")
    private let resources = Bundle.main.resourceURL!
    private var directory: DesktopDirectory?
    private var quitting: (() -> Void)?
    private var initialized = false
    private var hostBound = false
    private var refreshing = false

    var dataFolder: URL? { directory?.url }
    var hostPort: Int? { directory?.profile.hostUrl.port }
    var localWorkerOnline: Bool {
        devices.contains { $0.id == directory?.profile.deviceId && $0.online }
    }
    var targets: [Target] {
        let targets = devices.filter(\.online).flatMap { device in
            let scenarios = (device.scenarios ?? []).filter {
                $0.kind != "desktop-ui" || device.desktopSessionAvailable == true
            }
            return [Target(os: device.os, scenarioId: nil)] +
                scenarios.map { Target(os: device.os, scenarioId: $0.id) }
        }
        return Set(targets).sorted { ($0.os, $0.name) < ($1.os, $1.name) }
    }

    func initialize() {
        guard !initialized else { return }
        initialized = true
        do {
            let directory = try DesktopDirectory()
            self.directory = directory
            let stored = directory.url.appendingPathComponent("registry-path")
            if let path = try? String(contentsOf: stored, encoding: .utf8) {
                registry = URL(fileURLWithPath: path)
            }
            startHost()
        } catch {
            notice = error.localizedDescription
        }
    }

    private func start(_ service: DesktopService, settings: [String: String],
                       onReady: (@MainActor @Sendable () -> Void)? = nil,
                       onExit: @escaping @MainActor (String?) -> Void) throws {
        guard let directory else { return }
        let environment = ProcessInfo.processInfo.environment.filter {
            !$0.key.hasPrefix("DEVHUB_") && !$0.key.hasPrefix("NODE_") && !$0.key.hasPrefix("PLAYWRIGHT_")
        }.merging(settings) { _, setting in setting }
        try service.start(resources: resources, directory: directory.url, environment: environment,
                          onReady: onReady, onExit: onExit)
    }

    func startHost() {
        guard let directory, !host.running else { return }
        let profile = directory.profile
        do {
            try start(host, settings: [
                "DEVHUB_PORT": String(profile.hostUrl.port!),
                "DEVHUB_DB": directory.url.appendingPathComponent("devhub.sqlite").path,
                "DEVHUB_CLIENT_TOKEN": profile.clientToken,
                "DEVHUB_WORKER_TOKEN": profile.workerToken
            ], onReady: { [weak self] in
                if self?.host.running == true { self?.hostBound = true }
            }) { [weak self] error in
                guard let self else { return }
                hostRunning = false
                hostBound = false
                stoppingHost = false
                hostReady = false
                connectionError = nil
                devices = []
                if let error { notice = error }
                if worker.running { stopWorker() }
                finishShutdown()
            }
            notice = nil
            hostRunning = true
        } catch {
            notice = error.localizedDescription
        }
    }

    func stopHost() {
        stoppingHost = true
        if worker.running { stopWorker() }
        else { host.stop() }
    }

    func startWorker() {
        guard let directory, hostReady, !stoppingHost, !worker.running else { return }
        let profile = directory.profile
        let registry = registry ?? resources.appendingPathComponent("devhub/examples/qa/registry.json")
        do {
            try start(worker, settings: [
                "DEVHUB_HOST_URL": profile.hostUrl.absoluteString,
                "DEVHUB_WORKER_TOKEN": profile.workerToken,
                "DEVHUB_DEVICE_ID": profile.deviceId,
                "DEVHUB_SCENARIO_REGISTRY": registry.path,
                "PLAYWRIGHT_BROWSERS_PATH": "0"
            ]) { [weak self] error in
                guard let self else { return }
                workerRunning = false
                stoppingWorker = false
                if let error { notice = error }
                if stoppingHost { host.stop() }
                finishShutdown()
            }
            notice = nil
            workerRunning = true
        } catch {
            notice = error.localizedDescription
        }
    }

    func stopWorker() {
        stoppingWorker = true
        worker.stop()
    }

    func quit(_ reply: @escaping () -> Void) -> Bool {
        guard host.running || worker.running else { return false }
        quitting = reply
        stopHost()
        return true
    }

    private func finishShutdown() {
        guard !host.running, !worker.running, let quitting else { return }
        self.quitting = nil
        quitting()
    }

    func setRegistry(_ url: URL?) {
        guard let directory, !workerRunning else { return }
        let stored = directory.url.appendingPathComponent("registry-path")
        do {
            if let url { try Data(url.path.utf8).write(to: stored, options: .atomic) }
            else if FileManager.default.fileExists(atPath: stored.path) { try FileManager.default.removeItem(at: stored) }
            registry = url
            notice = nil
        } catch {
            notice = error.localizedDescription
        }
    }

    func refresh() async {
        guard hostBound, hostRunning, !stoppingHost, !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        do {
            async let deviceData = request("devices")
            async let jobData = request("jobs")
            let (newDevices, newJobs) = try await (
                JSONDecoder().decode([Device].self, from: deviceData),
                JSONDecoder().decode([Job].self, from: jobData)
            )
            guard hostRunning, !stoppingHost, !Task.isCancelled else { return }
            devices = newDevices
            jobs = newJobs
            hostReady = true
            connectionError = nil
            if let selectedJob { await loadDetails(selectedJob) }
        } catch {
            guard hostRunning, hostReady, !stoppingHost, !Task.isCancelled else { return }
            connectionError = error.localizedDescription
        }
    }

    func select(_ id: String?) {
        guard selectedJob != id else { return }
        selectedJob = id
        details = ""
        if let id, hostReady { Task { await loadDetails(id) } }
    }

    private func loadDetails(_ id: String) async {
        do {
            let data = try await request("jobs/" + id)
            let value = try JSONSerialization.jsonObject(with: data)
            let formatted = try JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
            if selectedJob == id { details = String(decoding: formatted, as: UTF8.self) }
        } catch {
            if selectedJob == id && hostReady && !Task.isCancelled { details = error.localizedDescription }
        }
    }

    func submit(_ target: Target) async {
        guard hostReady, !stoppingHost, !submitting else { return }
        submitting = true
        defer { submitting = false }
        var body = ["os": target.os]
        if let id = target.scenarioId { body["scenarioId"] = id }
        else {
            body["fixture"] = "welcome"
            body["expectedTitle"] = "DevHub Chromium Check"
        }
        do {
            let data = try await request("jobs", body: body)
            let job = try JSONDecoder().decode(Job.self, from: data)
            notice = nil
            select(job.id)
            await refresh()
        } catch {
            notice = error.localizedDescription
        }
    }

    private func request(_ path: String, body: [String: String]? = nil) async throws -> Data {
        guard let profile = directory?.profile else { throw DesktopError(message: "DevHub has no local profile.") }
        var request = URLRequest(url: profile.hostUrl.appendingPathComponent(path), timeoutInterval: 4)
        request.setValue("Bearer " + profile.clientToken, forHTTPHeaderField: "Authorization")
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
            let problem = try? JSONDecoder().decode([String: String].self, from: data)
            throw DesktopError(message: problem?["error"] ?? "DevHub could not complete the request.")
        }
        return data
    }

    func installCLI(into folder: URL) throws -> URL {
        let source = resources.appendingPathComponent("bin/devhub")
        let destination = folder.appendingPathComponent("devhub")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        do {
            try FileManager.default.createSymbolicLink(at: destination, withDestinationURL: source)
        } catch {
            if let existing = try? FileManager.default.destinationOfSymbolicLink(atPath: destination.path),
               existing == source.path { return destination }
            if (error as NSError).code == NSFileWriteFileExistsError {
                throw DesktopError(message: "A devhub command already exists in this folder. Choose a different folder.")
            }
            throw error
        }
        return destination
    }
}
