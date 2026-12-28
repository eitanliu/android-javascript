package android.jsruntime.pi

import android.graphics.BitmapFactory
import android.graphics.Color
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.JavaScriptSession
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.storage.FileAccess
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class PiImageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val expected = context.assets.open("pi-fixtures/images.json").bufferedReader().use {
        Json.parseToJsonElement(it.readText()).jsonObject
    }
    private val samples = listOf("circle.png", "square.jpg", "gradient.png").associateWith { name ->
        context.assets.open("pi-fixtures/images/$name").use { it.readBytes() }
    }

    // 客户端只可写临时目录，服务端只能读样本并监听回环端口。
    @Test
    fun compareDiskImageOperations() = compareImages(memory = false)

    // 内存卷的输入和输出都不授予宿主文件权限，结果仍需经过 Android 解码。
    @Test
    fun compareMemoryImageOperations() = compareImages(memory = true)

    private fun compareImages(memory: Boolean) = runBlocking {
        val modules = NodeProject.load(context.assets, "pi-ai")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "images").toFile()
        try {
            for ((name, bytes) in samples) root.resolve(name).writeBytes(bytes)
            val scripts = setOf("test/image-service.mjs", "test/image-fixtures.mjs", "test/responses.mjs")
            val serverOptions = SessionOptions(
                modules = modules.filterKeys { it in scripts },
                fileAccess = FileAccess(root),
                socketAccess = SocketAccess(listeners = setOf(ListenEndpoint(0))),
                timeoutMillis = 15000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(serverOptions).use { server ->
                    val origin = server.execute(
                        """
                        import { startImageService } from './test/image-service.mjs'
                        globalThis.service = await startImageService('.')
                        service.origin
                        """.trimIndent(),
                    )
                    val options = SessionOptions(
                        modules = modules,
                        memoryFileSystem = memory,
                        fileAccess = if (memory) null else FileAccess(root, writable = true),
                        networkAccess = NetworkAccess(setOf(origin)),
                        functions = if (memory) mapOf("sample" to { args ->
                            val bytes = samples.getValue(args.single().jsonPrimitive.content)
                            JsonPrimitive(Base64.encodeToString(bytes, Base64.NO_WRAP))
                        }) else emptyMap(),
                        timeoutMillis = 60000,
                    )
                    runtime.openSession(options).use { client ->
                        if (memory) {
                            for (name in samples.keys) {
                                client.execute(
                                    """
                                    const data = await host.sample('$name')
                                    await require('node:fs/promises').writeFile('$name', Buffer.from(data, 'base64'))
                                    """.trimIndent(),
                                )
                            }
                        }
                        val result = client.execute(
                            """
                            import { imageOperations } from './test/image-operations.mjs'
                            await imageOperations('$origin', '.')
                            """.trimIndent(),
                        )
                        val requests = server.execute("await service.close(); service.requests")
                        assertEquals(expected.getValue("requests"), Json.parseToJsonElement(requests))
                        val actual = Json.parseToJsonElement(result).jsonObject
                        assertEquals(expected.getValue("result"), actual)
                        checkImages(client, root, actual, memory)
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    private suspend fun checkImages(client: JavaScriptSession, root: File, result: JsonObject, memory: Boolean) {
        suspend fun read(path: String): ByteArray {
            if (!memory) return root.resolve(path).readBytes()
            assertTrue(!root.resolve(path).exists())
            val data = client.execute("(await require('node:fs/promises').readFile('$path')).toString('base64')")
            return Base64.decode(data, Base64.DEFAULT)
        }
        assertArrayEquals(samples.getValue("circle.png"), read("download.png"))
        val rendered = read("preview.png")
        val preview = checkNotNull(BitmapFactory.decodeByteArray(rendered, 0, rendered.size))
        try {
            val original = context.assets.open("pi-fixtures/images/expected.png").use {
                checkNotNull(BitmapFactory.decodeStream(it))
            }
            try {
                assertTrue("Generated pixels", original.sameAs(preview))
            } finally {
                original.recycle()
            }
        } finally {
            preview.recycle()
        }
        val large = read("large.png")
        assertArrayEquals(samples.getValue("gradient.png"), large)
        assertTrue(large.size > 1024 * 1024)
        val gradient = checkNotNull(BitmapFactory.decodeByteArray(large, 0, large.size))
        try {
            assertEquals(768, gradient.width)
            assertEquals(512, gradient.height)
            assertEquals(255, Color.red(gradient.getPixel(767, 0)))
            assertEquals(255, Color.green(gradient.getPixel(0, 511)))
        } finally {
            gradient.recycle()
        }
        for (model in result.getValue("generated").jsonArray) {
            val api = model.jsonObject.getValue("api").jsonPrimitive.content
            for (name in listOf("circle.png", "square.jpg")) {
                val path = "$api.${name.substringAfterLast('.')}"
                val raw = read(path)
                assertArrayEquals(path, samples.getValue(name), raw)
                val bitmap = checkNotNull(BitmapFactory.decodeByteArray(raw, 0, raw.size))
                try {
                    val png = name.endsWith(".png")
                    assertEquals(if (png) 256 else 320, bitmap.width)
                    assertEquals(if (png) 256 else 224, bitmap.height)
                    val center = bitmap.getPixel(bitmap.width / 2, bitmap.height / 2)
                    assertTrue(if (png) Color.red(center) > Color.blue(center) else Color.blue(center) > Color.red(center))
                } finally {
                    bitmap.recycle()
                }
            }
        }
    }
}
