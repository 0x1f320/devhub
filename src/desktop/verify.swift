// Run against one already-running application. AX identifiers are exact and
// must be unique within the application's accessibility tree.
import AppKit
import ApplicationServices

struct Request: Decodable {
    let target, buttonId, statusId, initialText, expectedText: String
}
struct Failure: Error {
    let message: String
    let observed: String?
    init(_ message: String, _ observed: String? = nil) {
        self.message = message
        self.observed = observed
    }
}
func check(_ error: AXError) throws {
    if error == .apiDisabled { throw Failure("Accessibility permission required") }
    if error != .success { throw Failure("Accessibility request failed (AX error \(error.rawValue))") }
}
func attribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    if error == .attributeUnsupported || error == .noValue { return nil }
    try check(error)
    return value
}
func verify(_ request: Request) throws -> String {
    guard AXIsProcessTrusted() else { throw Failure("Accessibility permission required for the worker") }
    let apps = NSWorkspace.shared.runningApplications.filter {
        var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        guard proc_pidpath($0.processIdentifier, &path, UInt32(path.count)) > 0,
              let resolved = realpath(path, nil) else { return false }
        defer { free(resolved) }
        return String(cString: resolved) == request.target
    }
    guard apps.count == 1 else { throw Failure("Expected exactly one running registered application, found \(apps.count)") }
    let pid = apps[0].processIdentifier
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 1)
    var elements = [root], index = 0
    var buttons = [AXUIElement](), labels = [AXUIElement]()
    while index < elements.count {
        let element = elements[index]
        index += 1
        var owner: pid_t = 0
        try check(AXUIElementGetPid(element, &owner))
        guard owner == pid else { continue }
        if let id = try attribute(element, kAXIdentifierAttribute) as? String {
            if id == request.buttonId { buttons.append(element) }
            if id == request.statusId { labels.append(element) }
        }
        if let children = try attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
            guard elements.count + children.count <= 2048 else { throw Failure("Accessibility tree exceeds 2048 elements") }
            elements.append(contentsOf: children)
        }
    }
    guard buttons.count == 1, labels.count == 1,
          try attribute(buttons[0], kAXRoleAttribute) as? String == kAXButtonRole,
          try attribute(labels[0], kAXRoleAttribute) as? String == kAXStaticTextRole
    else { throw Failure("Expected one identified button and one identified static text control") }

    let read = { () throws -> String in
        guard let text = try attribute(labels[0], kAXValueAttribute) as? String else {
            throw Failure("Status control has no text value")
        }
        return text
    }
    var observed = try read()
    guard observed == request.initialText else { throw Failure("Unexpected initial status text", String(observed.prefix(256))) }
    try check(AXUIElementPerformAction(buttons[0], kAXPressAction as CFString))
    let deadline = ProcessInfo.processInfo.systemUptime + 3
    repeat {
        observed = try read()
        if observed == request.expectedText { return observed }
        Thread.sleep(forTimeInterval: 0.05)
    } while ProcessInfo.processInfo.systemUptime < deadline
    throw Failure("Unexpected final status text", String(observed.prefix(256)))
}
var reply: [String: Any]
do {
    let request = try JSONDecoder().decode(Request.self, from: Data(base64Encoded: CommandLine.arguments[1])!)
    reply = ["ok": true, "observed": try verify(request)]
} catch let failure as Failure {
    reply = ["ok": false, "error": failure.message]
    if let text = failure.observed { reply["observed"] = text }
} catch {
    reply = ["ok": false, "error": "Invalid application verification request"]
}
print(String(decoding: try JSONSerialization.data(withJSONObject: reply), as: UTF8.self))
