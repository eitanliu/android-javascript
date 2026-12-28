package com.eitanliu.javascript.sample.pi

import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.resetCode
import com.eitanliu.javascript.sample.editor.EditorNavigation
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.activityModel
import com.eitanliu.javascript.sample.editor.rememberScriptExecution
import com.eitanliu.javascript.sample.editor.runExample
import com.eitanliu.javascript.sample.pi.roam.RoamPage
import com.eitanliu.javascript.sample.pi.roam.RoamViewModel
import com.eitanliu.javascript.sample.pi.update.PiVersionsDialog
import com.eitanliu.javascript.sample.pi.update.PiVersionsViewModel
import kotlinx.coroutines.launch
import java.io.File

// 草稿持续保存，切换标签不会打断写入。连接与会话只在应用首次打开时恢复。
@Composable
fun PiAiTab(navigation: EditorNavigation, active: Boolean) {
    val context = LocalContext.current.applicationContext
    val chat = activityModel<PiChatViewModel>()
    val roam = activityModel<RoamViewModel>()
    var example by rememberSaveable {
        mutableStateOf(navigation.initial.takeIf { it.tab == Example.PiAi } ?: Example.PiAi)
    }
    val piSettings = remember { PiSettings(context) }
    var draftError by remember { mutableStateOf<Example?>(null) }
    LaunchedEffect(chat) {
        chat.restore(piSettings) { failure ->
            Toast.makeText(context, failure.messageId, Toast.LENGTH_LONG).show()
        }
    }
    LaunchedEffect(roam.visible) {
        if (roam.visible) navigation.onSelect(Example.PiAi)
    }
    val directory = remember { File(context.noBackupFilesDir, "pi/drafts") }
    for (item in Example.piExamples) {
        val draft = navigation.drafts.getValue(item)
        LaunchedEffect(draft) {
            keepPiDraft(directory, item, draft, restore = !navigation.restored) {
                if (example == item) draftError = item
            }
        }
    }
    if (!active) return

    val versions = activityModel<PiVersionsViewModel>()
    val draft = navigation.drafts.getValue(example)
    val execution = rememberScriptExecution(navigation.gecko)
    var chatting by rememberSaveable { mutableStateOf(false) }
    var editingPi by remember { mutableStateOf(false) }

    LaunchedEffect(versions.revision) {
        if (versions.revision > 0) execution.reset()
    }
    LaunchedEffect(draftError) {
        if (draftError == example) execution.fail(R.string.pi_draft_error)
        draftError = null
    }
    val piReady = chat.ready && !chat.switching
    fun selectStorage(next: PiStorage) {
        if (!piReady || execution.running || chat.storage == next) return
        chat.viewModelScope.launch {
            try {
                chat.select(piSettings, next)
                if (chat.storage == next) {
                    if (roam.visible) roam.start(chat.files)
                    execution.reset()
                }
            } catch (failure: PiFailure) {
                Toast.makeText(context.applicationContext, failure.messageId, Toast.LENGTH_SHORT).show()
            }
        }
    }
    if (versions.visible) {
        PiVersionsDialog(versions.state, versions::choose, versions::refresh, versions::apply, versions::dismiss)
    }
    if (editingPi) {
        PiSettingsDialog(chat.connection, onDismiss = { editingPi = false }, roam = roam.visible) { next ->
            val previous = chat.connection
            chat.save(piSettings, next)
            if (roam.visible && !previous.sameAs(chat.connection)) roam.start(chat.files)
        }
    }
    if (roam.visible) {
        RoamPage(roam, chat.files, piReady, ::selectStorage, onSettings = { editingPi = true })
        return
    }
    if (chatting) {
        PiChatPage(
            state = if (example == Example.PiAi) chat.state else chat.durable,
            scope = chat.viewModelScope,
            storage = chat.storage,
            available = piReady,
            onStorage = ::selectStorage,
            onSettings = { editingPi = true },
            onBack = { chatting = false },
        )
        return
    }
    val editor = navigation.editor(
        example = example,
        running = execution.running,
        output = execution.output,
        failed = execution.failed,
        select = { next ->
            if (next.tab == Example.PiAi) {
                if (next != example) execution.reset()
                example = next
            } else navigation.onSelect(next)
        },
        onReset = {
            execution.reset()
            draft.resetCode(example.code)
        },
        onRun = {
            execution.run { runExample(context, example, draft.text.toString(), files = chat.files) }
        },
    )
    PiAiPage(
        state = editor,
        piReady = piReady,
        piStorage = chat.storage,
        onStorage = ::selectStorage,
        onPiSettings = { editingPi = true },
        onVersions = versions::open,
        onRoam = { roam.start(chat.files) },
        onChat = {
            if (example == Example.CodeMode) chat.durable.useTool = true
            chatting = true
        },
    )
}
