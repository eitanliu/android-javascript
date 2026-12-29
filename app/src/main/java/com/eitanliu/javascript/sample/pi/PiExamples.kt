package com.eitanliu.javascript.sample.pi

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.editor.Example

@Composable
fun PiExamples(
    example: Example,
    enabled: Boolean,
    modifier: Modifier,
    onRoam: () -> Unit,
    onVersions: () -> Unit,
    onSelect: (Example) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    fun label(item: Example) = if (item == Example.PiAi) R.string.pi_lookup else item.title
    Box(modifier) {
        OutlinedButton(
            modifier = Modifier.fillMaxWidth(),
            enabled = enabled,
            colors = ButtonDefaults.outlinedButtonColors().let { it.copy(disabledContentColor = it.contentColor) },
            border = ButtonDefaults.outlinedButtonBorder(enabled = true),
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
            onClick = { expanded = true },
        ) {
            Text(stringResource(label(example)), Modifier.weight(1f), maxLines = 1)
            ExposedDropdownMenuDefaults.TrailingIcon(expanded)
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            Example.piExamples.forEach { item ->
                DropdownMenuItem(
                    text = {
                        val colors = MaterialTheme.colorScheme
                        Text(stringResource(label(item)), color = if (item == example) colors.primary else colors.onSurface)
                    },
                    onClick = {
                        expanded = false
                        onSelect(item)
                    },
                )
            }
            DropdownMenuItem(
                text = { Text(stringResource(R.string.pi_roam)) },
                onClick = {
                    expanded = false
                    onRoam()
                },
            )
            HorizontalDivider(Modifier.padding(vertical = 8.dp))
            DropdownMenuItem(
                text = { Text(stringResource(R.string.pi_versions)) },
                onClick = {
                    expanded = false
                    onVersions()
                },
            )
        }
    }
}
