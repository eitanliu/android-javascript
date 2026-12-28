package com.eitanliu.javascript.sample.workspace

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.jsruntime.storage.FileAccess
import android.os.Build
import android.os.Environment
import android.os.storage.StorageManager
import androidx.core.content.edit
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.node.projectFile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.nio.file.Files

/** 使用工作目录的示例共用所选路径。打开时重新检查真实路径和授权，失效时由用户重新选择。 */
object Workspace {
    private const val KEY = "directory"
    private fun settings(context: Context) = context.getSharedPreferences("workspace", Context.MODE_PRIVATE)
    fun appDirectory(context: Context) = File(context.filesDir, "terminal")
    fun selected(context: Context) = settings(context).getString(KEY, null)?.let(::File) ?: appDirectory(context)

    fun canBrowse(context: Context) = if (Build.VERSION.SDK_INT >= 30) {
        Environment.isExternalStorageManager()
    } else {
        context.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
    }

    fun roots(context: Context): List<File> = if (Build.VERSION.SDK_INT >= 30) {
        context.getSystemService(StorageManager::class.java).storageVolumes.mapNotNull { it.directory }
    } else {
        listOf(Environment.getExternalStorageDirectory())
    }

    private fun checked(context: Context, folder: File): File {
        val dir = folder.canonicalFile
        val app = appDirectory(context).canonicalFile
        if (dir == app) {
            check(dir.isDirectory || dir.mkdirs()) { context.getString(R.string.workspace_unavailable) }
        } else if (!dir.startsWith(app)) {
            check(canBrowse(context) && roots(context).any { dir.startsWith(it.canonicalFile) }) {
                context.getString(R.string.workspace_unavailable)
            }
        }
        check(dir.isDirectory && dir.canRead() && dir.canWrite()) { context.getString(R.string.workspace_unavailable) }
        return dir
    }

    suspend fun select(context: Context, folder: File) = withContext(Dispatchers.IO) {
        val dir = checked(context, folder)
        val path = dir.path.takeUnless { dir == appDirectory(context).canonicalFile }
        settings(context).edit { putString(KEY, path) }
    }

    suspend fun directory(context: Context) = withContext(Dispatchers.IO) { checked(context, selected(context)) }

    /** 第一次选择时创建真实项目。再次打开保留用户对清单和源码的修改。 */
    suspend fun demo(context: Context): File = withContext(Dispatchers.IO) {
        val root = checked(context, appDirectory(context))
        val project = root.projectFile("npm-demo")
        if (!project.exists()) {
            val stage = Files.createTempDirectory(root.toPath(), ".demo-").toFile()
            try {
                for (name in listOf("package.json", "src/main.ts")) {
                    val file = stage.resolve(name)
                    file.parentFile?.mkdirs()
                    context.assets.open("npm-demo/$name").use { input ->
                        file.outputStream().use { input.copyTo(it) }
                    }
                }
                check(stage.renameTo(project))
            } finally {
                stage.deleteRecursively()
            }
        }
        checked(context, project)
    }

    suspend fun access(context: Context) = FileAccess(directory(context), writable = true, exposeRealPaths = true)
}
