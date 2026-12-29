package com.eitanliu.javascript.sample.pi

import android.content.Context
import android.jsruntime.storage.NodeStorage
import com.eitanliu.javascript.sample.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

typealias PiStorage = NodeStorage.Mode

/** 三个入口从官方配置文件读取连接，偏好只保存会话存储方式。 */
class PiSettings(
    context: Context,
    name: String = "pi_connection",
    root: File = File(context.noBackupFilesDir, "pi"),
) {
    companion object {
        private val connectionLock = Any()
    }

    private val preferences = context.getSharedPreferences(name, Context.MODE_PRIVATE)
    private val app = context.applicationContext
    private val chats = root.resolve(name)
    val models = PiModelsFile(root.resolve("config"))

    fun records(connection: PiConnection, durable: Boolean, storage: NodeStorage = NodeStorage.Disk) =
        PiRecords(chats, connection, durable, storage)

    fun historyError() = app.getString(R.string.pi_history_error)

    suspend fun storage() = withContext(Dispatchers.IO) {
        if (preferences.getBoolean("memory", false)) PiStorage.Memory else PiStorage.Disk
    }

    suspend fun select(storage: PiStorage) = withContext(Dispatchers.IO) {
        val editor = preferences.edit()
        if (storage == PiStorage.Memory) editor.putBoolean("memory", true) else editor.remove("memory")
        if (!editor.commit()) throw PiFailure(R.string.pi_store_error)
    }

    private fun migrateConnection() {
        val values = preferences.all
        val protocol = PiProtocol.entries.find { it.api == values["api"] } ?: return
        val previous = PiConnection(
            baseUrl = values["baseUrl"] as? String ?: "",
            apiKey = values["apiKey"] as? String ?: "",
            model = values["model"] as? String ?: "",
            protocol = protocol,
        )
        // 保留用户在文件里手工修改的连接。按原连接迁移两种历史，避免将旧对话交给不同的提供商。
        if (models.read() == null) models.update(previous)
        val source = PiRecords.profileDirectory(chats, previous)
        val destination = PiRecords.profileDirectory(chats, previous.normalized())
        if (source != destination && source.isDirectory && !destination.exists()) {
            NodeStorage.Disk.moveDirectory(source, destination)
        }
        val editor = preferences.edit()
        editor.remove("api").remove("baseUrl").remove("apiKey").remove("model")
        if (!editor.commit()) throw PiFailure(R.string.pi_store_error)
    }

    private suspend fun <T> withModels(block: () -> T) = withContext(Dispatchers.IO) {
        synchronized(connectionLock) {
            try {
                migrateConnection()
                block()
            } catch (failure: PiFailure) {
                throw failure
            } catch (_: Exception) {
                throw PiFailure(R.string.pi_models_store_error)
            }
        }
    }

    suspend fun read() = withModels { models.read() ?: PiConnection() }

    suspend fun save(connection: PiConnection?) = withModels { models.update(connection) }
}
