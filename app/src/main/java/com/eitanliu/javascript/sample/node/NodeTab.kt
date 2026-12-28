package com.eitanliu.javascript.sample.node

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import com.eitanliu.javascript.sample.component.resetCode
import com.eitanliu.javascript.sample.console.ConsolePage
import com.eitanliu.javascript.sample.console.ConsoleViewModel
import com.eitanliu.javascript.sample.editor.EditorNavigation
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.activityModel

@Composable
fun NodeTab(navigation: EditorNavigation) {
    val node = activityModel<NodeExampleViewModel>()
    val console = activityModel<ConsoleViewModel>()
    val draft = navigation.drafts.getValue(Example.Node)
    LaunchedEffect(console.state) {
        if (console.state == null) node.open()
    }
    console.state?.let { screen ->
        key(screen) {
            ConsolePage(
                screen,
                onBack = console::close,
                onRestart = { console.start(screen.kind) },
                onSend = console::send,
                onInterrupt = console::interrupt,
                onEnd = console::end,
            )
        }
        return
    }

    fun nodeAction(action: NodeAction) {
        val code = if (node.workspace.entry == null) draft.text.toString() else ""
        node.start(action, code)
    }
    val editor = navigation.editor(
        example = Example.Node,
        code = node.preview ?: draft,
        running = node.progress != null,
        output = node.output,
        failed = node.failed,
        select = {
            node.resetResult()
            navigation.onSelect(it)
        },
        onReset = {
            node.resetResult()
            if (node.workspace.entry != null) node.select(null)
            else draft.resetCode(Example.Node.code)
        },
        onRun = {
            if (node.progress != null) node.stop() else nodeAction(NodeAction.Run)
        },
    )
    NodePage(
        state = editor,
        onConsole = console::start,
        node = node.workspace,
        onDirectory = { node.open(auto = true) },
        onEntry = node::select,
        onNodeAction = ::nodeAction,
        progress = node.progress,
    )
}
