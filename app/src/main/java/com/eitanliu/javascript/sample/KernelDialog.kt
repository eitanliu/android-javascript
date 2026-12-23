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
import com.eitanliu.javascript.sample.theme.SampleTheme

@Composable
fun KernelDialog(
    selected: Kernel,
    installed: String?,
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
                Kernel.entries.forEach { option ->
                    val (title, hint) = when (option) {
                        Kernel.System -> R.string.kernel_system to R.string.kernel_system_note
                        Kernel.Page -> R.string.kernel_dom to R.string.kernel_dom_note
                        Kernel.Process -> R.string.kernel_process to R.string.kernel_process_note
                    }
                    val enabled = option == Kernel.System || installed != null
                    Row(
                        Modifier.fillMaxWidth().selectable(
                            selected = selected == option,
                            enabled = enabled,
                            role = Role.RadioButton,
                            onClick = { onSelect(option) },
                        ).padding(vertical = 12.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(selected = selected == option, enabled = enabled, onClick = null)
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                stringResource(title),
                                style = type.titleSmall,
                                color = if (enabled) colors.onSurface else colors.outline,
                            )
                            Text(
                                stringResource(hint),
                                style = type.bodySmall,
                                color = if (enabled) colors.onSurfaceVariant else colors.outline,
                            )
                        }
                    }
                }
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
        KernelDialog(Kernel.System, "162.0.20261218144139", {}, {})
    }
}

@Preview
@Composable
private fun KernelUnavailablePreview() {
    SampleTheme {
        KernelDialog(Kernel.System, null, {}, {})
    }
}

@Preview
@Composable
private fun RestartPreview() {
    SampleTheme {
        RestartDialog({}, {})
    }
}
