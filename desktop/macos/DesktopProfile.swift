import Darwin
import Foundation

struct DesktopError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

struct DesktopProfile: Codable {
    let hostUrl: URL
    let clientToken: String
    let workerToken: String
    let deviceId: String
}

final class DesktopDirectory {
    let url: URL
    let profile: DesktopProfile
    private let lock: Int32

    init() throws {
        let environment = ProcessInfo.processInfo.environment
        let directory = environment["DEVHUB_HOME"].map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Application Support/DevHub", isDirectory: true)

        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        let lock = open(directory.appendingPathComponent("desktop.lock").path,
                        O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard lock >= 0 else { throw DesktopError(message: "Could not open the DevHub profile lock.") }
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            close(lock)
            throw DesktopError(message: "DevHub already has this profile open.")
        }

        do {
            let file = directory.appendingPathComponent("connection.json")
            let profile: DesktopProfile
            do {
                profile = try JSONDecoder().decode(DesktopProfile.self, from: Data(contentsOf: file))
            } catch CocoaError.fileReadNoSuchFile {
                let configuredPort = environment["DEVHUB_DESKTOP_PORT"] ?? "4318"
                guard let port = UInt16(configuredPort), port > 0 else {
                    throw DesktopError(message: "Set DEVHUB_DESKTOP_PORT to a port between 1 and 65535.")
                }
                profile = DesktopProfile(hostUrl: URL(string: "http://127.0.0.1:\(port)")!,
                                         clientToken: UUID().uuidString, workerToken: UUID().uuidString,
                                         deviceId: "mac-" + UUID().uuidString.lowercased())
                try JSONEncoder().encode(profile).write(to: file, options: .atomic)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            }
            guard profile.hostUrl.scheme == "http", profile.hostUrl.host == "127.0.0.1",
                  let port = profile.hostUrl.port, (1...65535).contains(port),
                  profile.clientToken != profile.workerToken,
                  !profile.clientToken.isEmpty, !profile.workerToken.isEmpty else {
                throw DesktopError(message: "The DevHub connection profile is invalid.")
            }
            self.profile = profile
            self.lock = lock
            url = directory
        } catch {
            close(lock)
            throw error
        }
    }

    deinit { close(lock) }
}
