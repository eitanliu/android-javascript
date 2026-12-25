package com.eitanliu.javascript.sample

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.gecko.WebViewChannel
import com.eitanliu.javascript.sample.theme.SampleTheme

@Composable
fun KernelDialog(
    selected: Kernel,
    installed: String?,
    channels: List<WebViewChannel>,
    systemVersion: String?,
    activePackage: String?,
    onDismiss: () -> Unit,
    onSelect: (Kernel) -> Unit,
) {
    val type = MaterialTheme.typography
    val colors = MaterialTheme.colorScheme
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        title = { Text(stringResource(R.string.kernel_title)) },
        text = {
            Column(Modifier.selectableGroup().verticalScroll(rememberScrollState())) {
                KernelOption(
                    stringResource(R.string.kernel_system),
                    systemVersion?.let { stringResource(R.string.provider, it) }
                        ?: stringResource(R.string.kernel_system_note),
                    selected == Kernel.System,
                ) { onSelect(Kernel.System) }
                channels.forEach { channel ->
                    val option = Kernel.Channel(channel.packageName)
                    val label = if (channel.packageName == activePackage) R.string.kernel_active else R.string.kernel_channel
                    KernelOption(
                        channel.description,
                        stringResource(label, channel.version),
                        selected == option,
                    ) { onSelect(option) }
                }
                KernelOption(
                    stringResource(R.string.kernel_dom),
                    stringResource(R.string.kernel_dom_note),
                    selected == Kernel.Page,
                    installed != null,
                ) { onSelect(Kernel.Page) }
                KernelOption(
                    stringResource(R.string.kernel_process),
                    stringResource(R.string.kernel_process_note),
                    selected == Kernel.Process,
                    installed != null,
                ) { onSelect(Kernel.Process) }
                Text(
                    installed?.let { stringResource(R.string.kernel_gecko, it) }
                        ?: stringResource(R.string.kernel_missing),
                    modifier = Modifier.padding(top = 12.dp),
                    style = type.bodySmall,
                    color = colors.onSurfaceVariant,
                )
            }
        },
        confirmButton = {},
    )
}

@Composable
private fun KernelOption(title: String, hint: String, selected: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().selectable(
            selected = selected,
            enabled = enabled,
            role = Role.RadioButton,
            onClick = onClick,
        ).padding(vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = selected, enabled = enabled, onClick = null)
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                title,
                style = MaterialTheme.typography.titleSmall,
                color = if (enabled) colors.onSurface else colors.outline,
            )
            Text(
                hint,
                style = MaterialTheme.typography.bodySmall,
                color = if (enabled) colors.onSurfaceVariant else colors.outline,
            )
        }
    }
}

@Composable
fun RestartDialog(onLater: () -> Unit, onRestart: () -> Unit) {
    AlertDialog(
        onDismissRequest = onLater,
        containerColor = MaterialTheme.colorScheme.surface,
        title = { Text(stringResource(R.string.kernel_restart)) },
        text = { Text(stringResource(R.string.kernel_restart_note)) },
        dismissButton = {
            TextButton(onClick = onLater) { Text(stringResource(R.string.restart_later)) }
        },
        confirmButton = {
            TextButton(onClick = onRestart) { Text(stringResource(R.string.restart_now)) }
        },
    )
}

@Preview
@Composable
private fun KernelPreview() {
    SampleTheme {
        val channels = listOf(
            WebViewChannel("com.google.android.webview", "Google WebView", "159.0.8154.107"),
            WebViewChannel("com.google.android.webview.beta", "Google WebView Beta", "161.0.8219.7"),
        )
        KernelDialog(Kernel.System, "162.0.20261218144139", channels, channels.first().version, null, {}, {})
    }
}

@Preview
@Composable
private fun KernelUnavailablePreview() {
    SampleTheme {
        KernelDialog(Kernel.System, null, emptyList(), null, null, {}, {})
    }
}

@Preview
@Composable
private fun RestartPreview() {
    SampleTheme {
        RestartDialog({}, {})
    }
}
