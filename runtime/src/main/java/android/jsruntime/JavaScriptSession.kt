package android.jsruntime

/** 脚本显式退出时保留有符号整数退出码。信号退出时 signal 为信号名称，exitCode 为 128 加信号编号。只销毁当前会话。 */
class JavaScriptExitException(val exitCode: Int, val signal: String? = null) :
    IllegalStateException("JavaScript session exited with code $exitCode")

interface JavaScriptSession : AutoCloseable {
    /** 返回字符串本身、对象的 JSON 或基本值文本。取消或超时会关闭本会话，脚本退出时抛出 JavaScriptExitException。 */
    suspend fun evaluate(source: String): String

    /** 支持 await，默认返回最后一个表达式，也可显式 return。退出和取消行为同 evaluate。 */
    suspend fun execute(body: String): String
}
