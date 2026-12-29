package android.jsruntime.pi

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.JavaScriptSession
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import android.os.Binder
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.UUID

private suspend fun openScenario(context: Context, directory: File, runtime: JavaScriptRuntime) =
    runtime.openSession(
        SessionOptions(
            modules = NodeProject.load(context.assets, "pi-ai"),
            fileAccess = FileAccess(directory, writable = true),
            timeoutMillis = 45000,
        ),
    )

private suspend fun JavaScriptSession.runPhase(storage: String, phase: String) = execute(
    """
    import { interruptAt } from './test/interruption.mjs'
    await interruptAt('/session', '$storage', '$phase')
    """.trimIndent(),
)

/** 只在测试 APK 中运行固定的前两个阶段。客户端取到结果并解绑后，直接终止自身，不做正常关闭。 */
class DurableInterruptionService : Service() {
    private lateinit var runtime: JavaScriptRuntime
    private val endpoint = object : Binder() {
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
            if (code != IBinder.FIRST_CALL_TRANSACTION || reply == null) return super.onTransact(code, data, reply, flags)
            val ticket = UUID.fromString(data.readString())
            val storage = if (data.readInt() == 0) "sqlite" else "jsonl"
            val phase = if (data.readInt() == 0) "park" else "replay"
            val directory = cacheDir.resolve("interruption-$ticket")
            val result = runCatching {
                runBlocking(Dispatchers.IO) {
                    runtime = JavaScriptRuntime.connect(applicationContext)
                    openScenario(applicationContext, directory, runtime).runPhase(storage, phase)
                }
            }
            reply.writeInt(Process.myPid())
            reply.writeString(result.getOrElse { it.toString() })
            return true
        }
    }

    override fun onBind(intent: Intent): IBinder = endpoint

    override fun onUnbind(intent: Intent): Boolean {
        Process.killProcess(Process.myPid())
        return false
    }
}

class DurableInterruptionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private suspend fun interrupt(ticket: UUID, storage: String, phase: Int, expected: String): Int {
        val ready = CompletableDeferred<IBinder>()
        val died = CompletableDeferred<Unit>()
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, service: IBinder) {
                ready.complete(service)
            }

            override fun onServiceDisconnected(name: ComponentName) {
                ready.completeExceptionally(IllegalStateException("Test service disconnected"))
            }
        }
        val intent = Intent(context, DurableInterruptionService::class.java)
        assertTrue(context.bindService(intent, connection, Context.BIND_AUTO_CREATE))
        val data = Parcel.obtain()
        val reply = Parcel.obtain()
        val pid: Int
        try {
            val service = withTimeout(10000) { ready.await() }
            service.linkToDeath({ died.complete(Unit) }, 0)
            data.writeString(ticket.toString())
            data.writeInt(if (storage == "sqlite") 0 else 1)
            data.writeInt(phase)
            assertTrue(withContext(Dispatchers.IO) { service.transact(IBinder.FIRST_CALL_TRANSACTION, data, reply, 0) })
            pid = reply.readInt()
            assertNotEquals(Process.myPid(), pid)
            assertEquals(expected, reply.readString())
        } finally {
            reply.recycle()
            data.recycle()
            context.unbindService(connection)
        }
        withTimeout(10000) { died.await() }
        return pid
    }

    // 两次真实进程终止后只读取同一文件目录，核对嵌套工具没有重复执行，挂起与中途退出分别计数。
    @Test
    fun continueAfterProcessDeath() = runBlocking {
        for (storage in listOf("sqlite", "jsonl")) {
            val ticket = UUID.randomUUID()
            val directory = context.cacheDir.resolve("interruption-$ticket")
            check(directory.mkdir())
            try {
                val first = interrupt(ticket, storage, 0, """{"effects":["one"]}""")
                val second = interrupt(ticket, storage, 1, """{"effects":["two"],"restarts":0}""")
                assertNotEquals(first, second)
                JavaScriptRuntime.connect(context).use { runtime ->
                    openScenario(context, directory, runtime).use { session ->
                        val result = session.runPhase(storage, "finish")
                        val expected = """{"effects":["three"],"restarts":1,"output":"one,two,three","error":false,"calls":4}"""
                        assertEquals(storage, Json.parseToJsonElement(expected), Json.parseToJsonElement(result))
                    }
                }
            } finally {
                directory.deleteRecursively()
            }
        }
    }
}
