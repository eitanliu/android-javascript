package com.eitanliu.javascript.sample.editor

import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.eitanliu.javascript.sample.dom.DomDraft

/** 只有内核重启需要收集所有标签的草稿。页面各自管理运行任务和输出。 */
class EditorNavigation(
    val version: String?,
    val gecko: Boolean,
    val pending: Boolean,
    val pageOnly: Boolean,
    val restored: Boolean,
    val initial: Example,
    val drafts: Map<Example, TextFieldState>,
    val dom: DomDraft,
    val onKernel: (Example) -> Unit,
    val kernelError: String?,
    val clearError: () -> Unit,
    val onSelect: (Example) -> Unit,
    val onDsh: () -> Unit,
) {
    fun editor(
        example: Example,
        code: TextFieldState = drafts.getValue(example),
        running: Boolean,
        output: String?,
        failed: Boolean,
        select: (Example) -> Unit = onSelect,
        onReset: () -> Unit,
        onRun: () -> Unit,
    ) = EditorState(
        version = version,
        example = example,
        code = code,
        gecko = gecko,
        pending = pending,
        running = running,
        output = kernelError ?: output,
        failed = kernelError != null || failed,
        onKernel = { onKernel(example) },
        onDsh = onDsh,
        onSelect = {
            clearError()
            select(it)
        },
        onReset = {
            clearError()
            onReset()
        },
        onRun = {
            clearError()
            onRun()
        },
    )
}

@Composable
inline fun <reified T : ViewModel> activityModel(): T {
    val activity = LocalActivity.current as ComponentActivity
    return remember(activity) { ViewModelProvider(activity)[T::class.java] }
}
