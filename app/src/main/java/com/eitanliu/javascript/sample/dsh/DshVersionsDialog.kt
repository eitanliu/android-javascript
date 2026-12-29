package com.eitanliu.javascript.sample.dsh

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.LinearProgressIndicator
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
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.SampleDialog
import com.eitanliu.javascript.sample.theme.SampleTheme

@Composable
fun DshVersionsDialog(
    state: DshVersionsState,
    onChoose: (String) -> Unit,
    onRefresh: () -> Unit,
    onApply: () -> Unit,
    onDismiss: () -> Unit,
) {
    val type = MaterialTheme.typography
    val colors = MaterialTheme.colorScheme
    SampleDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.dsh_versions)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(stringResource(R.string.dsh_version_note), style = type.bodyMedium)
                Column(Modifier.selectableGroup().padding(vertical = 8.dp)) {
                    for (version in state.choices) {
                        val checked = version == state.selected
                        val label = when (version) {
                            state.channel?.latest -> R.string.dsh_recommended
                            state.channel?.next -> R.string.dsh_preview
                            else -> R.string.dsh_local
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth().selectable(
                                selected = checked,
                                role = Role.RadioButton,
                                onClick = { onChoose(version) },
                            ).padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            RadioButton(selected = checked, onClick = null)
                            Column(Modifier.weight(1f)) {
                                Text(version, style = type.titleMedium)
                                Text(stringResource(label), style = type.bodySmall, color = colors.onSurfaceVariant)
                            }
                            if (version == state.current) {
                                Text(stringResource(R.string.dsh_current), style = type.labelLarge, color = colors.primary)
                            } else if (version in state.local && label != R.string.dsh_local) {
                                Text(stringResource(R.string.dsh_local), style = type.labelLarge, color = colors.onSurfaceVariant)
                            }
                        }
                    }
                }
                if (state.checking) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                } else {
                    if (state.offline) Text(stringResource(R.string.dsh_offline), color = colors.error, style = type.bodySmall)
                    TextButton(onClick = onRefresh) { Text(stringResource(R.string.dsh_refresh)) }
                }
            }
        },
        confirmButton = {
            val action = if (state.selected in state.local) R.string.dsh_switch else R.string.dsh_update
            TextButton(onClick = onApply, enabled = state.selected != null && state.selected != state.current) {
                Text(stringResource(action))
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.dsh_cancel)) } },
    )
}

@Preview
@Composable
private fun DshVersionsPreview() {
    SampleTheme {
        val state = DshVersionsState(
            current = "0.4.0-rc.1",
            selected = "0.4.0-rc.2",
            local = listOf("0.4.0-rc.1"),
            channel = DshChannel("0.4.0-rc.1", "0.4.0-rc.2"),
            checking = false,
        )
        DshVersionsDialog(state, {}, {}, {}, {})
    }
}
