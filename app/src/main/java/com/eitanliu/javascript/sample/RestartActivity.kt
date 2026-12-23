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
import org.json.JSONArray
import java.io.File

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

        fun consume(context: Context): List<String>? {
            val state = state(context)
            if (!state.baseFile.exists()) return null
            return try {
                val saved = JSONArray(state.readFully().decodeToString())
                List(saved.length()) { saved.getString(it) }.takeIf { it.size == Example.entries.size + 1 }
            } catch (_: Exception) {
                null
            } finally {
                state.delete()
            }
        }

        fun launch(context: Context, example: Example, drafts: List<String>): Boolean {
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
                    out.write(JSONArray(listOf(example.name) + drafts).toString().encodeToByteArray())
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
