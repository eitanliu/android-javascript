package android.jsruntime.session

import android.content.res.AssetManager
import android.jsruntime.readWasm
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** 引导脚本随连接读取一次，其他资源只在会话首次请求时读取。读取失败和取消由调用方处理。 */
object RuntimeAssets {
    private const val DIRECTORY = "javascript/runtime"

    suspend fun bootstrap(assets: AssetManager) = withContext(Dispatchers.IO) {
        assets.open("$DIRECTORY/bootstrap.js").bufferedReader().use { it.readText() }
    }

    suspend fun load(assets: AssetManager, resource: String): ByteArray {
        val file = when (resource) {
            "brotli", "zstd" -> "$resource.wasm"
            "sqlite3.js", "sqlite3.wasm", "amaro.js", "amaro.wasm" -> resource
            else -> error("Unknown runtime resource")
        }
        return withContext(Dispatchers.IO) { assets.readWasm("$DIRECTORY/$file") }
    }
}
