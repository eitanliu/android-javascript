package com.eitanliu.javascript.sample.component

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.dp

fun TextFieldState.resetCode(source: String) = edit {
    replace(0, length, source)
    selection = TextRange.Zero
}

/** 文字单独横向滚动，行号与输入区共享同一份排版和纵向滚动位置。 */
@Composable
fun CodeEditor(
    state: TextFieldState,
    label: String,
    readOnly: Boolean,
    minLines: Int,
    maxLines: Int,
    modifier: Modifier = Modifier,
    horizontal: ScrollState = rememberScrollState(),
    vertical: ScrollState = rememberScrollState(),
) {
    val colors = MaterialTheme.colorScheme
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val style = MaterialTheme.typography.bodyMedium.copy(
        fontFamily = FontFamily.Monospace,
        textDirection = TextDirection.Ltr,
        color = colors.onSurface,
    )
    val numbers = style.copy(color = colors.onSurfaceVariant, fontSize = MaterialTheme.typography.bodySmall.fontSize)
    val measurer = rememberTextMeasurer()
    var layout by remember { mutableStateOf<(() -> TextLayoutResult?)?>(null) }
    val digits = (layout?.invoke()?.lineCount ?: 1).toString().length.coerceAtLeast(2)
    val gutter = with(LocalDensity.current) { measurer.measure("0".repeat(digits), numbers).size.width.toDp() + 20.dp }
    Box(modifier.fillMaxWidth()) {
        BoxWithConstraints(
            Modifier.fillMaxWidth()
                .padding(top = 8.dp)
                .border(
                    if (focused) 2.dp else 1.dp,
                    if (focused) colors.primary else colors.outline,
                    RoundedCornerShape(16.dp),
                )
                .padding(top = 16.dp, bottom = 12.dp, end = 10.dp)
                .clipToBounds()
                .drawBehind {
                    val text = layout?.invoke() ?: return@drawBehind
                    val top = vertical.value.toFloat()
                    val first = text.getLineForVerticalPosition(top)
                    val last = text.getLineForVerticalPosition(top + size.height)
                    for (line in first..last) {
                        val number = measurer.measure((line + 1).toString(), numbers)
                        val x = gutter.toPx() - 10.dp.toPx() - number.size.width
                        val y = text.getLineBaseline(line) - number.firstBaseline - top
                        drawText(number, topLeft = Offset(x, y))
                    }
                }
                .padding(start = gutter),
        ) {
            BasicTextField(
                state = state,
                modifier = Modifier
                    .horizontalScroll(horizontal)
                    .widthIn(min = maxWidth)
                    .semantics { contentDescription = label }
                    .onPreviewKeyEvent { event ->
                        if (readOnly || event.key != Key.Tab || event.isShiftPressed) return@onPreviewKeyEvent false
                        if (event.type == KeyEventType.KeyDown) {
                            state.edit {
                                val start = selection.min
                                replace(start, selection.max, "  ")
                                selection = TextRange(start + 2)
                            }
                        }
                        true
                    },
                readOnly = readOnly,
                interactionSource = interaction,
                textStyle = style,
                cursorBrush = SolidColor(colors.primary),
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
                lineLimits = TextFieldLineLimits.MultiLine(minLines, maxLines),
                scrollState = vertical,
                onTextLayout = { layout = it },
            )
        }
        Text(
            label,
            modifier = Modifier.padding(start = 12.dp).background(colors.surface).padding(horizontal = 4.dp),
            style = MaterialTheme.typography.bodySmall,
            color = if (focused) colors.primary else colors.onSurfaceVariant,
        )
    }
}
