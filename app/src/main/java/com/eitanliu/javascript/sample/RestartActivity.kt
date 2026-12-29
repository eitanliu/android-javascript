package com.eitanliu.javascript.sample

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Process
import android.os.RemoteException
import android.util.AtomicFile
import com.eitanliu.javascript.sample.dom.WEB_SCRIPT
import com.eitanliu.javascript.sample.editor.Example
import org.json.JSONArray
import java.io.File

class EditorDrafts(
    val example: Example,
    val scripts: List<String>,
    val pageUrl: String,
    val webScript: String,
)

/** 仅在用户确认后启动。由旧进程自行退出，独立进程等到 Binder 断开后再拉起新主界面。 */
class RestartActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private var started = false

    override fun onResume() {
        super.onResume()
        if (started) return
        started = true
        val owner = intent.extras?.getBinder(OWNER) ?: return finish()
        fun restart(attempt: Int) {
            if (isFinishing || isDestroyed) return
            when {
                !owner.pingBinder() -> {
                    startActivity(Intent.makeRestartActivityTask(ComponentName(this, MainActivity::class.java)))
                    finish()
                }
                attempt >= 100 -> {
                    state(this).delete()
                    finish()
                }
                else -> handler.postDelayed({ restart(attempt + 1) }, 50)
            }
        }
        try {
            Messenger(owner).send(Message.obtain())
        } catch (_: RemoteException) {
            // 原进程可能已经退出。
        }
        restart(0)
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    companion object {
        private const val OWNER = "owner"

        private fun state(context: Context) = AtomicFile(File(context.noBackupFilesDir, "editor-restart"))

        fun consume(context: Context): EditorDrafts? {
            val state = state(context)
            if (!state.baseFile.exists()) return null
            return try {
                val saved = JSONArray(state.readFully().decodeToString())
                val size = Example.entries.size
                EditorDrafts(
                    Example.valueOf(saved.getString(0)),
                    List(size) { saved.getString(it + 1) },
                    saved.optString(size + 1),
                    saved.optString(size + 2, WEB_SCRIPT),
                )
            } catch (_: Exception) {
                null
            } finally {
                state.delete()
            }
        }

        fun launch(context: Context, drafts: EditorDrafts): Boolean {
            val state = state(context)
            val owner = Messenger(
                Handler(Looper.getMainLooper()) {
                    Process.killProcess(Process.myPid())
                    true
                },
            )
            return try {
                val out = state.startWrite()
                try {
                    val saved = JSONArray(listOf(drafts.example.name) + drafts.scripts)
                    saved.put(drafts.pageUrl).put(drafts.webScript)
                    out.write(saved.toString().encodeToByteArray())
                    state.finishWrite(out)
                } catch (error: Exception) {
                    state.failWrite(out)
                    throw error
                }
                val intent = Intent(context, RestartActivity::class.java)
                    .putExtras(Bundle().apply { putBinder(OWNER, owner.binder) })
                context.startActivity(intent)
                true
            } catch (_: Exception) {
                state.delete()
                false
            }
        }
    }
}
