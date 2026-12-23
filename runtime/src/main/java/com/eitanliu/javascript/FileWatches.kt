package com.eitanliu.javascript

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.IOException
import java.nio.file.ClosedWatchServiceException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardWatchEventKinds
import java.nio.file.WatchKey
import java.nio.file.WatchService

/** 监听表仅归当前会话。等待事件时不持有目录锁，停止监听或关闭会话均会唤醒等待者。 */
class FileWatches(
    private val lock: Mutex,
    private val resolve: (String) -> Path,
) : AutoCloseable {
    private val active = mutableMapOf<Int, Watch>()
    private var sequence = 0
    private var closed = false
    private val root = resolve(".")

    private class Watch(val target: Path, val recursive: Boolean) : AutoCloseable {
        val directory = Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)
        val base = if (directory) target else target.parent
        val service: WatchService = target.fileSystem.newWatchService()
        val keys = mutableMapOf<WatchKey, Path>()

        fun register(path: Path) {
            if (recursive && directory) {
                Files.walk(path).use { paths ->
                    var visited = 0
                    for (folder in paths.iterator()) {
                        check(++visited <= 10_000) { "E2BIG" }
                        if (Files.isDirectory(folder, LinkOption.NOFOLLOW_LINKS)) subscribe(folder)
                    }
                }
            } else {
                subscribe(path)
            }
        }

        private fun subscribe(folder: Path) {
            check(keys.size < 128) { "ENOSPC" }
            val key = folder.register(
                service,
                StandardWatchEventKinds.ENTRY_CREATE,
                StandardWatchEventKinds.ENTRY_DELETE,
                StandardWatchEventKinds.ENTRY_MODIFY,
            )
            keys[key] = folder
        }

        fun events(key: WatchKey, verify: (Path) -> Unit): JsonArray {
            val folder = keys[key] ?: return JsonArray(emptyList())
            verify(folder)
            val events = mutableListOf<JsonElement>()
            for (event in key.pollEvents()) {
                val kind = event.kind()
                check(kind != StandardWatchEventKinds.OVERFLOW) { "ENOSPC" }
                val file = folder.resolve(event.context() as Path)
                if (!directory && file != target) continue
                if (recursive && directory && kind == StandardWatchEventKinds.ENTRY_CREATE) {
                    if (Files.isDirectory(file, LinkOption.NOFOLLOW_LINKS)) register(file)
                }
                if (recursive && kind == StandardWatchEventKinds.ENTRY_DELETE) {
                    val removed = keys.filterValues { it.startsWith(file) }
                    for (child in removed.keys) {
                        keys.remove(child)
                        child.cancel()
                    }
                }
                events.add(
                    buildJsonObject {
                        put("eventType", if (kind == StandardWatchEventKinds.ENTRY_MODIFY) "change" else "rename")
                        put("filename", base.relativize(file).toString())
                    },
                )
            }
            if (!key.reset()) keys.remove(key)
            return JsonArray(events)
        }

        override fun close() = service.close()
    }

    suspend fun perform(args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
        try {
            when (args[0].jsonPrimitive.content) {
                "start" -> lock.withLock {
                    val path = resolve(args[1].jsonPrimitive.content)
                    check(Files.exists(path, LinkOption.NOFOLLOW_LINKS)) { "ENOENT" }
                    synchronized(active) {
                        check(!closed) { "EBADF" }
                        check(active.size < 16) { "EMFILE" }
                        val watch = Watch(path, args[2].jsonPrimitive.boolean)
                        try {
                            watch.register(watch.base)
                            active[++sequence] = watch
                            JsonPrimitive(sequence)
                        } catch (error: Exception) {
                            watch.close()
                            throw error
                        }
                    }
                }
                "next" -> {
                    val watch = synchronized(active) { active[args[1].jsonPrimitive.int] } ?: return@withContext JsonNull
                    if (lock.withLock { watch.keys.isEmpty() }) return@withContext JsonNull
                    val key = runInterruptible { watch.service.take() }
                    lock.withLock {
                        val events = watch.events(key) { path ->
                            check(path.startsWith(root)) { "EACCES" }
                            check(resolve(root.relativize(path).toString().ifEmpty { "." }) == path) { "EACCES" }
                        }
                        if (watch.keys.isEmpty() && events.isEmpty()) JsonNull else events
                    }
                }
                "close" -> {
                    synchronized(active) { active.remove(args[1].jsonPrimitive.int) }?.close()
                    JsonNull
                }
                else -> error("EINVAL")
            }
        } catch (_: ClosedWatchServiceException) {
            JsonNull
        } catch (_: IOException) {
            error("EIO")
        }
    }

    override fun close() {
        val watches = synchronized(active) {
            closed = true
            active.values.toList().also { active.clear() }
        }
        for (watch in watches) {
            try {
                watch.close()
            } catch (_: IOException) {
                // 继续关闭会话内其余监听。
            }
        }
    }
}
