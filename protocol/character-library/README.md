# 角色包合同

角色包读取器的常量写在 `agent/agentd/character_library.py` 里。`constants.json` 只放渲染器也读的两项：`executable_suffixes`（不能进包的扩展名，对应 `EXECUTABLES`）和 `native_fields`（native bundle 的条目引用，对应 `NATIVE_FIELDS`），`test_character_library.py` 和渲染器的 Swift 测试各自核对。`fixtures/` 里是合同的样例：`package/` 是一个包的条目树，`library/` 是装了它的角色库（包文件是 `characters/packaging/container.py` 的 `write` 对 `package/` 写出的字节，`test_character_library.py` 核对），`empty-library/` 是空库，`voice-model-package/` 是带声线模型的纯文字角色包的条目树。

## 格式

一个角色包是一个文件（`characters/packaging/container.py`：zip，条目全部不压缩，数据按 16 字节对齐），装进库后原地读，不解压。导入只检查一次：文件能按包打开（zip 结构、不压缩、条目名、越界），`character.json` 能解析并写明 id 和版本；不算哈希、没有文件清单。

- 库布局：`current.json`；`packages/<id>/<version>.acchar`；同一版本换了字节再导入时是 `<version>-2.acchar`（再有 `-3`…）；`packages/<id>/<包文件名去扩展名>.unpacked/<条目名>` 是外部进程按路径打开的条目（`voice/` 下全部）；`current.json` 写 `"unpacked": false` 的库不留这种目录，发布时不解包，已有的在清理时删掉（`character_tool.py unpacked --library <库> on|off` 切换，`on` 补齐缺的目录）；`user/<id>/<version>/<条目名>` 是覆盖层，读条目时先看它；`user/<id>/imports/<kind>/` 是用户导入的记录和保留的源文件。
- 目录 `current.json`：`schema = endfield-character-library/v2`，`characters[] = {id, version, package}`（`package` 是库内相对路径），`default_character`，`revision`（整数，每次发布加 1，覆盖层的改动也经发布，所以也加 1；新库首次发布为 1，没有目录时读作 0；不是整数时读作 0）。读取端跳过不是对象、`id` 不合规、`package` 不是该 id 和版本的包文件名或与前面重复的条目；`default_character` 不在留下的条目里时不用它。`schema` 不对或 `characters` 不是数组时整个目录读不了。
- 目录没写的包文件、unpacked 目录、覆盖层和 `.import-*.tmp`，启动时和每次发布后删掉；Windows 上被别的进程打开着删不掉的，下次再删。
- `character.json` 没有文件清单。组件引用（`render.native_bundle`、`persona.card`/`lore`、`ui.head`/`portrait`、`game_data`、声线的 `ar`/`reference`）只有 `{file}`，是包内条目名。
- native bundle（包内的 `bundle.json`）没有 `files[]`；条目引用（`presentation`、`actor_archive`、`source`、`library`、`graph`、`lighting`、`library_ssaa1`、`vulkan_frame`、`scene.objects`）只有 `{file}`，相对 bundle 所在目录。
- 包的身份是 id + 版本 + 包文件名；缓存另加覆盖层的修改时间（agentd 的 `Package.key`）。`check` 判断 `same` 比的是包文件字节。
- 线上的 `package_key`（mod 设置、动作图返回体、动作衔接提案）是字符串 `<id>@<version>#<覆盖层修订>`，覆盖层修订是覆盖目录的 mtime 纳秒，没有覆盖层为 0（`Package.key_text`）；发布覆盖层时 `built_from` 与它不同就拒绝（`upgrade_base_changed`）。

## 声线组件

`character.json` 的 `components.voice` 可选。只有 `character`（声线 ID）和 `language` 时，它只是默认的声线绑定；用户自己绑的声线优先。可选的 `model` 是角色包自带的声线模型，给本机的 gsv.cpp 引擎用：

```json
"voice": {
  "character": "voiced",
  "language": "zh",
  "model": {
    "engine": "gsv-gguf",
    "variant": "v5turbo",
    "languages": {
      "zh": {
        "ar": {"file": "voice/zh/ar.gguf"},
        "references": [
          {"file": "voice/zh/reference-1.wav", "text": "参考音说的话", "emotions": ["happy", "shy"]},
          {"file": "voice/zh/reference-2.wav", "text": "另一段参考音说的话"}
        ]
      }
    }
  }
}
```

- `engine` 取 `VOICE_ENGINES`。`variant` 取 `VOICE_VARIANTS`，记 AR 训练时配的底模。两档底模提出的语义 token 相同，AR 两档通用：内置引擎按设置「合成档位」选底模，不读这个字段。
- `languages` 的键取 `VOICE_LANGUAGES`，非空，且包含 `language`。每种语言一个 AR（GGUF）和至少一段参考音（约 5 秒）；`text` 是那段参考音的文字，不能为空。第一段是默认；用户在声线页选的那段（声线调参的 `reference_id`，即文件名去掉 `.wav`）提示每句话，包里没有那段时用默认段。
- 参考音可选 `emotions`：字符串列表，取情绪标记 `[emotion:x]` 的名字（`brain/markers.py` 的 `EMOTIONS`）。一句话带情绪时，内置引擎用第一段 `emotions` 含这个情绪的参考音；没有这样的参考音，或这句不带情绪时，按上一条选。
- 参考音可选 `default_for`：字符串列表，写把这段当默认参考音的语音引擎（provider）名；目前只有 `breeze_cpp` 被读：Breeze 用第一段 `default_for` 含它的参考音做默认，没有就用第一段，用户选了别的一段（角色的 Breeze 参数里的 `reference_id`）则用那一段。gsv.cpp 不读 `default_for`，Breeze 不读 `emotions`。用户自己上传的参考音不在包里，放在角色库的 `imports/` 下，见[语音合成服务](../../docs/architecture/voice.md#参考音)。
- `ar` 和 `references` 里的 `file` 是普通的文件引用。加载包时不读它们；gsv.cpp 载入声线时读。
- 共用底模（BERT、HuBERT、cond、DiT、refcode、vocoder、前端数据）不进包，第一次用声线时下载一次；v5dev 的 cond、DiT、refcode 第一次选细腻档时再下载。gsv.cpp 自己的 `models/voices/<id>-<language>/manifest.json` 用到声线时生成，不放在包里。声线名是 `<id>-<language>-<档位>-<version>`：同一版本重装后，运行中的 gsv_server 沿用已载入的模型。

失败码：`invalid_voice_profile`（缺 `character` 或 `language`）、`invalid_voice_model`（`model` 或某个语言条目的形状不对）、`unknown_voice_engine`、`unknown_voice_model_variant`、`voice_language_not_in_model`、`missing_voice_reference_text`。

## 导出和发行种子

声线只留在主人自己的设备上。导出（`export_package`）没有覆盖层、也没有声线模型的包时，复制包文件；否则按合并后的条目写一个新包，带声线模型的去掉 `components.voice` 和模型的文件，`character.json` 按此重写。
