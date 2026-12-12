// Isolated WebKit component probe. No Horizon profile or visible window is used.
import AppKit
import WebKit
import Darwin

final class Probe: NSObject, WKNavigationDelegate {
    let web: WKWebView

    override init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        if #available(macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: config)
        super.init()
        web.navigationDelegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        web.callAsyncJavaScript("""
            const samples = [];
            for (const [chars, modes] of [[1000,[false,true]],[10000,[true,false]],[50000,[false,true]]]) {
                for (const colors of modes) {
                    const ms = await window.measure(chars, colors, false);
                    samples.push({chars, textmate: colors, ms, medianMs: [...ms].sort((a,b) => a-b)[4]});
                }
            }
            return JSON.stringify({browser: navigator.userAgent, samples});
            """, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let raw):
                guard let text = raw as? String else { exit(1) }
                print(text)
                exit(0)
            case .failure(let err):
                FileHandle.standardError.write(Data("\(err)\n".utf8))
                exit(1)
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let probe = Probe()
probe.web.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
DispatchQueue.main.asyncAfter(deadline: .now() + 45) { exit(2) }
app.run()
