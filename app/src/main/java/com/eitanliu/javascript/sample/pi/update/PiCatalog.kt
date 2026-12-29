package com.eitanliu.javascript.sample.pi.update

import android.content.Context
import com.eitanliu.javascript.sample.node.NpmRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** 以 Roam 发布清单中同时指定的 AI、Durable 和 Code Mode 确定可选版本。 */
class PiCatalog(context: Context) {
    private val app = context.applicationContext
    val npm = NpmRegistry(app)

    companion object {
        const val ROAM = "@earendil-works/pi-roam"
        const val AI = "@earendil-works/pi-ai"
        const val DURABLE = "@earendil-works/pi-durable"
        val family = listOf(AI, DURABLE, "@earendil-works/pi-codemode", "@earendil-works/chord")
        val stable = Regex("""\d+\.\d+\.\d+""")
    }

    suspend fun versions(): List<String> {
        val info = npm.metadata(ROAM)
        val entries = info.getValue("versions").jsonObject
        return entries.filter { (version, pkg) ->
            val deps = pkg.jsonObject["dependencies"]?.jsonObject
            stable.matches(version) && family.all { deps?.get(it)?.jsonPrimitive?.content == version }
        }.keys.sortedWith(compareByDescending<String> { it.substringBefore('.').toInt() }
            .thenByDescending { it.substringAfter('.').substringBefore('.').toInt() }
            .thenByDescending { it.substringAfterLast('.').toInt() })
    }

    suspend fun dependencies(version: String): JsonObject = withContext(Dispatchers.IO) {
        require(stable.matches(version))
        val lock = app.assets.open("pi-update/package-lock.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject.getValue("packages").jsonObject
        }
        val packages = npm.resolve(mapOf(ROAM to version), lock)
        for (name in family) {
            val entry = packages.getValue("node_modules/$name").jsonObject
            check(entry.getValue("version").jsonPrimitive.content == version)
        }
        packages
    }
}
