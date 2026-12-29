package com.eitanliu.javascript.sample.dsh

import android.app.Application
import android.jsruntime.SandboxConnectionException
import android.widget.Toast
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.workspace.Workspace
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

data class DshVersionsState(
    val current: String?,
    val selected: String?,
    val local: List<String> = emptyList(),
    val channel: DshChannel? = null,
    val checking: Boolean = true,
    val offline: Boolean = false,
) {
    val choices get() = (listOfNotNull(channel?.latest, channel?.next, current) + local).distinct()
}

/** 配置变化保留安装任务和服务，退出页面取消请求并关闭监听。更新前先释放当前系统沙箱。 */
class DshViewModel(private val app: Application) : AndroidViewModel(app) {
    private val versions = DshVersions(app)
    private var task: Job? = null
    private var check: Job? = null
    private var requested: String? = null
    var visible by mutableStateOf(false)
        private set
    var version by mutableStateOf<String?>(null)
        private set
    var server by mutableStateOf<DshServer?>(null)
        private set
    var progress by mutableStateOf<DshProgress?>(null)
        private set
    var failure by mutableStateOf<String?>(null)
        private set
    var dialog by mutableStateOf<DshVersionsState?>(null)
        private set

    fun open() = start(null)

    fun retry() = start(requested)

    private fun start(target: String?) {
        close()
        val previous = task
        visible = true
        requested = target
        failure = null
        progress = DshProgress(DshStep.Start)
        task = viewModelScope.launch {
            try {
                previous?.join()
                progress = DshProgress(DshStep.Start)
                version = versions.current()?.version
                val report: (DshProgress) -> Unit = { value -> launch { progress = value } }
                val release = if (target == null) versions.prepare(report) else versions.activate(target, report)
                version = release.version
                progress = DshProgress(DshStep.Start)
                val work = Workspace.directory(app)
                server = DshServer.start(app, release, versions.state, work)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: SandboxConnectionException) {
                failure = app.getString(R.string.unavailable)
            } catch (_: Exception) {
                val step = progress?.step ?: DshStep.Start
                failure = app.getString(R.string.dsh_failure, app.getString(step.title))
            } finally {
                progress = null
            }
        }
    }

    fun checkVersions() {
        if (check?.isActive == true) return
        dialog = dialog?.copy(checking = true, offline = false) ?: DshVersionsState(version, version)
        check = viewModelScope.launch {
            try {
                val local = versions.local().map { it.version }
                dialog = dialog?.copy(local = local)
                val channel = versions.published()
                dialog = dialog?.let { state ->
                    val selection = state.selected?.takeIf { it in local || it == channel.next } ?: channel.latest
                    state.copy(channel = channel, selected = selection, checking = false)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                dialog = dialog?.copy(checking = false, offline = true)
            }
        }
    }

    fun choose(version: String) {
        dialog = dialog?.copy(selected = version)
    }

    fun applyVersion() {
        val selected = dialog?.selected ?: return
        if (selected != version) start(selected)
    }

    fun dismissVersions() {
        check?.cancel()
        dialog = null
    }

    fun close() {
        dismissVersions()
        if (visible) task?.cancel()
        val running = server
        server = null
        visible = false
        if (running != null) {
            task = viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
                try {
                    running.stop()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    Toast.makeText(app, R.string.dsh_close_failed, Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    override fun onCleared() {
        server?.close()
    }
}
