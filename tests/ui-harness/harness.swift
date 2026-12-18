// Headless UI test harness for Explorer.
//
// Runs the real frontend (ui/) inside an off-screen WKWebView — the same engine Tauri uses on
// macOS — with a mock backend (mock-tauri.js), runs the scenarios (scenarios.js) one page load
// each, and writes PNG snapshots on request. No Tauri app, no screen-recording permission needed.
//
// usage: harness <ui_dir> <out_dir> [--appearance dark|light] [--only <substring>]
//                [--scenarios <file>] [--csp <policy>] [--timeout <seconds>]
// exit:  0 all scenarios passed and no JS errors · 1 failures · 2 global timeout · 64 bad usage
//
// Build: swiftc -O -swift-version 5 <abs path>/harness.swift -o harness   (see run.sh)
// runtime.js and mock-tauri.js are read from the directory of this source file (#filePath),
// so compile it with an absolute path.

import AppKit
import WebKit

setvbuf(stdout, nil, _IOLBF, 0)

// MARK: - Options

/// Directory of this source file; holds runtime.js, mock-tauri.js and scenarios.js.
let harnessDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()

let usage = """
    usage: harness <ui_dir> <out_dir> [--appearance dark|light] [--only <substring>]
                   [--scenarios <file>] [--csp <policy>] [--timeout <seconds>]
    """

struct Options {
    var uiDir = URL(fileURLWithPath: "/")
    var outDir = URL(fileURLWithPath: "/")
    var appearance = "light"
    var only = ""
    var scenarios = harnessDir.appendingPathComponent("scenarios.js")
    var csp: String?
    var timeout: TimeInterval = 120
    var scenarioTimeout: TimeInterval = 30
}

func die(_ message: String, code: Int32 = 64) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

func absoluteURL(_ path: String) -> URL {
    URL(fileURLWithPath: path, relativeTo: URL(fileURLWithPath: FileManager.default.currentDirectoryPath))
        .standardizedFileURL
}

func parseOptions(_ args: [String]) -> Options {
    var options = Options()
    var positional: [String] = []
    var iterator = args.makeIterator()
    while let arg = iterator.next() {
        func value() -> String {
            guard let next = iterator.next() else { die("missing value for \(arg)\n\(usage)") }
            return next
        }
        switch arg {
        case "--appearance":
            options.appearance = value()
            guard ["light", "dark"].contains(options.appearance) else { die("--appearance must be light or dark") }
        case "--only": options.only = value()
        case "--scenarios": options.scenarios = absoluteURL(value())
        case "--csp": options.csp = value()
        case "--timeout":
            guard let seconds = TimeInterval(value()), seconds > 0 else { die("--timeout needs a positive number") }
            options.timeout = seconds
        case "-h", "--help": print(usage); exit(0)
        default:
            if arg.hasPrefix("--") { die("unknown option \(arg)\n\(usage)") }
            positional.append(arg)
        }
    }
    guard positional.count == 2 else { die(usage) }
    options.uiDir = absoluteURL(positional[0])
    options.outDir = absoluteURL(positional[1])
    return options
}

func readSource(_ url: URL) -> String {
    guard let text = try? String(contentsOf: url, encoding: .utf8) else {
        die("cannot read \(url.path) (moved the repo? delete tests/ui-harness/.build and rebuild)", code: 1)
    }
    return text
}

// MARK: - Serving ui/ through a custom scheme

func mimeType(forExtension ext: String) -> String {
    switch ext.lowercased() {
    case "html", "htm": return "text/html; charset=utf-8"
    case "css": return "text/css; charset=utf-8"
    case "js", "mjs": return "text/javascript; charset=utf-8"  // ES modules require a JS MIME type
    case "json": return "application/json"
    case "svg": return "image/svg+xml"
    case "png": return "image/png"
    case "jpg", "jpeg": return "image/jpeg"
    case "ico": return "image/x-icon"
    case "woff2": return "font/woff2"
    default: return "application/octet-stream"
    }
}

