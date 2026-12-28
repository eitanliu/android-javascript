package com.eitanliu.javascript.sample.editor

import android.content.res.Resources
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalResources
import com.eitanliu.javascript.SandboxConnectionException
import com.eitanliu.javascript.sample.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.launch

/** 任务随当前页面的协程作用域取消。再次点击运行只停止该页面的任务。 */
class ScriptExecution(
    private val scope: CoroutineScope,
    private val resources: Resources,
    private val gecko: Boolean,
) {
    private var task by mutableStateOf<Job?>(null)
    val running get() = task != null
    var output by mutableStateOf<String?>(null)
        private set
    var failed by mutableStateOf(false)
        private set

    fun reset() {
        output = null
        failed = false
    }

    fun fail(message: Int) {
        failed = true
        output = resources.getString(message)
    }

    fun run(onFailure: (Exception) -> Unit = {}, execute: suspend () -> String) {
        if (running) {
            task?.cancel()
            return
        }
        reset()
        task = scope.launch {
            try {
                output = execute()
            } catch (error: Exception) {
                onFailure(error)
                if (error is CancellationException && error !is TimeoutCancellationException) {
                    output = resources.getString(R.string.stopped)
                    throw error
                }
                failed = true
                output = when (error) {
                    is SandboxConnectionException -> resources.getString(
                        if (gecko) R.string.gecko_sandbox_unavailable else R.string.unavailable,
                    )
                    is TimeoutCancellationException -> resources.getString(R.string.timed_out)
                    else -> resources.getString(R.string.failure, error.message ?: error.javaClass.simpleName)
                }
            } finally {
                task = null
            }
        }.takeIf { it.isActive }
    }
}

@Composable
fun rememberScriptExecution(gecko: Boolean): ScriptExecution {
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current
    return remember(scope, resources, gecko) { ScriptExecution(scope, resources, gecko) }
}
