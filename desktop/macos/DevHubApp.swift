import AppKit
import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    weak var model: DesktopModel?

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if model?.quit({ sender.reply(toApplicationShouldTerminate: true) }) == true { return .terminateLater }
        return .terminateNow
    }
}

@main
struct DevHubApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model = DesktopModel()

    var body: some Scene {
        Window("DevHub", id: "main") {
            Dashboard(model: model)
                .frame(minWidth: 820, minHeight: 550)
                .onAppear {
                    delegate.model = model
                    model.initialize()
                }
                .task {
                    while !Task.isCancelled {
                        await model.refresh()
                        try? await Task.sleep(for: .seconds(1))
                    }
                }
        }
        .defaultSize(width: 960, height: 650)
    }
}

struct Dashboard: View {
    @ObservedObject var model: DesktopModel
    @State private var target: Target?
    @State private var showingCLI = false

    private var hostLabel: String {
        if model.stoppingHost { return "Stopping" }
        if model.hostReady { return "Listening on port \(model.hostPort ?? 0)" }
        return model.hostRunning ? "Starting" : "Stopped"
    }

    private var workerLabel: String {
        if model.stoppingWorker { return "Finishing active jobs" }
        if !model.workerRunning { return "Stopped" }
        return model.localWorkerOnline ? "Connected" : "Connecting"
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 24) {
                service("Local host", status: hostLabel, online: model.hostReady)
                Button(model.hostRunning ? "Stop Host" : "Start Host") {
                    if model.hostRunning { model.stopHost() } else { model.startHost() }
                }
                .disabled(model.stoppingHost || model.dataFolder == nil)
                Divider().frame(height: 34)
                service("Local worker", status: workerLabel, online: model.localWorkerOnline)
                Button(model.workerRunning ? "Stop Worker" : "Start Worker") {
                    if model.workerRunning { model.stopWorker() } else { model.startWorker() }
                }
                .disabled(!model.hostReady || model.stoppingHost || model.stoppingWorker)
                Spacer()
                Button("Install Terminal Command…", systemImage: "terminal") { showingCLI = true }
            }
            .padding(16)

            if let notice = model.notice ?? model.connectionError {
                Label(notice, systemImage: "exclamationmark.circle")
                    .font(.callout)
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
            }