/// Serves files under `root` for tauri://localhost/… (the origin Tauri itself uses on macOS).
final class UISchemeHandler: NSObject, WKURLSchemeHandler {
    private let root: URL
    private let csp: String?
    var onMissing: (String) -> Void = { _ in }

    init(root: URL, csp: String?) {
        self.root = root.standardizedFileURL
        self.csp = csp
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        var path = url.path
        if path.isEmpty || path.hasSuffix("/") { path += "index.html" }
        let file = root.appendingPathComponent(String(path.drop(while: { $0 == "/" }))).standardizedFileURL
        let insideRoot = file.path.hasPrefix(root.path + "/")
        guard insideRoot, let data = try? Data(contentsOf: file) else {
            onMissing(url.absoluteString)
            respond(task, url: url, status: 404, mime: "text/plain", body: Data("Not found".utf8))
            return
        }
        respond(task, url: url, status: 200, mime: mimeType(forExtension: file.pathExtension), body: data)
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    private func respond(_ task: WKURLSchemeTask, url: URL, status: Int, mime: String, body: Data) {
        var headers = ["Content-Type": mime, "Content-Length": String(body.count), "Cache-Control": "no-store"]
        if let csp, mime.hasPrefix("text/html") { headers["Content-Security-Policy"] = csp }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }
}

/// A window that may live outside every screen (titled windows get pulled back on-screen).
final class OffscreenWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

func pngData(_ image: NSImage) -> Data? {
    guard let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
    return NSBitmapImageRep(cgImage: cgImage).representation(using: .png, properties: [:])
}

func jsonLiteral(_ object: [String: Any]) -> String {
    let data = try! JSONSerialization.data(withJSONObject: object)
    return String(decoding: data, as: UTF8.self)
}

// MARK: - Harness

@MainActor
final class Harness: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private struct Outcome { let name: String; let ok: Bool; let message: String; let seconds: Double }

    private static let pageURL = URL(string: "tauri://localhost/index.html")!

    private let options: Options
    private let scenarioSource: String
    private let schemeHandler: UISchemeHandler
    private let window: NSWindow
    private let webView: WKWebView

    private var pageLoaded: CheckedContinuation<Bool, Never>?
    private var scenarioDone: CheckedContinuation<Bool, Never>?
    private var waitToken = 0
    private var current = "startup"
    private var listedNames: [String] = []
    private var reportedResult: (ok: Bool, message: String)?
    private var outcomes: [Outcome] = []
    private var errorCount = 0

