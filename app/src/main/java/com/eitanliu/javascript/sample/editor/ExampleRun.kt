package com.eitanliu.javascript.sample.editor

import android.content.Context
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.storage.NodeStorage
import java.io.File

class ExampleSpec(
    val title: Int,
    val hint: Int,
    val code: String,
    val run: suspend ExampleRun.() -> String,
)

class ExampleRun(
    val context: Context,
    val code: String,
    val directory: File,
    val files: NodeStorage,
) {
    suspend fun execute(options: SessionOptions, source: String = code) =
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session -> session.execute(source) }
        }
}

suspend fun runExample(
    context: Context,
    example: Example,
    code: String,
    storage: File = File(context.noBackupFilesDir, "pi/examples"),
    files: NodeStorage = NodeStorage.Disk,
): String = example.spec.run(ExampleRun(context, code, storage.resolve(example.name), files))
