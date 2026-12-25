# Android CLI

模拟器优先使用 `android apksim`。用 `android apksim -- --help` 核对本机支持项。复用实例，不使用清空数据的参数。

系统 JavaScriptEngine 测试以实际创建会话并执行脚本为准。当前 Android CLI 1.1.17205650 的 apksim 应用模式能用 WebView 145 渲染页面，但无法绑定系统沙箱服务，adbd 仪器进程也可能没有 WebView 提供程序。遇到这些情况使用完整 AVD 验证系统沙箱。各阶段只记录实际使用的设备、引擎和测试结果，环境限制在这里统一维护。

```sh
android apksim app/build/outputs/apk/debug/app-debug.apk -- --headless --instance android-javascript
android apksim ctl android-javascript dump-views
android apksim ctl android-javascript quit
```

设备测试可通过 `android apksim adbd -- --headless` 接入 adb。用 `adb devices` 确认目标，多设备时显式指定序列号，以下命令使用已选定的 ANDROID_SERIAL。

```sh
./gradlew :app:assembleDebug
android run --device="$ANDROID_SERIAL" --apks=app/build/outputs/apk/debug/app-debug.apk
android layout --device="$ANDROID_SERIAL" --pretty
android screen capture --device="$ANDROID_SERIAL" -o /tmp/android-javascript.png
android docs search "JavaScriptSandbox"
```

运行前核对包名与签名，优先覆盖安装。检查 Compose 先看语义树，WebView 内容和视觉问题再配合截图。文本输入优先使用语义 SetText 或粘贴，避免逐字模拟。观察弹窗时留意调试工具对焦点的影响。

构建、静态检查、单元测试和设备测试使用项目 Wrapper。耗时异常时分段计时，按类或方法缩小范围，结合设备进程与日志判断阻塞位置。
