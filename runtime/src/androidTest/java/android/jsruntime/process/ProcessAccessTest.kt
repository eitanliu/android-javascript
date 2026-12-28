package android.jsruntime.process

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.platform.RuntimePlatform
import android.os.Build
import android.os.Debug
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import android.system.Os
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ProcessAccessTest {
    // 主测试进程不变，独立服务中运行原生对照脚本，最后用系统读回结果核实调度变化。
    @Test
    fun controlOnlyTheAuthorizedApplicationProcess() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val before = Process.getThreadPriority(Process.myPid())
        val service = CompletableDeferred<IBinder>()
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                service.complete(binder)
            }

            override fun onServiceDisconnected(name: ComponentName) {
                service.completeExceptionally(IllegalStateException("Process control service stopped"))
            }
        }
        val intent = Intent(context, ProcessControlService::class.java)
        assertTrue(context.bindService(intent, connection, Context.BIND_AUTO_CREATE))
        val data = Parcel.obtain()
        val reply = Parcel.obtain()
        try {
            val binder = withTimeout(10000) { service.await() }
            assertTrue(binder.transact(IBinder.FIRST_CALL_TRANSACTION, data, reply, 0))
            val pid = reply.readInt()
            val initial = reply.readInt()
            val applied = reply.readInt()
            val result = reply.readString()
            assertTrue(pid != Process.myPid())
            assertEquals("[$initial,$applied]", result)
            assertEquals(initial + 1, applied)
            assertEquals(before, Process.getThreadPriority(Process.myPid()))
        } finally {
            reply.recycle()
            data.recycle()
            context.unbindService(connection)
        }
    }

    // 读取身份和资源不授予写权限。拒绝其他 PID，检查受限系统调用不会改变实际身份。
    @Test
    fun changesNeedSeparatePermissions() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val uid = Os.getuid()
        val gid = Os.getgid()
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                val base = SessionOptions(
                    memoryFileSystem = memory,
                    processAccess = ProcessAccess(identity = true, resources = true),
                )
                runtime.openSession(base).use { session ->
                    val result = session.execute(
                        """
                        const assert = require('assert/strict')
                        const os = require('os')
                        assert.throws(() => process.setuid(process.getuid()), { code: 'ERR_ACCESS_DENIED' })
                        assert.throws(() => process.setgroups([]), { code: 'ERR_ACCESS_DENIED' })
                        assert.throws(() => os.setPriority(0), { code: 'ERR_ACCESS_DENIED' })
                        'ok'
                        """.trimIndent(),
                    )
                    assertEquals("ok", result)
                }
                val control = ProcessAccess(identity = true, changeIdentity = true, changePriority = true)
                runtime.openSession(base.copy(processAccess = control)).use { session ->
                    val result = session.execute(
                        """
                        const assert = require('assert/strict')
                        const { setPriority } = require('os')
                        const { setuid, setegid } = process
                        assert.throws(() => setPriority(process.pid + 1, 10), { code: 'ERR_SYSTEM_ERROR' })
                        assert.equal(setuid(process.getuid()), undefined)
                        assert.equal(setegid(process.getegid()), undefined)
                        ;[process.getuid(),process.getgid()]
                        """.trimIndent(),
                    )
                    assertEquals("[$uid,$gid]", result)
                }
            }
        }
        assertEquals(uid, Os.getuid())
        assertEquals(gid, Os.getgid())
    }

    // 身份和资源分别授权。默认会话、其他会话和内存卷不会隐式继承权限。
    @Test
    fun separateApplicationPermissions() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                val base = SessionOptions(memoryFileSystem = memory)
                val identity = base.copy(processAccess = ProcessAccess(identity = true))
                val resources = base.copy(processAccess = ProcessAccess(resources = true))
                runtime.openSession(identity).use { session ->
                    val matches = session.execute(
                        """
                        process.getuid() === ${Os.getuid()} && process.geteuid() === ${Os.geteuid()} &&
                          process.getgid() === ${Os.getgid()} && process.getegid() === ${Os.getegid()} &&
                          process.getgroups().includes(${Os.getegid()})
                        """.trimIndent(),
                    )
                    assertEquals("true", matches)
                    assertEquals(
                        "ERR_ACCESS_DENIED",
                        session.execute("try { process.resourceUsage() } catch (error) { return error.code }"),
                    )
                    if (memory) {
                        val result = session.execute(
                            """
                            const fs = require('fs')
                            fs.writeFileSync('/test', 'ok')
                            fs.statSync('/test').uid !== process.getuid()
                            """.trimIndent(),
                        )
                        assertEquals("true", result)
                    }
                }
                runtime.openSession(resources).use { session ->
                    val before = RuntimePlatform.usage(thread = false)
                    val userTime = session.evaluate("process.cpuUsage().user").toLong()
                    val after = RuntimePlatform.usage(thread = false)
                    assertTrue(userTime in before[0]..after[0])
                    assertTrue(session.evaluate("process.availableMemory()").toLong() in 0..Runtime.getRuntime().maxMemory())
                    val resident = session.evaluate("process.memoryUsage.rss()").toLong()
                    assertTrue(resident > 0)
                    if (Build.VERSION.SDK_INT >= 35) {
                        val current = Debug.getRss() * 1024
                        assertTrue(resident in current / 2..current * 2)
                    }
                    assertEquals(
                        "ERR_ACCESS_DENIED",
                        session.execute("try { process.getgroups() } catch (error) { return error.code }"),
                    )
                }
                runtime.openSession(base).use { session ->
                    assertEquals(
                        "ERR_ACCESS_DENIED",
                        session.execute("try { process.memoryUsage.rss() } catch (error) { return error.code }"),
                    )
                    assertEquals("undefined", session.evaluate("process.memoryUsage().rss"))
                    assertEquals("{}", session.evaluate("process.report.getReport().resourceUsage"))
                    assertEquals("{}", session.evaluate("process.report.getReport().uvthreadResourceUsage"))
                    val denied = session.execute(
                        """
                        const names = ['getuid', 'geteuid', 'getgid', 'getegid', 'getgroups',
                          'cpuUsage', 'threadCpuUsage', 'resourceUsage', 'availableMemory']
                        names.every(name => {
                          try { process[name]() } catch (error) { return error.code === 'ERR_ACCESS_DENIED' }
                          return false
                        })
                        """.trimIndent(),
                    )
                    assertEquals("true", denied)
                }
            }
        }
    }
}
