// JavaScript for Automation, launched with /usr/bin/osascript on macOS.
ObjC.import('AppKit');
ObjC.import('CoreGraphics');

function sessionAvailable() {
  const session = $.CGSessionCopyCurrentDictionary();
  if (!session || !session[0]) return false;
  const info = ObjC.deepUnwrap(ObjC.castRefToObject(session));
  return info.kCGSSessionOnConsoleKey === true && info.kCGSessionLoginDoneKey === true &&
    !info.CGSSessionScreenIsLocked;
}

function run(args) {
  const available = sessionAvailable();
  if (args[0] === 'probe' || !available) return JSON.stringify({ available });
  const clicks = Number(args[1]);
  if (args[0] !== 'counter' || !Number.isInteger(clicks) || clicks < 1 || clicks > 10) {
    throw Error('Invalid counter action');
  }

  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  app.finishLaunching;
  const window = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(
    $.NSMakeRect(100, 100, 220, 95), $.NSWindowStyleMaskTitled, $.NSBackingStoreBuffered, false
  );
  window.title = 'DevHub QA counter';
  window.releasedWhenClosed = false;

  const count = $.NSTextField.labelWithString('0');
  count.frame = $.NSMakeRect(16, 58, 160, 24);
  ObjC.registerSubclass({
    name: 'DevHubCounterController',
    superclass: 'NSObject',
    methods: {
      'increment:': {
        types: ['void', ['id']],
        implementation: function () {
          count.stringValue = String(Number(ObjC.unwrap(count.stringValue)) + 1);
        }
      }
    }
  });
  const controller = $.DevHubCounterController.alloc.init;
  const button = $.NSButton.buttonWithTitleTargetAction('Increment', controller, 'increment:');
  button.frame = $.NSMakeRect(12, 12, 108, 32);
  window.contentView.addSubview(count);
  window.contentView.addSubview(button);
  try {
    window.orderFrontRegardless;
    window.display;
    for (let i = 0; i < clicks; i++) button.performClick(null);
    return JSON.stringify({ available: true, count: Number(ObjC.unwrap(count.stringValue)) });
  } finally {
    window.close;
  }
}
