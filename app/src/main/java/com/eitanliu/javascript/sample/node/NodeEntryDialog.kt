package com.eitanliu.javascript.sample.node

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.PathText
import com.eitanliu.javascript.sample.component.SampleDialog
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

private data class Entry(val file: File, val directory: Boolean)

@Composable
fun NodeEntryPicker(
    root: File,
    current: String?,
    main: String?,
    onDismiss: () -> Unit,
    onChoose: (String?) -> Unit,
) {
    var folder by rememberSaveable(root) { mutableStateOf(current?.let { root.resolve(it).parentFile } ?: root) }
    var files by remember(folder) { mutableStateOf<List<Entry>?>(null) }
    var failed by remember(folder) { mutableStateOf(false) }
    LaunchedEffect(folder) {
        val listing = withContext(Dispatchers.IO) {
            runCatching {
                check(folder.canonicalFile.startsWith(root))
                checkNotNull(folder.listFiles()).mapNotNull { item ->
                    when {
                        item.name == ".git" || !item.canonicalFile.startsWith(root) -> null
                        item.isDirectory -> Entry(item, true)
                        item.extension in NodePackage.extensions && item.isFile -> Entry(item, false)
                        else -> null
                    }
                }.sortedWith(compareBy({ !it.directory }, { it.file.name.lowercase() }))
            }
        }
        failed = listing.isFailure
        files = listing.getOrNull()
    }
    NodeEntryDialog(
        root, folder, files, failed, main,
        onDismiss = onDismiss,
        onOpen = { folder = it },
        onChoose = onChoose,
    )
}

@Composable
private fun NodeEntryDialog(
    root: File,
    folder: File,
    files: List<Entry>?,
    failed: Boolean,
    main: String?,
    onDismiss: () -> Unit = {},
    onOpen: (File) -> Unit = {},
    onChoose: (String?) -> Unit = {},
) {
    val type = MaterialTheme.typography
    val colors = MaterialTheme.colorScheme
    fun back() {
        if (folder == root) onDismiss() else folder.parentFile?.let(onOpen)
    }
    SampleDialog(
        onDismissRequest = ::back,
        containerColor = colors.surface,
        title = { Text(stringResource(R.string.node_entry)) },
        text = {
            Column {
                PathText(folder.path, style = type.bodySmall.copy(color = colors.onSurfaceVariant))
                TextButton(onClick = { onChoose(null) }, modifier = Modifier.fillMaxWidth()) {
                    Text(stringResource(R.string.node_editor), Modifier.fillMaxWidth())
                }
                if (main != null) {
                    TextButton(onClick = { onChoose(main) }, modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.fillMaxWidth()) {
                            Text(stringResource(R.string.node_project_default))
                            PathText(main, style = type.bodySmall.copy(color = colors.onSurfaceVariant))
                        }
                    }
                }
                if (folder != root) TextButton(onClick = ::back) { Text(stringResource(R.string.workspace_parent)) }
                when {
                    failed -> Text(stringResource(R.string.workspace_unavailable), color = colors.error)
                    files?.isEmpty() == true -> Text(stringResource(R.string.node_no_entries))
                    files != null -> LazyColumn(Modifier.fillMaxWidth().heightIn(max = 280.dp)) {
                        items(files, key = { it.file.path }) { (item, dir) ->
                            TextButton(
                                modifier = Modifier.fillMaxWidth(),
                                onClick = {
                                    if (dir) onOpen(item) else onChoose(item.relativeTo(root).invariantSeparatorsPath)
                                },
                            ) { Text(item.name + if (dir) "/" else "", Modifier.fillMaxWidth()) }
                        }
                    }
                }
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.workspace_cancel)) } },
        confirmButton = {},
    )
}

@Preview
@Composable
private fun NodeEntryPreview() {
    SampleTheme {
        val root = File("/storage/emulated/0/Documents/npm-demo")
        val entries = listOf(Entry(root.resolve("src"), true), Entry(root.resolve("index.js"), false))
        NodeEntryDialog(root, root, entries, false, "src/main.ts")
    }
}
