import CryptoKit
import ExpoModulesCore
import Foundation
import Security

private final class PinnedSessionDelegate: NSObject, URLSessionTaskDelegate {
  let fingerprint: String?

  init(fingerprint: String?) {
    self.fingerprint = fingerprint
  }

  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                  completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    guard let fingerprint else {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
          let trust = challenge.protectionSpace.serverTrust else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    _ = SecTrustEvaluateWithError(trust, nil)
    guard let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
    let actual = digest.map { String(format: "%02x", $0) }.joined()
    guard actual == fingerprint else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    completionHandler(.useCredential, URLCredential(trust: trust))
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

public final class CadernoTLSModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CadernoTLS")

    AsyncFunction("request") { (address: String, method: String, headers: [String: String],
                                body: String?, fingerprint: String?, promise: Promise) in
      guard let url = URL(string: address), url.scheme == "https",
            fingerprint == nil || fingerprint?.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else {
        promise.reject("ERR_CADERNO_TLS", "Origem HTTPS ou fingerprint inválido.")
        return
      }
      let config = URLSessionConfiguration.ephemeral
      let waiting = url.path == "/v1/events"
      config.timeoutIntervalForRequest = waiting ? 35 : 8
      config.timeoutIntervalForResource = waiting ? 36 : 10
      config.httpShouldSetCookies = false
      let session = URLSession(configuration: config, delegate: PinnedSessionDelegate(fingerprint: fingerprint),
                               delegateQueue: nil)
      var request = URLRequest(url: url)
      request.httpMethod = method
      request.allHTTPHeaderFields = headers
      request.httpBody = body?.data(using: .utf8)
      session.dataTask(with: request) { data, response, error in
        defer { session.finishTasksAndInvalidate() }
        guard let http = response as? HTTPURLResponse, let data, error == nil else {
          promise.reject("ERR_CADERNO_TLS", "Não foi possível conectar ou validar o fingerprint TLS.")
          return
        }
        promise.resolve(["status": http.statusCode, "body": String(decoding: data, as: UTF8.self)])
      }.resume()
    }
  }
}
