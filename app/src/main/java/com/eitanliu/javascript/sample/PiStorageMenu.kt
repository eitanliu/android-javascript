package com.eitanliu.javascript.sample

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

private val PiStorage.title get() = if (this == PiStorage.Disk) R.string.pi_disk else R.string.pi_memory

@Composable
fun PiStorageMenu(
    storage: PiStorage,
    enabled: Boolean,
    roam: Boolean = false,
    onSelect: (PiStorage) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val label = stringResource(R.string.pi_storage)
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    Box {
        TextButton(
            enabled = enabled,
            modifier = Modifier.semantics { contentDescription = label },
            colors = ButtonDefaults.textButtonColors().let { it.copy(disabledContentColor = it.contentColor) },
            onClick = { expanded = true },
        ) {
            Text(stringResource(storage.title))
            ExposedDropdownMenuDefaults.TrailingIcon(expanded)
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }, modifier = Modifier.widthIn(max = 264.dp)) {
            PiStorage.entries.forEach { item ->
                DropdownMenuItem(
                    leadingIcon = { RadioButton(selected = storage == item, onClick = null) },
                    text = {
                        Column {
                            Text(stringResource(item.title))
                            Text(
                                stringResource(if (item == PiStorage.Disk) R.string.pi_disk_hint else R.string.pi_memory_hint),
                                style = type.bodySmall,
                                color = colors.onSurfaceVariant,
                            )
                        }
                    },
                    onClick = {
                        expanded = false
                        if (enabled && storage != item) onSelect(item)
                    },
                )
            }
            Text(
                stringResource(if (roam) R.string.pi_storage_roam_note else R.string.pi_storage_note),
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                style = type.bodySmall,
                color = colors.onSurfaceVariant,
            )
        }
    }
}
