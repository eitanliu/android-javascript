package com.eitanliu.javascript.sample.workspace

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.PathText
import com.eitanliu.javascript.sample.component.SampleDialog
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

@Composable
fun WorkspaceButton(enabled: Boolean, modifier: Modifier = Modifier, onSelected: () -> Unit = {}) {
    var open by rememberSaveable { mutableStateOf(false) }
    OutlinedButton(
        onClick = { open = true },
        enabled = enabled,
        contentPadding = PaddingValues(horizontal = 4.dp, vertical = 8.dp),
        colors = ButtonDefaults.outlinedButtonColors().let { it.copy(disabledContentColor = it.contentColor) },
        border = ButtonDefaults.outlinedButtonBorder(enabled = true),
        modifier = modifier,
    ) {
        Text(stringResource(R.string.workspace))
    }
    if (open) WorkspacePicker(onSelected) { open = false }
}

@Composable
private fun WorkspacePicker(onSelected: () -> Unit, dismiss: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val current = remember { Workspace.selected(context) }
    val appRoot = remember { Workspace.appDirectory(context) }
    var folder by rememberSaveable { mutableStateOf<File?>(null) }
    var entries by remember { mutableStateOf(emptyList<File>()) }
    var failed by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    fun browse() {
        failed = !Workspace.canBrowse(context)
        if (!failed) {
            val roots = Workspace.roots(context)
            folder = current.takeIf { roots.any(it::startsWith) } ?: roots.singleOrNull() ?: File("/")
        }
    }
    val settings = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { browse() }
    val legacy = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { browse() }
    fun phone() {
        try {
            when {
                Workspace.canBrowse(context) -> browse()
                Build.VERSION.SDK_INT >= 30 -> {
                    val uri = Uri.fromParts("package", context.packageName, null)
                    try {
                        settings.launch(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, uri))
                    } catch (_: ActivityNotFoundException) {
                        settings.launch(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
                    }
                }
                else -> legacy.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            }
        } catch (_: ActivityNotFoundException) {
            failed = true
        } catch (_: SecurityException) {
            failed = true
        }
    }
    fun choose(file: File?) {
        if (saving) return
        saving = true
        scope.launch {
            try {
                Workspace.select(context, file ?: Workspace.demo(context))
                onSelected()
                dismiss()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                failed = true
            } finally {
                saving = false
            }
        }
    }
    LaunchedEffect(folder) {
        entries = emptyList()
        val dir = folder ?: return@LaunchedEffect
        val listing = withContext(Dispatchers.IO) {
            try {
                val roots = Workspace.roots(context)
                val inApp = dir.canonicalFile.startsWith(appRoot.canonicalFile)
                when {
                    inApp && dir == appRoot && !dir.isDirectory && !dir.mkdirs() -> null
                    !inApp && !Workspace.canBrowse(context) -> null
                    dir.path == "/" -> roots
                    !inApp && roots.none { dir.canonicalFile.startsWith(it.canonicalFile) } -> null
                    else -> dir.listFiles()?.filter { it.isDirectory }?.sortedBy { it.name.lowercase() }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
        }
        failed = listing == null
        entries = listing.orEmpty()
    }
    fun up() {
        val dir = folder ?: return
        val roots = Workspace.roots(context)
        failed = false
        folder = when {
            dir.path == "/" || dir == appRoot -> null
            dir !in roots -> dir.parentFile
            roots.size > 1 -> File("/")
            else -> null
        }
    }
    WorkspaceDialog(
        current, folder, entries, failed, saving,
        onPhone = ::phone,
        onApp = { folder = appRoot },
        onDemo = { choose(null) },
        onOpen = { folder = it },
        onParent = ::up,
        onSelect = ::choose,
        onDismiss = dismiss,
    )
}

@Composable
private fun WorkspaceDialog(
    current: File,
    folder: File?,
    entries: List<File>,
    failed: Boolean,
    saving: Boolean,
    onPhone: () -> Unit = {},
    onApp: () -> Unit = {},
    onDemo: () -> Unit = {},
    onOpen: (File) -> Unit = {},
    onParent: () -> Unit = {},
    onSelect: (File) -> Unit = {},
    onDismiss: () -> Unit = {},
) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    SampleDialog(
        onDismissRequest = if (folder == null) onDismiss else onParent,
        containerColor = colors.surface,
        title = { Text(stringResource(R.string.workspace)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                PathText((folder ?: current).path, style = type.bodyMedium)
                if (failed) Text(stringResource(R.string.workspace_unavailable), color = colors.error)
                if (folder == null) {
                    Text(stringResource(R.string.workspace_access), style = type.bodySmall, color = colors.onSurfaceVariant)
                    OutlinedButton(modifier = Modifier.fillMaxWidth(), enabled = !saving, onClick = onApp) {
                        Text(stringResource(R.string.workspace_private))
                    }
                    OutlinedButton(modifier = Modifier.fillMaxWidth(), enabled = !saving, onClick = onPhone) {
                        Text(stringResource(R.string.workspace_shared))
                    }
                    OutlinedButton(modifier = Modifier.fillMaxWidth(), enabled = !saving, onClick = onDemo) {
                        Text(stringResource(R.string.node_demo_project))
                    }
                } else {
                    TextButton(onClick = onParent) { Text(stringResource(R.string.workspace_parent)) }
                    LazyColumn(Modifier.fillMaxWidth().heightIn(max = 320.dp)) {
                        items(entries, key = { it.path }) { dir ->
                            TextButton(onClick = { onOpen(dir) }, modifier = Modifier.fillMaxWidth()) {
                                Text(if (folder.path == "/") dir.path else dir.name, Modifier.fillMaxWidth())
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            if (folder != null && folder.path != "/") {
                TextButton(enabled = !saving && !failed, onClick = { onSelect(folder) }) {
                    Text(stringResource(R.string.workspace_select))
                }
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.workspace_cancel)) } },
    )
}

@Preview
@Composable
private fun WorkspacePreview() {
    SampleTheme {
        val dir = File("/storage/emulated/0/Documents")
        WorkspaceDialog(dir, dir, listOf(File(dir, "JavaScript"), File(dir, "Notes")), false, false)
    }
}
