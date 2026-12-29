package com.eitanliu.javascript.sample.pi

import android.util.AtomicFile
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.snapshotFlow
import com.eitanliu.javascript.sample.component.resetCode
import com.eitanliu.javascript.sample.editor.Example
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException

/** 各示例单独保存用户改动。恢复内置示例后移除草稿，升级时可直接使用新的默认脚本。 */
suspend fun keepPiDraft(
    directory: File,
    item: Example,
    state: TextFieldState,
    restore: Boolean,
    onFailure: () -> Unit,
) {
    val file = AtomicFile(directory.resolve(item.name + ".js"))
    var saved = try {
        withContext(Dispatchers.IO) {
            if (file.baseFile.isFile) file.readFully().decodeToString() else item.code
        }
    } catch (_: IOException) {
        onFailure()
        return
    }
    if (restore && saved != item.code && state.text.toString() == item.code) state.resetCode(saved)
    snapshotFlow { state.text.toString() }.conflate().collect { code ->
        if (code == saved) return@collect
        try {
            withContext(Dispatchers.IO) {
                if (code == item.code) file.delete() else file.writeText(code)
            }
            saved = code
        } catch (_: IOException) {
            onFailure()
        }
    }
}
