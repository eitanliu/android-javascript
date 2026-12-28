package com.eitanliu.javascript.sample.pi

import android.content.Context
import android.jsruntime.storage.NodeStorage
import com.eitanliu.javascript.sample.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

typealias PiStorage = NodeStorage.Mode

/** 三个入口共用应用私有偏好。消息和工具记录在独立目录保存，不进入偏好文件。 */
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

    private fun current(): PiConnection? {
        val values = preferences.all
        val protocol = PiProtocol.entries.find { it.api == values["api"] } ?: return null
        return PiConnection(
            baseUrl = values["baseUrl"] as? String ?: "",
            apiKey = values["apiKey"] as? String ?: "",
            model = values["model"] as? String ?: "",
            protocol = protocol,
        )
    }

    suspend fun read() = withContext(Dispatchers.IO) {
        synchronized(connectionLock) { current() ?: PiConnection() }
    }

    /** 从旧版私有偏好补齐配置。已同步时不改文件，手工添加的其它提供商继续保留。 */
    suspend fun synchronize() = withContext(Dispatchers.IO) {
        synchronized(connectionLock) {
            val saved = current()
            updateModels(saved, saved)
            saved ?: PiConnection()
        }
    }

    private fun updateModels(previous: PiConnection?, next: PiConnection?) = try {
        models.update(previous, next)
    } catch (failure: PiFailure) {
        throw failure
    } catch (_: Exception) {
        throw PiFailure(R.string.pi_models_store_error)
    }

    suspend fun save(connection: PiConnection?) = withContext(Dispatchers.IO) {
        synchronized(connectionLock) {
            val previous = current()
            val rollback = updateModels(previous, connection)
            if (!commit(connection)) {
                commit(previous)
                rollback()
                throw PiFailure(R.string.pi_store_error)
            }
        }
    }

    private fun commit(connection: PiConnection?): Boolean {
        val editor = preferences.edit()
        if (connection != null) {
            editor.putString("api", connection.protocol.api)
            editor.putString("baseUrl", connection.baseUrl)
            editor.putString("apiKey", connection.apiKey)
            editor.putString("model", connection.model)
        } else {
            editor.remove("api").remove("baseUrl").remove("apiKey").remove("model")
        }
        return editor.commit()
    }
}
