package com.eitanliu.javascript.sample

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import com.eitanliu.javascript.gecko.GeckoProvider
import com.eitanliu.javascript.sample.dom.DomTab
import com.eitanliu.javascript.sample.dsh.DshPage
import com.eitanliu.javascript.sample.dsh.DshViewModel
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.activityModel
import com.eitanliu.javascript.sample.kernel.KernelHost
import com.eitanliu.javascript.sample.node.NodeTab
import com.eitanliu.javascript.sample.pi.PiAiTab
import com.eitanliu.javascript.sample.sandbox.SandboxTab
import com.eitanliu.javascript.sample.theme.SampleTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            SampleTheme {
                val restored = remember { RestartActivity.consume(this) }
                var tab by rememberSaveable {
                    val initial = if (GeckoProvider.isCurrent(this)) Example.Dom else Example.Sandbox
                    mutableStateOf(restored?.example?.tab ?: initial)
                }
                val dsh = activityModel<DshViewModel>()
                KernelHost(restored, tab, onSelect = { tab = it }, onDsh = dsh::open) { navigation ->
                    if (dsh.visible) {
                        DshPage(dsh)
                    } else {
                        if (tab == Example.Sandbox) SandboxTab(navigation)
                        if (tab == Example.Node) NodeTab(navigation)
                        if (tab == Example.Dom) DomTab(navigation)
                    }
                    PiAiTab(navigation, active = !dsh.visible && tab == Example.PiAi)
                }
            }
        }
    }
}
