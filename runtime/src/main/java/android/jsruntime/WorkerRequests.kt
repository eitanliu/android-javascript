package android.jsruntime

/**
 * 根会话创建的直接 Worker。entry 在 evaluate 为 true 时是完整脚本，否则是解析后的入口路径。
 * threadId 仅在本次会话树内有效，name 可由脚本指定，不能用于证明来源。
 */
data class WorkerInspectorRequest(
    val threadId: Long,
    val entry: String,
    val evaluate: Boolean,
    val name: String,
)

/**
 * 普通 Worker 打开独立目录前的请求。evaluate 为 true 时 entry 是脚本文本，否则是解析后的入口。
 * name 和 arguments 来自脚本，不能单独用于确认身份。threadId 只在当前会话树中有效。
 */
data class WorkerFileRequest(
    val threadId: Long,
    val entry: String,
    val evaluate: Boolean,
    val name: String,
    val arguments: List<String>,
)
