package dev.barreto.caderno.tls

import expo.modules.kotlin.functions.Coroutine
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.net.URL
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

class CadernoTLSModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CadernoTLS")

    AsyncFunction("request") Coroutine { address: String, method: String, headers: Map<String, String>,
                                body: String?, fingerprint: String? ->
      withContext(Dispatchers.IO) {
        val url = URL(address)
        require(url.protocol == "https")
        val connection = url.openConnection() as HttpsURLConnection
        try {
          if (fingerprint != null) configurePin(connection, fingerprint)
          connection.instanceFollowRedirects = false
          connection.useCaches = false
          connection.connectTimeout = 8000
          connection.readTimeout = if (url.path == "/v1/events") 35000 else 8000
          connection.requestMethod = method
          headers.forEach { (key, value) -> connection.setRequestProperty(key, value) }
          if (body != null) {
            connection.doOutput = true
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
          }
          val status = connection.responseCode
          val stream = if (status >= 400) connection.errorStream else connection.inputStream
          mapOf("status" to status, "body" to (stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""))
        } finally {
          connection.disconnect()
        }
      }
    }
  }

  private fun configurePin(connection: HttpsURLConnection, fingerprint: String) {
    require(Regex("[a-f0-9]{64}").matches(fingerprint))
    val expected = fingerprint.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    val pin = object : X509TrustManager {
      override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

      override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
        throw CertificateException("Client certificates are unsupported")
      }

      override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        val leaf = chain.firstOrNull() ?: throw CertificateException("Missing leaf certificate")
        val actual = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
        if (!MessageDigest.isEqual(actual, expected)) throw CertificateException("Fingerprint TLS divergente")
      }
    }
    val context = SSLContext.getInstance("TLS")
    context.init(null, arrayOf(pin), null)
    connection.sslSocketFactory = context.socketFactory
    connection.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, session ->
      val actual = MessageDigest.getInstance("SHA-256").digest(session.peerCertificates.first().encoded)
      MessageDigest.isEqual(actual, expected)
    }
  }
}
