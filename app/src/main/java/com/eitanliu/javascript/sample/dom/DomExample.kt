package com.eitanliu.javascript.sample.dom

import android.content.Context
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.ActionIconButton
import com.eitanliu.javascript.sample.editor.EditorActions
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.ExampleHint
import com.eitanliu.javascript.sample.editor.ExampleLayout
import com.eitanliu.javascript.sample.editor.ExampleSpec
import com.eitanliu.javascript.sample.editor.ExecutionOutput
import com.eitanliu.javascript.sample.editor.ScriptField
import com.eitanliu.javascript.sample.theme.SampleTheme
import com.eitanliu.javascript.webview.PageEngine
import com.eitanliu.javascript.webview.WebPage

val domExample = ExampleSpec(
    R.string.dom,
    R.string.dom_hint,
    """
    const button =
      document.querySelector('button')
    button.click()
    button.textContent
    """.trimIndent(),
) {
    error("DOM requires a page")
}

const val WEB_SCRIPT = "document.title || location.href"

private fun Color.css(): String = "#" + toArgb().toUInt().toString(16).padStart(8, '0').takeLast(6)

suspend fun openExamplePage(context: Context, colors: ColorScheme, engine: PageEngine, url: String): WebPage {
    if (url.isNotBlank()) return WebPage.openUrl(context, url, engine = engine)
    val label = context.getString(R.string.counter)
    return WebPage.openWith(
        context,
        engine,
        html = """
            <!doctype html>
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              body {
                margin: 0;
                background: ${colors.primaryContainer.css()};
                display: grid;
                place-items: center;
                height: 100vh;
              }
              button {
                color: ${colors.onPrimary.css()};
                background: ${colors.primary.css()};
                border: 0;
                border-radius: 24px;
                padding: 12px 24px;
                font-size: 16px;
              }
            </style>
            <button>$label · 41</button>
            <script>
              const counter = document.querySelector('button')
              counter.onclick = () => counter.textContent = '$label · ' + (++window.count)
            </script>
        """.trimIndent(),
        documentStart = "window.count = 41",
    )
}

@Composable
fun DomPage(
    state: EditorState,
    pageUrl: String,
    onPageUrl: (String) -> Unit = {},
    page: WebPage? = null,
    canGoBack: Boolean = false,
    onPageBack: () -> Unit = {},
) {
    val website = pageUrl.isNotBlank()
    val shape = RoundedCornerShape(16.dp)
    val preview = remember { BringIntoViewRequester() }
    LaunchedEffect(state.output, state.running) {
        if (website && !state.running && page != null) preview.bringIntoView()
    }
    ExampleLayout(state) {
        ExampleHint(state.example)
        OutlinedTextField(
            value = pageUrl,
            onValueChange = onPageUrl,
            modifier = Modifier.fillMaxWidth(),
            readOnly = state.running,
            singleLine = true,
            label = { Text(stringResource(R.string.dom_url)) },
            placeholder = { Text(stringResource(R.string.dom_url_hint)) },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
            shape = shape,
        )
        key(website) {
            ScriptField(state, minLines = 4)
        }
        EditorActions(state)
        ExecutionOutput(state)
        if (page != null && !page.isClosed) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (website) {
                    ActionIconButton(
                        R.drawable.ic_arrow_back,
                        R.string.dom_back,
                        enabled = canGoBack && !state.running,
                        onClick = onPageBack,
                    )
                }
                Text(stringResource(R.string.page), style = MaterialTheme.typography.titleMedium)
            }
            key(page) {
                AndroidView(
                    factory = { page.view },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(if (website) 320.dp else 100.dp)
                        .clip(shape)
                        .bringIntoViewRequester(preview),
                )
            }
        }
    }
}

@Preview
@Composable
private fun DomPreview() {
    SampleTheme {
        DomPage(
            state = EditorState("159", Example.Dom, rememberTextFieldState(WEB_SCRIPT), output = "Example Domain"),
            pageUrl = "https://example.org/",
        )
    }
}
