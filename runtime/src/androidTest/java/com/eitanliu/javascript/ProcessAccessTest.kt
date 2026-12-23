package com.eitanliu.javascript

import android.os.Build
import android.os.Debug
import android.system.Os
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ProcessAccessTest {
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
