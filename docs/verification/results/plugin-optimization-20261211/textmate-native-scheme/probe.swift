// Run from the repository root against the built fixture directory. Uses no Horizon profile.
import AppKit
import WebKit
import Darwin

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

final class Assets: NSObject, WKURLSchemeHandler {
    let root: URL
    let csp: String
    var served: [String] = []
    init(_ root: URL, csp: String) {
        self.root = root.standardizedFileURL
        self.csp = csp
    }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let url = task.request.url!
        let path = url.path == "/" ? "/index.html" : url.path
        let file = root.appendingPathComponent(path).standardizedFileURL
        guard url.host == "localhost", file.path.hasPrefix(root.path + "/") else {
            task.didFailWithError(URLError(.unsupportedURL)); return
        }
        let types = ["html": "text/html", "js": "application/javascript", "wasm": "application/wasm"]
        do {
            let data = try Data(contentsOf: file)
            var headers = ["Content-Type": types[file.pathExtension] ?? "application/octet-stream",
                           "Access-Control-Allow-Origin": "tauri://localhost", "Content-Length": String(data.count)]
            if file.pathExtension == "html" { headers["Content-Security-Policy"] = csp }
            served.append(path)
            task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
            task.didReceive(data); task.didFinish()
        } catch { task.didFailWithError(error) }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

final class Probe: NSObject, WKNavigationDelegate {
    let web: WKWebView
    let assets: Assets
    init(_ root: URL, csp: String) {
        assets = Assets(root, csp: csp)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(assets, forURLScheme: "tauri")
        if #available(macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: config)
        super.init()
        web.navigationDelegate = self
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        web.callAsyncJavaScript("""
            // The main navigation can finish before the deferred module evaluates.
            while (!window.runProbe) await new Promise(r => {
                const c = new MessageChannel();
                c.port1.onmessage = () => { c.port1.close(); c.port2.close(); r(); };
                c.port2.postMessage(null);
            });
            return JSON.stringify(await window.runProbe());
            """, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let object):
                do {
                    var report = try JSONSerialization.jsonObject(with: Data((object as! String).utf8)) as! [String: Any]
                    report["servedAssets"] = self.assets.served
                    report["system"] = ProcessInfo.processInfo.operatingSystemVersionString
                    report["kind"] = "Vite production fixture, isolated WKWebView using tauri://localhost and the app CSP, real Worker and WASM"
                    let encoded = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
                    print(String(decoding: encoded, as: UTF8.self))
                    exit(0)
                } catch { fail(String(describing: error)) }
            case .failure(let error): fail(String(describing: error))
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let configURL = URL(fileURLWithPath: "apps/desktop/src-tauri/tauri.conf.json")
let json = try JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as! [String: Any]
let csp = ((json["app"] as! [String: Any])["security"] as! [String: Any])["csp"] as! String
let probe = Probe(URL(fileURLWithPath: CommandLine.arguments[1]), csp: csp)
probe.web.load(URLRequest(url: URL(string: "tauri://localhost/")!))
DispatchQueue.main.asyncAfter(deadline: .now() + 25) { fail("Probe timed out") }
app.run()
