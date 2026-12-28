package com.eitanliu.javascript.sample.sandbox

import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import com.eitanliu.javascript.sample.component.resetCode
import com.eitanliu.javascript.sample.editor.EditorNavigation
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.rememberScriptExecution
import com.eitanliu.javascript.sample.editor.runExample

@Composable
fun SandboxTab(navigation: EditorNavigation) {
    val context = LocalContext.current
    val execution = rememberScriptExecution(navigation.gecko)
    val draft = navigation.drafts.getValue(Example.Sandbox)
    SandboxPage(
        navigation.editor(
            example = Example.Sandbox,
            running = execution.running,
            output = execution.output,
            failed = execution.failed,
            onReset = {
                execution.reset()
                draft.resetCode(Example.Sandbox.code)
            },
            onRun = {
                execution.run { runExample(context, Example.Sandbox, draft.text.toString()) }
            },
        ),
    )
}
