package com.eitanliu.javascript.sample.component

import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.LineBreak
import java.text.BreakIterator

@Composable
fun PathText(path: String, style: TextStyle) {
    // 允许长目录名在完整字符之间换行，辅助功能仍读取原路径。
    val display = remember(path) {
        val breaks = BreakIterator.getCharacterInstance().apply { setText(path) }
        buildString {
            var start = breaks.first()
            var end = breaks.next()
            while (end != BreakIterator.DONE) {
                if (start > 0) append('\u200B')
                append(path, start, end)
                start = end
                end = breaks.next()
            }
        }
    }
    Text(
        text = display,
        modifier = Modifier.clearAndSetSemantics { text = AnnotatedString(path) },
        style = style.copy(lineBreak = LineBreak.Simple),
    )
}
