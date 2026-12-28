package com.eitanliu.javascript.sample.node

import android.app.Application
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.SandboxConnectionException
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.workspace.Workspace
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

data class NodeWorkspace(
    val directory: File? = null,
    val project: NodePackage? = null,
    val entry: String? = null,
    val issue: String? = null,
)

enum class NodeAction { Install, Compile, Run }

/** 编辑器草稿与项目文件预览分开持有。切换目录只改变当前项目，不写回或重置草稿。 */
class NodeExampleViewModel(private val app: Application) : AndroidViewModel(app) {
    var workspace by mutableStateOf(NodeWorkspace())
        private set
    var preview by mutableStateOf<TextFieldState?>(null)
        private set
    var progress by mutableStateOf<String?>(null)
        private set
    var output by mutableStateOf<String?>(null)
        private set
    var failed by mutableStateOf(false)
        private set
    private var loading: Job? = null
    private var task: Job? = null

    fun resetResult() {
        output = null
        failed = false
    }

    fun open(auto: Boolean = false) {
        if (task != null) return
        loading?.cancel()
        loading = viewModelScope.launch {
            try {
                val directory = Workspace.directory(app)
                val detected = withContext(Dispatchers.IO) {
                    val manifest = directory.resolve("package.json")
                    val config = if (manifest.isFile) runCatching { NodePackage.read(directory) } else null
                    val issue = if (config?.isFailure == true) app.getString(R.string.node_package_error) else null
                    NodeWorkspace(directory, config?.getOrNull(), issue = issue)
                }
                val changed = auto || workspace.directory != directory
                val entry = if (changed) detected.project?.entry else workspace.entry
                if (changed) resetResult()
                previewFile(entry, detected)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                workspace = NodeWorkspace(issue = error.message ?: app.getString(R.string.workspace_unavailable))
                preview = null
            }
        }
    }

    fun select(entry: String?) {
        if (task != null) return
        loading?.cancel()
        resetResult()
        loading = viewModelScope.launch { previewFile(entry) }
    }

    private suspend fun previewFile(entry: String?, target: NodeWorkspace = workspace) {
        val directory = target.directory
        val source = if (entry != null && directory != null) withContext(Dispatchers.IO) {
            runCatching { directory.projectFile(entry).readText() }.getOrNull()
        } else null
        if (entry != null && source == null) {
            output = app.getString(R.string.node_entry_missing, entry)
            failed = true
        }
        preview = source?.let { TextFieldState(it) }
        workspace = target.copy(entry = entry.takeIf { source != null })
    }

    fun stop() {
        task?.cancel()
    }

    fun start(action: NodeAction, code: String) {
        if (task != null) return
        resetResult()
        progress = app.getString(
            when (action) {
                NodeAction.Install -> R.string.node_resolving
                NodeAction.Compile -> R.string.node_building
                NodeAction.Run -> R.string.running
            },
        )
        task = viewModelScope.launch {
            try {
                loading?.join()
                val directory = Workspace.directory(app)
                check(directory == workspace.directory) { app.getString(R.string.workspace_unavailable) }
                output = when (action) {
                    NodeAction.Install -> {
                        check(withContext(Dispatchers.IO) { directory.resolve("package.json").isFile }) {
                            app.getString(R.string.node_package_missing)
                        }
                        val result = ProjectInstaller(app).install(directory) { done, total ->
                            launch { progress = app.getString(R.string.node_install_progress, done, total) }
                        }
                        if (result.installed + result.reused == 0) app.getString(R.string.node_no_dependencies)
                        else app.getString(R.string.node_install_done, result.installed, result.reused)
                    }
                    NodeAction.Compile, NodeAction.Run -> {
                        val compile = action == NodeAction.Compile
                        NodeRunner(app).run(directory, workspace.entry, code, compile) {
                            if (compile) launch { progress = app.getString(R.string.running) }
                        }
                    }
                }
            } catch (cancelled: CancellationException) {
                output = app.getString(R.string.stopped)
                throw cancelled
            } catch (error: Exception) {
                failed = true
                output = if (error is SandboxConnectionException) app.getString(R.string.unavailable)
                else app.getString(R.string.failure, error.message ?: error.javaClass.simpleName)
            } finally {
                progress = null
                task = null
            }
        }.takeIf { it.isActive }
    }
}
