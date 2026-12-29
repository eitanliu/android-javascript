# 示例的模型服务设置

在本项目根目录运行 [设置脚本](../scripts/save_ai_config.py)。脚本将配置交给已安装的调试版示例，支持手动指定设备、查询模型、应用配置和检查前台模型。发布版请在「Pi AI → 连接设置」手动填写。

## 准备

使用 Python 3.9 以上、Node.js 24、npm、Android CLI 和 adb。设备需解锁，系统 WebView 需支持 AndroidX JavaScriptEngine 及消息端口。构建时按锁文件安装 npm 依赖。以下命令中的设备序列号按 `adb devices` 的结果填写。

```sh
adb devices
export ANDROID_SERIAL=emulator-5554
./gradlew :app:assembleDebug
adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/debug/app-debug.apk
```

## 本地字段

脚本默认读取本项目根目录的 `local.properties`。保留已有的 SDK 路径。此文件已被 Git 忽略。以下内容仅说明格式，示例域名不可用。

```properties
ai-domain=https://api.example.com/v1
ai-key=
ai-model=
```

| 字段 | 用法 |
| --- | --- |
| `ai-domain` | 服务地址。兼容 `ai-domian` 拼写，两个字段只需填写一个。只填域名时保留协议，如 `https://api.example.com`，默认补齐 `/v1` |
| `ai-key` | 服务的推理密钥。免密服务可以留空。请勿把密钥作为命令行参数传递 |
| `ai-model` | 服务返回的模型标识。可留空，由 `--model` 或设备端选择 |

## 查询、设置和验证

先在电脑查询服务返回的模型，再指定目标模型。查询与设置不会提交对话或发起推理。

```sh
python3 scripts/save_ai_config.py --list-models
MODEL_ID='替换为列表中的模型标识'
python3 scripts/save_ai_config.py --serial "$ANDROID_SERIAL" --model "$MODEL_ID" --test
python3 scripts/save_ai_config.py --serial "$ANDROID_SERIAL" --model "$MODEL_ID" --verify-only
```

脚本会启动调试版，进入对话设置并通过应用私有管道发送配置。有模型名时自动应用。未指定模型时停在配置界面，可手动输入模型或在列表中选择，随后点击「应用」。Pi AI、Durable 和 Roam 共用连接设置。普通对话与 Durable 按连接分别保存历史，切回原配置可以继续。

使用 `--durable` 进入「Pi AI → Pi Durable → Durable 对话」。模型配置完成后可以用「工具示例」让模型调用内置 Code Mode 沙箱。只有手动发送消息或显式运行[真实推理命令](PI_AI.md)才会发起推理。

```sh
python3 scripts/save_ai_config.py --durable --serial "$ANDROID_SERIAL" --model "$MODEL_ID" --api openai-responses
python3 scripts/save_ai_config.py --durable --serial "$ANDROID_SERIAL" --model "$MODEL_ID" --verify-only
```

| 参数 | 行为 |
| --- | --- |
| `--properties PATH` 或 `--new-api-properties PATH` | 显式指定属性文件。相对路径按启动命令时的工作目录解析 |
| `--serial SERIAL` | 优先于 `ANDROID_SERIAL`。均未设置时只在有一台在线设备的情况下自动选择 |
| `--api` | 默认 `openai-completions`，还支持 `openai-responses`、`anthropic-messages` |
| `--durable` | 进入 Durable 对话，核对前台模型和 Code Mode 开关。可与 `--test` 或 `--verify-only` 配合使用 |
| `--model ID` | 本次选择优先于 `ai-model`，不回写属性文件 |
| `--list-models` | 仅从电脑请求模型列表，不操作设备 |
| `--test` | 通过设备端的系统引擎请求模型列表，从列表中选定指定模型。服务不提供列表时可去掉该参数，直接指定模型 |
| `--verify-only` | 核对前台对话显示的模型，不更新配置、不比对密钥、不发出推理请求 |

点击「应用」后，协议、Base URL、模型和密钥只写入应用私有的 `no_backup/pi/config/models.json`。三个入口读取 `providers.android`，使用规范化的服务地址和首个模型。免密时移除 `apiKey`。「清除配置」移除该提供商，保留其它提供商、存储选择、历史及工作文件。

首次读取时以已有文件为准。缺少对应提供商时从旧版偏好补写，迁移成功后移除偏好中的连接字段。界面输入的密钥按字面量保存，手工编辑时可用 `$$` 表示美元符号、`$!` 表示感叹号。连接设置不执行命令或解析环境变量引用。保存时按 JSON 格式写出，原有注释和排版不会保留。文件无法解析时会提示错误并保留原内容。

文件不额外加密，不参与应用备份和设备迁移，应用身份的终端也能读取密钥。磁盘和内存模式共用该文件，在 Roam 页面修改连接会重启当前服务。[DSH](DSH.md) 在自己的模型设置中管理凭据。

导入结束或取消后移除调试管道。密钥不写入 APK、脚本草稿或命令参数。需要实际推理时，请在设备上发送消息或点击「工具示例」再发送。真实请求可能消耗额度，详见[运行与验收](PI_AI.md)。

## 本机服务

模拟器可用 `http://10.0.2.2:端口/v1` 访问开发机回环服务。通过 USB 调试连接的设备可以用 adb 反向端口转发。若电脑服务监听 8080，先查看已有转发，再建立独立映射。

```sh
adb -s "$ANDROID_SERIAL" reverse --list
adb -s "$ANDROID_SERIAL" reverse --no-rebind tcp:8080 tcp:8080
```

此时设备端 Base URL 填 `http://127.0.0.1:8080/v1`。断开调试连接后先检查映射，需要时重新建立。仅在不再使用本次创建的映射时执行 `adb -s "$ANDROID_SERIAL" reverse --remove tcp:8080`。远程服务使用 HTTPS。

## 排查

- 找不到调试管道时，检查安装的是本项目 Debug 版本。可以手动进入连接设置，点击「从电脑导入」，再执行 `node js/examples/pi-ai/live.mjs --device "$ANDROID_SERIAL" --model "$MODEL_ID"`。
- 电脑能查询而设备失败时，分别检查设备的 DNS、系统时间、TLS 证书和网络路由。脚本优先使用 PATH 中的 Node.js 24，必要时可通过 `NODE_BINARY` 指定 Node 可执行文件。
- 不能连接 JavaScript 沙箱时，切回系统内核并确认 WebView 提供消息端口。服务返回 401 时检查地址、协议和密钥。出现错误时不需要打印密钥。
- 运行 `python3 -B scripts/test_save_ai_config.py` 可在不连接设备和模型服务的情况下测试选择、定位和报错逻辑。
