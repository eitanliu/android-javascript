package com.eitanliu.javascript.sample

import androidx.activity.compose.setContent
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ActivityScenario
import com.eitanliu.javascript.sample.component.CodeEditor
import com.eitanliu.javascript.sample.component.resetCode
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.flow.first
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

class CodeEditorUiTest {
    // 两个长行应只有横向溢出，增加手动换行后才出现纵向滚动，恢复示例后光标回到开头。
    @Test
    fun scrollWithoutWrapping() {
        val source = "const sample = '" + "abc".repeat(100) + "'\nsample"
        val state = TextFieldState(source, TextRange.Zero)
        val horizontal = ScrollState(0)
        val vertical = ScrollState(0)
        val measured = CompletableFuture<Pair<Int, Int>>()
        val multiline = CompletableFuture<Int>()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    SampleTheme {
                        CodeEditor(state, "JavaScript", false, 2, 3, Modifier.width(220.dp), horizontal, vertical)
                        LaunchedEffect(Unit) {
                            measured.complete(snapshotFlow { horizontal.maxValue to vertical.maxValue }.first {
                                it.first != Int.MAX_VALUE && it.second != Int.MAX_VALUE
                            })
                            multiline.complete(snapshotFlow { vertical.maxValue }.first { it in 1 until Int.MAX_VALUE })
                        }
                    }
                }
            }
            val (width, height) = measured.get(10, TimeUnit.SECONDS)
            assertTrue(width > 0)
            assertEquals(0, height)
            scenario.onActivity { state.resetCode("line\n".repeat(8)) }
            assertTrue(multiline.get(10, TimeUnit.SECONDS) > 0)
            scenario.onActivity { state.resetCode(source) }
            assertEquals(source, state.text.toString())
            assertEquals(TextRange.Zero, state.selection)
        }
    }
}
