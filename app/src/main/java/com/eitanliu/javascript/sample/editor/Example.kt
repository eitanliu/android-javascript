package com.eitanliu.javascript.sample.editor

import com.eitanliu.javascript.sample.dom.domExample
import com.eitanliu.javascript.sample.node.nodeExample
import com.eitanliu.javascript.sample.pi.durable.codeModeExample
import com.eitanliu.javascript.sample.pi.durable.piDurableExample
import com.eitanliu.javascript.sample.pi.durable.piRecoveryExample
import com.eitanliu.javascript.sample.pi.durable.piSqliteExample
import com.eitanliu.javascript.sample.pi.piAiExample
import com.eitanliu.javascript.sample.sandbox.sandboxExample

enum class Example(val spec: ExampleSpec) {
    Sandbox(sandboxExample),
    Node(nodeExample),
    Dom(domExample),
    PiAi(piAiExample),
    PiDurable(piDurableExample),
    PiRecovery(piRecoveryExample),
    CodeMode(codeModeExample),
    PiSqlite(piSqliteExample);

    val title get() = spec.title
    val hint get() = spec.hint
    val code get() = spec.code

    val tab: Example get() = when (this) {
        PiDurable, PiRecovery, CodeMode, PiSqlite -> PiAi
        else -> this
    }

    companion object {
        val tabs = entries.filter { it.tab == it }
        val piExamples = entries.filter { it.tab == PiAi }
    }
}
