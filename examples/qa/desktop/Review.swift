import AppKit

final class Review: NSObject {
    let status = NSTextField(labelWithString: "Draft")
    @objc func approve() { status.stringValue = "Approved" }
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let review = Review()
let window = NSWindow(contentRect: NSMakeRect(100, 100, 260, 110), styleMask: [.titled, .closable],
                      backing: .buffered, defer: false)
window.title = "DevHub review"
let button = NSButton(title: "Approve", target: review, action: #selector(Review.approve))
button.setAccessibilityIdentifier("approve")
button.frame = NSMakeRect(16, 12, 110, 30)
review.status.setAccessibilityIdentifier("review-status")
review.status.frame = NSMakeRect(22, 60, 200, 24)
window.contentView?.addSubview(button)
window.contentView?.addSubview(review.status)
window.center()
window.makeKeyAndOrderFront(nil)
NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) {
    _ in NSApp.terminate(nil)
}
app.run()