            Divider()
            HSplitView {
                devicesPane.frame(minWidth: 265, idealWidth: 290, maxWidth: 350)
                runsPane.frame(minWidth: 535)
            }
        }
        .sheet(isPresented: $showingCLI) { TerminalInstall(model: model) }
    }

    private func service(_ name: String, status: String, online: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(name).font(.headline)
            Label {
                Text(status).font(.subheadline)
            } icon: {
                Image(systemName: "circle.fill")
                    .font(.system(size: 7))
                    .foregroundStyle(online ? Color.green : Color.secondary)
            }
            .foregroundStyle(.secondary)
        }
    }

    private var devicesPane: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Devices").font(.title2.bold())
            if model.devices.isEmpty {
                Text("Connected workers will appear here.")
                    .foregroundStyle(.secondary)
                    .frame(maxHeight: .infinity, alignment: .topLeading)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        ForEach(model.devices) { device in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(device.id).font(.headline).lineLimit(1).truncationMode(.middle)
                                    .help(device.id)
                                Text("\(device.os == "darwin" ? "macOS" : "Windows") · \(device.online ? "\(device.available) of \(device.capacity) slots available" : "Offline")")
                                Text("\(device.scenarios?.count ?? 0) registered scenarios")
                                if device.desktopSessionAvailable == true { Text("Desktop session available") }
                            }
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }
            Divider()
            Text("Worker registry").font(.headline)
            Text(model.registry?.lastPathComponent ?? "Bundled examples")
                .lineLimit(1)
                .help(model.registry?.path ?? "Use the example verification scenarios included with DevHub.")
                .foregroundStyle(.secondary)
            HStack {
                Button("Choose Registry…", action: chooseRegistry)
                if model.registry != nil { Button("Use Examples") { model.setRegistry(nil) } }
            }
            .disabled(model.workerRunning || model.dataFolder == nil)
            if let folder = model.dataFolder {
                Button("Open Data Folder") { NSWorkspace.shared.open(folder) }
                    .buttonStyle(.link)
            }
        }
        .padding(16)
    }

    private var runsPane: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Verification runs").font(.title2.bold())
            HStack {
                Picker("Check", selection: $target) {
                    Text("Choose a check").tag(nil as Target?)
                    ForEach(model.targets) { target in
                        Text("\(target.name) · \(target.platformName)").tag(Optional(target))
                    }
                }
                .disabled(model.targets.isEmpty || model.stoppingHost)
                Button("Run") {
                    if let target { Task { await model.submit(target) } }
                }
                .buttonStyle(.borderedProminent)
                .disabled(!model.hostReady || model.stoppingHost || model.submitting ||
                          !model.targets.contains(where: { $0 == target }))
            }
            .onChange(of: model.targets) { _, targets in
                if !targets.contains(where: { $0 == target }) { target = nil }
            }

            if model.jobs.isEmpty {
                Text("Run a check to see its status and result.")
                    .foregroundStyle(.secondary)
                    .frame(maxHeight: .infinity, alignment: .topLeading)
            } else {
                VSplitView {
                    List(model.jobs, selection: Binding(get: { model.selectedJob }, set: { model.select($0) })) { job in
                        HStack {
                            Text(job.name)
                            Spacer()
                            Text(job.status.capitalized)
                                .foregroundStyle(job.status == "failed" ? Color.red : Color.secondary)
                        }
                        .tag(job.id)
                        .accessibilityElement(children: .combine)
                    }
                    .listStyle(.inset(alternatesRowBackgrounds: true))
                    .frame(minHeight: 120)
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("Result").font(.headline)
                            Spacer()
                            if let id = model.selectedJob {
                                Button("Copy Job ID") { copy(id) }
                            }
                        }
                        ScrollView {
                            Text(model.selectedJob == nil ? "Select a run." : model.details)
                                .font(.system(.callout, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .topLeading)
                                .accessibilityIdentifier("job-result")
                        }
                    }
                    .padding(.top, 8)
                    .frame(minHeight: 145)
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func chooseRegistry() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.message = "Choose the trusted scenario registry for this worker."
        if panel.runModal() == .OK, let url = panel.url { model.setRegistry(url) }
    }
}

struct TerminalInstall: View {
    @Environment(\.dismiss) private var dismiss
    let model: DesktopModel
    @State private var folderPath = "~/.local/bin"
    @State private var installed: URL?
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Install Terminal Command").font(.title2.bold())
            Text("Add a link to the devhub CLI included in this app.")
            TextField("Install folder", text: $folderPath)
                .accessibilityIdentifier("cli-install-folder")
            if let installed {
                Text("Installed at \(installed.path)").textSelection(.enabled)
                Text("If your shell needs this directory on PATH, copy this line into your shell configuration.")
                    .foregroundStyle(.secondary)
                let folder = installed.deletingLastPathComponent().path
                let quoted = "'" + folder.replacingOccurrences(of: "'", with: "'\\''") + "'"
                let command = "export PATH=\(quoted):\"$PATH\""
                HStack {
                    Text(command).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                    Button("Copy PATH Command") { copy(command) }
                }
            }
            if let error { Text(error).foregroundStyle(.red) }
            HStack {
                Button("Install", action: install)
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .frame(width: 540)
    }

    private func install() {
        installed = nil
        let path = (folderPath as NSString).expandingTildeInPath
        guard path.hasPrefix("/") else {
            error = "Enter an absolute folder path or use ~/ for your home folder."
            return
        }
        do {
            installed = try model.installCLI(into: URL(fileURLWithPath: path, isDirectory: true))
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

@MainActor
private func copy(_ value: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(value, forType: .string)
}