    init(options: Options) {
        self.options = options
        // Trailing `void 0`: evaluateJavaScript fails when a script's completion value is not serializable.
        scenarioSource = readSource(options.scenarios) + "\n;void 0;"
        schemeHandler = UISchemeHandler(root: options.uiDir, csp: options.csp)

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(schemeHandler, forURLScheme: "tauri")
        for name in ["runtime.js", "mock-tauri.js"] {
            let source = readSource(harnessDir.appendingPathComponent(name)) + "\n//# sourceURL=harness/\(name)"
            config.userContentController.addUserScript(
                WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }

        let frame = NSRect(x: -20000, y: -20000, width: 1200, height: 760)
        webView = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: config)
        window = OffscreenWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        super.init()

        webView.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "harness")
        webView.navigationDelegate = self
        Self.keepPageVisible(webView)
        schemeHandler.onMissing = { [weak self] url in self?.reportError("404 Not Found: \(url)") }
        window.isReleasedWhenClosed = false
        window.contentView = webView
        window.orderFrontRegardless()  // visible to WebKit, but off-screen and without activating the app
    }

    /// An off-screen window counts as occluded, which makes WebKit report the page as hidden and
    /// throttle timers / stop requestAnimationFrame. Turn that detection off (WebKit SPI, test-only).
    private static func keepPageVisible(_ webView: WKWebView) {
        let selector = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        guard let method = webView.method(for: selector), webView.responds(to: selector) else {
            print("warning: WKWebView._setWindowOcclusionDetectionEnabled: unavailable; the page may be throttled")
            return
        }
        typealias SetBool = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(method, to: SetBool.self)(webView, selector, false)
    }

    // MARK: Flow

    func run() async -> Int32 {
        try? FileManager.default.createDirectory(at: options.outDir, withIntermediateDirectories: true)
        print("UI harness · appearance \(options.appearance) · ui \(options.uiDir.path)")
        let names = await listScenarios()
        guard !names.isEmpty else {
            if errorCount > 0 { print("Could not list the scenarios, see the errors above.") }
            else { print("No scenarios matched\(options.only.isEmpty ? "" : " --only \"\(options.only)\"").") }
            return 1
        }
        for name in names { await runScenario(name) }
        return printSummary()
    }

    /// Loads the page once to evaluate scenarios.js and collect the (filtered) scenario names.
    private func listScenarios() async -> [String] {
        guard await loadPage(), await evaluate(scenarioSource) else { return [] }
        let plan = jsonLiteral(["list": true, "only": options.only])
        _ = await startAndWait("__harness.start(\(plan))")
        return listedNames
    }

    /// Runs one scenario in a freshly loaded page, so scenarios cannot leak state into each other.
    private func runScenario(_ name: String) async {
        current = name
        reportedResult = nil
        let errorsBefore = errorCount
        let started = Date()
        print("\n> \(name)")

        let verdict = await execute(name)
        let newErrors = errorCount - errorsBefore
        let ok = verdict.ok && newErrors == 0
        let message = verdict.ok && newErrors > 0 ? "\(newErrors) error(s) during the scenario, see above" : verdict.message
        let seconds = Date().timeIntervalSince(started)
        outcomes.append(Outcome(name: name, ok: ok, message: message, seconds: seconds))
        let line = String(format: "  %@ (%.2f s)", ok ? "PASS" : "FAIL", seconds)
        print(ok ? line : "\(line): \(message)")
    }

    /// Loads a fresh page and runs one scenario; returns the scenario's own verdict.
    private func execute(_ name: String) async -> (ok: Bool, message: String) {
        guard await loadPage(), await evaluate(scenarioSource) else {
            return (false, "the page or the scenarios script failed to load, see above")
        }
        guard await startAndWait("__harness.start(\(jsonLiteral(["run": name])))") else {
            return (false, "did not finish within \(Int(options.scenarioTimeout)) s")
        }
        return reportedResult ?? (false, "finished without reporting a result")
    }

    @discardableResult
    private func printSummary() -> Int32 {
        let failed = outcomes.filter { !$0.ok }
        print("\n=== Summary (\(options.appearance)): \(outcomes.count - failed.count) passed, \(failed.count) failed, \(errorCount) error(s) ===")
        for outcome in failed { print("  FAIL  \(outcome.name): \(outcome.message)") }
        print("  snapshots: \(options.outDir.path)")
        return failed.isEmpty && errorCount == 0 ? 0 : 1
    }

    func armGlobalTimeout() {
        let seconds = options.timeout
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            print("\nGLOBAL TIMEOUT after \(Int(seconds)) s while running: \(self.current)")
            self.printSummary()
            exit(2)
        }
    }

    // MARK: Page and script plumbing

    private func loadPage() async -> Bool {
        await withCheckedContinuation { continuation in
            pageLoaded = continuation
            webView.load(URLRequest(url: Self.pageURL))
        }
    }

    private func resumePageLoaded(_ ok: Bool) {
        let continuation = pageLoaded
        pageLoaded = nil
        continuation?.resume(returning: ok)
    }

    /// Evaluates a classic script in the page; reports exceptions as JS errors.
    private func evaluate(_ source: String) async -> Bool {
        await withCheckedContinuation { continuation in
            webView.evaluateJavaScript(source) { [weak self] _, error in
                if let error { self?.reportError("evaluate failed: \(Self.describe(error))") }
                continuation.resume(returning: error == nil)
            }
        }
    }

    /// Starts `__harness.start(...)` and waits for its "done" message (false on timeout/crash).
    private func startAndWait(_ call: String) async -> Bool {
        waitToken += 1
        let token = waitToken
        let timeout = options.scenarioTimeout
        return await withCheckedContinuation { continuation in
            scenarioDone = continuation
            webView.evaluateJavaScript(call + "; void 0") { [weak self] _, error in
                guard let self, let error else { return }
                self.reportError("start failed: \(Self.describe(error))")
                self.resumeScenarioDone(false)
            }
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                if let self, self.waitToken == token { self.resumeScenarioDone(false) }
            }
        }
    }

    private func resumeScenarioDone(_ ok: Bool) {
        let continuation = scenarioDone
        scenarioDone = nil
        continuation?.resume(returning: ok)
    }

    private func reportError(_ message: String) {
        errorCount += 1
        print("    ERROR [\(current)]: \(message)")
    }

    private static func describe(_ error: Error) -> String {
        let info = (error as NSError).userInfo
        if let message = info["WKJavaScriptExceptionMessage"] as? String {
            let line = info["WKJavaScriptExceptionLineNumber"].map { " (line \($0))" } ?? ""
            return message + line
        }
        return error.localizedDescription
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        resumePageLoaded(true)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        reportError("navigation failed: \(error.localizedDescription)")
        resumePageLoaded(false)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        reportError("page load failed: \(error.localizedDescription)")
        resumePageLoaded(false)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        reportError("web content process terminated")
        resumePageLoaded(false)
        resumeScenarioDone(false)
    }

    // MARK: Messages from the page (runtime.js, mock-tauri.js, scenarios)

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else {
            replyHandler(nil, "message must be an object with a string 'type'")
            return
        }
        let text = (body["message"] as? String) ?? (body["text"] as? String) ?? ""
        switch type {
        case "snapshot":
            snapshot(named: body["name"] as? String ?? "snapshot", reply: replyHandler)
            return
        case "log": print("    log: \(text)")
        case "console": print("    console.\(body["level"] as? String ?? "log"): \(Self.clip(text))")
        case "jserror": reportError(text)
        case "contract": reportError("CONTRACT VIOLATION: \(text)")
        case "list": listedNames = body["names"] as? [String] ?? []
        case "result": reportedResult = (body["ok"] as? Bool ?? false, text)
        case "done": resumeScenarioDone(true)
        default: print("    (unknown harness message type \(type))")
        }
        replyHandler(nil, nil)
    }

    private static func clip(_ text: String, max: Int = 600) -> String {
        text.count <= max ? text : String(text.prefix(max)) + "…"
    }

    /// Writes the current web view contents to <out_dir>/<name>.png and replies with the path.
    private func snapshot(named name: String, reply: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        let safeName = String(name.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "-" })
        let file = options.outDir.appendingPathComponent(safeName + ".png")
        let config = WKSnapshotConfiguration()
        config.afterScreenUpdates = true
        webView.takeSnapshot(with: config) { image, error in
            guard let image, let png = pngData(image) else {
                reply(nil, "snapshot failed: \(error?.localizedDescription ?? "no image")")
                return
            }
            do {
                try png.write(to: file)
                print("    snapshot: \(file.path)")
                reply(file.path, nil)
            } catch {
                reply(nil, "cannot write \(file.path): \(error.localizedDescription)")
            }
        }
    }
}

// MARK: - Main

let options = parseOptions(Array(CommandLine.arguments.dropFirst()))
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.appearance = NSAppearance(named: options.appearance == "dark" ? .darkAqua : .aqua)

MainActor.assumeIsolated {
    let harness = Harness(options: options)
    harness.armGlobalTimeout()
    Task { @MainActor in
        exit(await harness.run())
    }
}
app.run()
