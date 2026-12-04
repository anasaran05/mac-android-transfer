// Mac app shell: starts the bundled server (node server.ts) and shows its page in a native window.
// Quitting the app stops the server. Built by build-app.sh.
import Cocoa
import WebKit

let url = URL(string: "http://127.0.0.1:4600/")!

final class App: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate {
  var window: NSWindow!
  var web: WKWebView!
  var server: Process?

  func applicationDidFinishLaunching(_ note: Notification) {
    startServer()
    web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    web.uiDelegate = self
    web.navigationDelegate = self
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 620, height: 680),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Mac Android Transfer"
    window.contentView = web
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    web.load(URLRequest(url: url))
  }

  func startServer() {
    let res = Bundle.main.resourcePath!
    let fm = FileManager.default
    let node = ["\(res)/node", "/opt/homebrew/bin/node", "/usr/local/bin/node"].first { fm.isExecutableFile(atPath: $0) }
    guard let node else { return fail("Node.js was not found. Install it with: brew install node") }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: node)
    p.arguments = ["\(res)/server.ts"]
    var env = ProcessInfo.processInfo.environment
    env["NO_BROWSER"] = "1"
    env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    p.environment = env
    do { try p.run(); server = p } catch { fail("Could not start: \(error.localizedDescription)") }
  }

  func fail(_ msg: String) {
    let a = NSAlert(); a.messageText = "Mac Android Transfer"; a.informativeText = msg; a.runModal()
    NSApp.terminate(nil)
  }

  // The server takes a moment to start: keep retrying until the page loads.
  func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { w.load(URLRequest(url: url)) }
  }

  // <input type="file"> needs this on macOS, or "Choose files…" does nothing.
  func webView(_ w: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame f: WKFrameInfo,
               completionHandler done: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = p.allowsMultipleSelection
    panel.canChooseDirectories = false
    panel.beginSheetModal(for: window) { done($0 == .OK ? panel.urls : nil) }
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }
  func applicationWillTerminate(_ note: Notification) { server?.terminate() }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
// Standard menu so Cmd+Q, Cmd+W, copy and paste work.
let menu = NSMenu(), appItem = NSMenuItem(), editItem = NSMenuItem()
menu.addItem(appItem); menu.addItem(editItem)
let appMenu = NSMenu()
appMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
appMenu.addItem(withTitle: "Quit Mac Android Transfer", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
appItem.submenu = appMenu
let editMenu = NSMenu(title: "Edit")
editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
editItem.submenu = editMenu
app.mainMenu = menu
app.run()
