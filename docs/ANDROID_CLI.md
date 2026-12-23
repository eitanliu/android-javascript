# Android CLI

模拟器优先使用 `android apksim`。用 `android apksim -- --help` 核对本机支持项。复用实例，不使用清空数据的参数。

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
