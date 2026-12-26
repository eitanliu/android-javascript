package com.eitanliu.javascript.sample

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

/** 三个入口共用应用私有偏好。消息和工具记录在独立目录保存，不进入偏好文件。 */
class PiSettings(
    context: Context,
    name: String = "pi_connection",
    private val chats: File = File(context.noBackupFilesDir, "pi/$name"),
) {
    private val preferences = context.getSharedPreferences(name, Context.MODE_PRIVATE)
    private val app = context.applicationContext

    fun records(connection: PiConnection, durable: Boolean) = PiRecords(chats, connection, durable)

    fun historyError() = app.getString(R.string.pi_history_error)

    suspend fun read() = withContext(Dispatchers.IO) {
        val values = preferences.all
        val protocol = PiProtocol.entries.find { it.api == values["api"] } ?: return@withContext PiConnection()
        PiConnection(
            baseUrl = values["baseUrl"] as? String ?: "",
            apiKey = values["apiKey"] as? String ?: "",
            model = values["model"] as? String ?: "",
            protocol = protocol,
        )
    }

    suspend fun save(connection: PiConnection?) = withContext(Dispatchers.IO) {
        val editor = preferences.edit().clear()
        if (connection != null) {
            editor.putString("api", connection.protocol.api)
            editor.putString("baseUrl", connection.baseUrl)
            editor.putString("apiKey", connection.apiKey)
            editor.putString("model", connection.model)
        }
        if (!editor.commit()) throw PiFailure(R.string.pi_store_error)
    }
}
