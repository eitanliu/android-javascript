package com.eitanliu.javascript.sample.kernel

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.SampleDialog
import com.eitanliu.javascript.sample.theme.SampleTheme

@Composable
fun RestartDialog(onLater: () -> Unit, onRestart: () -> Unit) {
    SampleDialog(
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
private fun RestartPreview() {
    SampleTheme {
        RestartDialog({}, {})
    }
}
