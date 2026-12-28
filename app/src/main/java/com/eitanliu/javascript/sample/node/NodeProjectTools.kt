package com.eitanliu.javascript.sample.node

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.console.ConsoleKind
import com.eitanliu.javascript.sample.workspace.WorkspaceButton

@Composable
fun NodeProjectTools(
    workspace: NodeWorkspace,
    enabled: Boolean,
    onConsole: (ConsoleKind) -> Unit,
    onDirectory: () -> Unit,
    onEntry: (String?) -> Unit,
    onAction: (NodeAction) -> Unit,
) {
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val buttonColors = ButtonDefaults.outlinedButtonColors().let { it.copy(disabledContentColor = it.contentColor) }
    val border = ButtonDefaults.outlinedButtonBorder(enabled = true)
    val toolPadding = PaddingValues(horizontal = 4.dp, vertical = 8.dp)
    val padding = PaddingValues(horizontal = 10.dp, vertical = 8.dp)
    val directory = workspace.directory
    var selecting by rememberSaveable(directory) { mutableStateOf(false) }
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        WorkspaceButton(enabled, modifier = Modifier.weight(1f), onSelected = onDirectory)
        ConsoleKind.entries.forEach { kind ->
            OutlinedButton(
                modifier = Modifier.weight(1f),
                enabled = enabled,
                colors = buttonColors,
                border = border,
                contentPadding = toolPadding,
                onClick = {
                    focus.clearFocus()
                    onConsole(kind)
                },
            ) { Text(stringResource(kind.title)) }
        }
    }
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        val label = stringResource(R.string.node_entry)
        OutlinedButton(
            modifier = Modifier.weight(1f).semantics { contentDescription = label },
            enabled = enabled && directory != null,
            colors = buttonColors,
            border = border,
            contentPadding = padding,
            onClick = {
                focus.clearFocus()
                selecting = true
            },
        ) {
            Text(
                workspace.entry ?: stringResource(R.string.node_editor),
                Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.StartEllipsis,
            )
            ExposedDropdownMenuDefaults.TrailingIcon(selecting)
        }
        OutlinedButton(
            enabled = enabled && directory != null,
            colors = buttonColors,
            border = border,
            contentPadding = padding,
            onClick = {
                focus.clearFocus()
                onAction(NodeAction.Install)
            },
        ) { Text(stringResource(R.string.node_install)) }
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        val project = workspace.project
        val hint = when {
            workspace.issue != null -> workspace.issue
            project != null -> stringResource(R.string.node_package_status, project.name ?: "package.json", project.dependencies.size)
            else -> stringResource(R.string.node_hint)
        }
        if (directory != null) {
            Text(directory.path, style = type.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.StartEllipsis)
        }
        Text(hint, style = type.bodyMedium, color = if (workspace.issue == null) colors.onSurfaceVariant else colors.error)
    }
    if (selecting && directory != null) {
        NodeEntryPicker(directory, workspace.entry, workspace.project?.entry, { selecting = false }) {
            selecting = false
            onEntry(it)
        }
    }
}
