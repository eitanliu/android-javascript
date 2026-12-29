package android.jsruntime.compat

import android.content.Context
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.security.KeyStore
import java.security.spec.MGF1ParameterSpec
import javax.crypto.Cipher
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource

private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.NO_WRAP)

class CertificateTest {
    // 椭圆曲线证书包按公钥匹配实际身份，额外颁发者应单独保留。
    @Test
    fun ecCertificateChainAndKey() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val parent = HeldCertificate.Builder().certificateAuthority(1).commonName("test issuer").build()
        val identity = HeldCertificate.Builder().commonName("leaf.test").signedBy(parent).build()
        val password = "test".toCharArray()
        val store = KeyStore.getInstance("PKCS12").apply {
            load(null, null)
            setKeyEntry("fixture", identity.keyPair.private, password, arrayOf(identity.certificate, parent.certificate))
        }
        val encoded = ByteArrayOutputStream().use {
            store.store(it, password)
            encode(it.toByteArray())
        }
        val input = buildJsonObject { put("encoded", encoded) }
        val options = SessionOptions(modules = mapOf("package.json.data.json" to input.toString()))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const c = require('crypto')
                    const { encoded } = require('./package.json.data.json')
                    const parsed = c.parsePKCS12(Buffer.from(encoded, 'base64'), { passphrase: 'test' })
                    const cert = parsed.certificate
                    const [issuer] = parsed.additionalCertificates
                    ;[cert.subject, issuer.subject, cert.checkPrivateKey(parsed.privateKey),
                      cert.checkIssued(issuer), cert.verify(issuer.publicKey), cert.verify(cert.publicKey)]
                    """.trimIndent(),
                )
                assertEquals("""["CN=leaf.test","CN=test issuer",true,true,true,false]""", result)
            }
        }
    }

    // 仅在仪器进程生成一次性密钥和证书，验证系统密钥库与沙箱的双向兼容。
    @Test
    fun rsaAndCertificateExchange() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val exchange = CertificateExchange(context)
        val response = JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(exchange.options).use { session ->
                session.evaluate("require('./exchange.cjs')(require, require('./input.json'))")
            }
        }
        val result = Json.parseToJsonElement(response).jsonObject
        exchange.verify(result.getValue("output").jsonPrimitive.content)
    }
}

// 每个用例独立生成身份。证书包只作为会话内模块使用，不写入资产或测试目录。
class CertificateExchange(context: Context) {
    private val identity = HeldCertificate.Builder().rsa2048().commonName("fixture.test").build()
    private val cipher = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
    val options: SessionOptions

    private fun parameters(label: String) = OAEPParameterSpec(
        "SHA-256",
        "MGF1",
        MGF1ParameterSpec.SHA256,
        PSource.PSpecified(label.toByteArray()),
    )

    init {
        val source = context.assets.open("audit/rsa.cjs").bufferedReader().use { it.readText() }
        val request = context.assets.open("audit/request.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject
        }
        val keys = identity.keyPair
        val passphrase = "fixture".toCharArray()
        val store = KeyStore.getInstance("PKCS12").apply {
            load(null, null)
            setKeyEntry("fixture", keys.private, passphrase, arrayOf(identity.certificate))
        }
        val data = ByteArrayOutputStream().use {
            store.store(it, passphrase)
            it.toByteArray()
        }
        cipher.init(Cipher.ENCRYPT_MODE, keys.public, parameters(""))
        val fixture = buildJsonObject {
            put("spkac", request.getValue("spkac"))
            put("pem", request.getValue("pem"))
            put("additionalRequests", request.getValue("additionalRequests"))
            put("bundle", encode(data))
            put("spki", encode(keys.public.encoded))
            put("encrypted", encode(cipher.doFinal("sample".toByteArray())))
        }
        options = SessionOptions(modules = mapOf("exchange.cjs" to source, "input.json" to fixture.toString()))
    }

    fun verify(output: String) {
        val encrypted = Base64.decode(output, Base64.NO_WRAP)
        cipher.init(Cipher.DECRYPT_MODE, identity.keyPair.private, parameters("checked"))
        check(cipher.doFinal(encrypted).decodeToString() == "sample") { "Certificate exchange mismatch" }
    }
}
