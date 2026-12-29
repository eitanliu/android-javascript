package android.jsruntime.compat

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.tls.boringSslCompatibilityVersion
import android.os.Build
import android.system.OsConstants
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import javax.net.ssl.SSLContext

class NodeApiTest {
    // Android 的 29 对应 SIGIO 及其别名，两种文件模式都不能将其解释为 macOS 的 SIGINFO。
    @Test
    fun androidSignalNames() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                runtime.openSession(SessionOptions(memoryFileSystem = memory)).use { session ->
                    val value = session.execute(
                        """
                        const assert = require('node:assert/strict')
                        const api = require('node:constants')
                        const { signals } = require('node:os').constants
                        assert.equal(signals, process.binding('constants').os.signals)
                        for (const group of [api, signals]) {
                          assert.equal(Object.hasOwn(group, 'SIGINFO'), false)
                          assert.equal(group.SIGIO, ${OsConstants.SIGIO})
                          assert.equal(group.SIGPOLL, group.SIGIO)
                          assert.equal(group.SIGUNUSED, ${OsConstants.SIGSYS})
                          assert.equal(group.SIGIOT, ${OsConstants.SIGABRT})
                        }
                        assert.throws(() => { process.report.signal = 'SIGINFO' }, { code: 'ERR_UNKNOWN_SIGNAL' })
                        assert.throws(() => process.kill(process.pid, 'SIGINFO'), { code: 'ERR_UNKNOWN_SIGNAL' })
                        require('node:util').convertProcessSignalToExitCode('SIGPOLL')
                        """.trimIndent(),
                    )
                    assertEquals((128 + OsConstants.SIGIO).toString(), value)
                }
            }
        }
    }

    // 按系统提供程序检查 BoringSSL 兼容常量。三种读取路径的数值及只读描述符都要相同。
    @Test
    fun systemTlsVersionConstants() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val provider = SSLContext.getDefault().provider
        val system = provider.name == "AndroidOpenSSL" && provider.javaClass.name == "com.android.org.conscrypt.OpenSSLProvider"
        val number = boringSslCompatibilityVersion(provider, Build.VERSION.SDK_INT)
        if (system) {
            assertEquals(0x100020af, boringSslCompatibilityVersion(provider, 26))
            assertEquals(0x1010007f, boringSslCompatibilityVersion(provider, 30))
            assertEquals(0x1010107f, boringSslCompatibilityVersion(provider, 35))
            assertEquals(null, boringSslCompatibilityVersion(provider, 38))
        }
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                runtime.openSession(SessionOptions(memoryFileSystem = memory)).use { session ->
                    val value = session.execute(
                        """
                        const key = 'OPENSSL_VERSION_NUMBER'
                        const assert = require('assert/strict')
                        const api = require('node:constants')
                        for (const owner of [api, require('node:crypto').constants, process.binding('constants').crypto]) {
                          assert.equal(owner[key], api[key])
                          if (Object.hasOwn(api, key)) {
                            const d = Object.getOwnPropertyDescriptor(owner, key)
                            assert.equal(d.configurable || d.writable, false)
                            assert.equal(d.enumerable, true)
                          }
                        }
                        assert.equal(process.features.openssl_is_boringssl, Object.hasOwn(api, key))
                        assert.equal(process.versions.openssl, undefined)
                        api[key]
                        """.trimIndent(),
                    )
                    assertEquals(provider.name, number?.toString() ?: "undefined", value)
                }
            }
        }
    }

    // 校验三种 ML-KEM 和五种 DHKEM 的原生输入，返回反向验证需要的密文与摘要。
    @Test
    fun exchangeKemFixtures() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val modules = listOf("key-exchange.cjs", "key-exchange.json").associateWith { name ->
            context.assets.open("audit/$name").bufferedReader().use { it.readText() }
        }
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(modules = modules)).use { session ->
                val result = session.evaluate("require('./key-exchange.cjs')(require, require('./key-exchange.json'))")
                File(context.filesDir, "node-api-key-exchange.json").writeText(result)
            }
        }
    }

    // 读取原生直方图并追加样本，设备导出结果再由 Node.js 导入比对。
    @Test
    fun exchangeHistograms() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = context.assets.open("audit/histograms.cjs").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(modules = mapOf("histograms.cjs" to source))).use { session ->
                val result = session.evaluate("require('./histograms.cjs')(require)")
                File(context.filesDir, "node-api-histograms.json").writeText(result)
            }
        }
    }

    // 测试 APK 只携带临时公钥和原生 Node 生成的签名，错误消息及损坏签名必须拒绝。
    @Test
    fun verifyNodeSignatures() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val fixture = context.assets.open("audit/signatures.json").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(modules = mapOf("test.json" to fixture))).use { session ->
                val result = session.execute(
                    """
                    const c = require('crypto')
                    const { key, signatures } = require('./test.json')
                    const publicKey = c.createPublicKey({ key, format: 'jwk' })
                    signatures.filter(hex => {
                      const signature = Buffer.from(hex, 'hex')
                      return c.verify('sha256', Buffer.from('Node.js Android'), publicKey, signature)
                        && !c.verify('sha256', Buffer.from('other'), publicKey, signature)
                        && !c.verify('sha256', Buffer.from('Node.js Android'), publicKey, signature.subarray(0, 8))
                    }).length
                    """.trimIndent(),
                )
                assertEquals("16", result)
            }
        }
    }

    // 用构建时原生 Node 计算的固定输入结果逐一比对摘要名称，不能仅依据名称存在判定兼容。
    @Test
    fun digestVectors() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val vectors = context.assets.open("audit/digests.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject
        }
        check(vectors.isNotEmpty())
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session ->
                val result = session.execute(
                    """
                    const c = require('crypto')
                    Object.fromEntries(c.getHashes().map(name => {
                      const state = c.createHash(name).update('Node.js ')
                      const hash = state.copy().update('中文用例').digest('hex')
                      let mac = null
                      try {
                        mac = c.createHmac(name, 'interop').update('Node.js 中文用例').digest('hex')
                      } catch {}
                      return [name, { hash, mac }]
                    }))
                    """.trimIndent(),
                )
                val actual = Json.parseToJsonElement(result).jsonObject
                assertEquals(vectors.keys, actual.keys)
                for ((name, expected) in vectors) assertEquals(name, expected, actual[name])
            }
        }
    }

    // 只在测试 APK 私有目录保存清单，两种文件模式与发行信息开关的四种组合都通过后才写入完成标记。
    @Test
    fun snapshotPublicApis() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manifest = File(context.filesDir, "node-api-info.json")
        if (manifest.exists()) check(manifest.delete())
        val finishedState = context.assets.open("contracts/parity-tls-finished-state.js").bufferedReader().use { it.readText() }
        val scripts = listOf("snapshot.cjs", "supplement.cjs", "release.cjs").associateWith { name ->
            context.assets.open("audit/$name").bufferedReader().use { it.readText() }
        }
        val target = context.assets.open("audit/release.json").bufferedReader().use { Json.parseToJsonElement(it.readText()) }
        val local = Json.parseToJsonElement("""{"version":"","versions":{},"release":{"name":"android-javascript"}}""")
        JavaScriptRuntime.connect(context).use { runtime ->
            for (mode in listOf("host", "memory")) {
                val options = SessionOptions(
                    modules = scripts,
                    memoryFileSystem = mode == "memory",
                )
                runtime.openSession(options).use { session ->
                    val capture = "globalThis.snapshot = require('./snapshot.cjs')(require)"
                    val supplement = "require('./supplement.cjs')(require, Object.keys(snapshot))"
                    val result = session.execute(capture)
                    val modules = Json.parseToJsonElement(result).jsonObject
                    assertEquals(29, modules.size)
                    assertEquals("ok", session.execute(finishedState))
                    File(context.filesDir, "node-api-$mode.json").writeText(result)
                    val extra = session.execute(supplement)
                    File(context.filesDir, "node-api-$mode-extra.json").writeText(extra)
                    val release = "require('./release.cjs')(true)"
                    assertEquals(local, Json.parseToJsonElement(session.execute(release)))
                    runtime.openSession(options.copy(useNodeReleaseMetadata = true)).use { compatible ->
                        val value = compatible.execute(release)
                        assertEquals(target, Json.parseToJsonElement(value))
                        File(context.filesDir, "node-api-$mode-release.json").writeText(value)
                        assertEquals(modules, Json.parseToJsonElement(compatible.execute(capture)))
                        assertEquals("ok", compatible.execute(finishedState))
                        val enabled = compatible.execute(supplement)
                        File(context.filesDir, "node-api-$mode-release-extra.json").writeText(enabled)
                        compatible.execute("delete process.release.sourceUrl")
                    }
                    assertEquals(local, Json.parseToJsonElement(session.execute(release)))
                }
            }
        }
        val info = JavaScriptRuntime.inspect(context)
        manifest.writeText(buildJsonObject {
            put("sdk", Build.VERSION.SDK_INT)
            put("webView", info.version)
        }.toString())
    }
}
