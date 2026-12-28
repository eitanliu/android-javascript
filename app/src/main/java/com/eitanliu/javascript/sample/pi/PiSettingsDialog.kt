package com.eitanliu.javascript.sample.pi

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.ActionIconButton
import com.eitanliu.javascript.sample.component.SampleDialog
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
fun PiSettingsDialog(
    initial: PiConnection,
    onDismiss: () -> Unit,
    roam: Boolean = false,
    onApply: suspend (PiConnection?) -> Unit,
) {
    val context = LocalContext.current
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    var url by remember { mutableStateOf(initial.baseUrl) }
    val key = remember { TextFieldState(initial.apiKey) }
    var model by remember { mutableStateOf(initial.model) }
    var protocol by remember { mutableStateOf(initial.protocol) }
    var protocols by remember { mutableStateOf(false) }
    var names by remember { mutableStateOf(emptyList<String>()) }
    var loading by remember { mutableStateOf(false) }
    var importing by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    val busy = loading || importing || saving
    fun connection() = PiConnection(url.trim().trimEnd('/'), key.text.toString().trim(), model.trim(), protocol)
    fun apply(next: PiConnection?) {
        if (busy) return
        saving = true
        scope.launch {
            try {
                next?.network()
                onApply(next)
                onDismiss()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = resources.piMessage(error)
            } finally {
                saving = false
            }
        }
    }

    fun models() {
        focus.clearFocus()
        failure = null
        scope.launch {
            loading = true
            try {
                names = PiClient(context).models(connection())
                if (names.isEmpty()) failure = resources.getString(R.string.pi_invalid_models)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                failure = resources.piMessage(error)
            } finally {
                loading = false
            }
        }
    }
    SampleDialog(
        onDismissRequest = { if (!saving) onDismiss() },
        containerColor = colors.surface,
        title = { Text(stringResource(R.string.pi_settings)) },
        text = {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (roam) Text(stringResource(R.string.pi_restart_roam), style = type.bodySmall)
                Text(stringResource(R.string.pi_protocol), style = type.labelLarge)
                Box {
                    OutlinedButton(
                        onClick = { protocols = true },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(stringResource(protocol.title), Modifier.weight(1f))
                        ExposedDropdownMenuDefaults.TrailingIcon(expanded = protocols)
                    }
                    DropdownMenu(expanded = protocols, onDismissRequest = { protocols = false }) {
                        PiProtocol.entries.forEach { item ->
                            DropdownMenuItem(text = { Text(stringResource(item.title)) }, onClick = {
                                protocol = item
                                protocols = false
                                failure = null
                            })
                        }
                    }
                }
                OutlinedTextField(
                    value = url,
                    onValueChange = {
                        val old = connection().origin()
                        url = it
                        if (old != null && old != connection().origin()) key.clearText()
                        failure = null
                    },
                    label = { Text(stringResource(R.string.pi_base_url)) },
                    placeholder = { Text(stringResource(R.string.pi_url_hint)) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                    enabled = !busy,
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedSecureTextField(
                    state = key,
                    label = { Text(stringResource(R.string.pi_key)) },
                    textObfuscationMode = TextObfuscationMode.Hidden,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (url.startsWith("http:", ignoreCase = true)) {
                    Text(stringResource(R.string.pi_cleartext), style = type.bodySmall, color = colors.error)
                }
                Box {
                    OutlinedTextField(
                        value = model,
                        onValueChange = {
                            model = it
                            failure = null
                        },
                        label = { Text(stringResource(R.string.pi_model)) },
                        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
                        enabled = !busy,
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        trailingIcon = {
                            if (loading) {
                                val label = stringResource(R.string.pi_loading)
                                CircularProgressIndicator(
                                    modifier = Modifier.size(22.dp).semantics { contentDescription = label },
                                    strokeWidth = 2.dp,
                                )
                            } else {
                                ActionIconButton(
                                    R.drawable.ic_refresh,
                                    R.string.pi_models,
                                    enabled = !busy && url.isNotBlank(),
                                    onClick = ::models,
                                )
                            }
                        },
                    )
                    DropdownMenu(
                        expanded = names.isNotEmpty(),
                        onDismissRequest = { names = emptyList() },
                        modifier = Modifier.heightIn(max = 320.dp),
                    ) {
                        names.forEach { name ->
                            DropdownMenuItem(text = { Text(name) }, onClick = {
                                model = name
                                names = emptyList()
                            })
                        }
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    if (initial.model.isNotBlank()) {
                        TextButton(enabled = !busy, onClick = { apply(null) }) {
                            Text(stringResource(R.string.pi_clear), color = colors.error)
                        }
                    }
                    piImporter?.let { read ->
                        TextButton(enabled = !busy, onClick = {
                            focus.clearFocus()
                            failure = null
                            scope.launch {
                                importing = true
                                try {
                                    val loaded = read(context)
                                    url = loaded.baseUrl
                                    key.setTextAndPlaceCursorAtEnd(loaded.apiKey)
                                    model = loaded.model
                                    protocol = loaded.protocol
                                } catch (error: CancellationException) {
                                    throw error
                                } catch (_: Exception) {
                                    failure = resources.getString(R.string.pi_import_failed)
                                } finally {
                                    importing = false
                                }
                            }
                        }) { Text(stringResource(if (importing) R.string.pi_importing else R.string.pi_import)) }
                    }
                }
                failure?.let { Text(it, color = colors.error, style = type.bodySmall) }
            }
        },
        dismissButton = {
            TextButton(enabled = !saving, onClick = onDismiss) { Text(stringResource(R.string.pi_cancel)) }
        },
        confirmButton = {
            TextButton(enabled = !busy, onClick = {
                val value = connection()
                when {
                    value.origin() == null -> failure = resources.getString(R.string.pi_invalid_url)
                    value.model.isBlank() -> failure = resources.getString(R.string.pi_model_required)
                    else -> apply(value)
                }
            }) { Text(stringResource(R.string.pi_apply)) }
        },
    )
}

@Preview
@Composable
private fun PiSettingsPreview() {
    SampleTheme {
        PiSettingsDialog(PiConnection("https://api.example.com/v1", model = "gpt-4o-mini"), {}) {}
    }
}
