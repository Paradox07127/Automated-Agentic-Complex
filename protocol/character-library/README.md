# 角色包合同

`constants.json` 是角色包读取器（`agent/agentd/character_library.py`）的常量；`agent/agentd/tests/test_character_library_contract.py` 在两边不一致时失败。`fixtures/` 里是合同的样例：`library/` 和 `empty-library/` 是角色库，`voice-model-package/` 是带声线模型的纯文字角色包。

## 格式

角色包像 mod 一样随时导入：导入只解压或拷贝、发布，不校验。包能不能用，在 agentd 和渲染器加载时见分晓；读不了、解析失败就报错。

- 目录 `current.json`：`characters[] = {id, definition: {file}}`，`native_bundle = {file}`。`native-<sha256>.json` 的文件名由发布时算一次，读取端不比对。读取端跳过不是对象、`id` 不合规或与前面重复的条目；`default_character` 不在留下的条目里时不用它。`characters` 不是数组时整个目录读不了。
- `character.json` 没有文件清单。组件引用（`render.native_bundle`、`persona.card`/`lore`、`ui.head`/`portrait`、`game_data`、声线的 `ar`/`reference`）只有 `{file}`，路径相对包目录。包的文件就是包目录里的文件。
- native bundle（包内的 `bundle.json` 和库里聚合的 `native-*.json`）没有 `files[]`；条目引用（`presentation`、`actor_archive`、`source`、`library`、`graph`、`lighting`、`library_ssaa1`、`vulkan_frame`、`scene.objects`）只有 `{file}`。pool 文件（`Files/<sha256>.bytes`）是原样还是压缩容器，看文件头魔数。
- 加载时不算 sha256、不比字节数、不逐级查符号链接、不查文件是否存在；只读要用的文件。
- `character.json` 字节的 sha256 是包的身份：动作衔接的 `package_sha256`、`check` 判断 `same`。用到时才算。
- 升级跨版本复用已装的文件：只按 `Files/<sha256>.bytes` 文件名复用，其余文件照常拷贝。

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
        "reference": {"file": "voice/zh/reference.wav", "text": "参考音说的话"}
      }
    }
  }
}
```

- `engine` 取 `voice_model.engines`。`variant` 取 `voice_model.variants`，记 AR 训练时配的底模。两档底模提出的语义 token 相同，AR 两档通用：内置引擎按设置「合成档位」选底模，不读这个字段。
- `languages` 的键取 `voice_model.languages`，非空，且包含 `language`。每种语言一个 AR（GGUF）和一段参考音；`reference.text` 是参考音的文字，不能为空。
- `ar` 和 `reference` 是普通的文件引用。加载包时不读它们；gsv.cpp 载入声线时读。
- 共用底模（BERT、HuBERT、cond、DiT、refcode、vocoder、前端数据）不进包，第一次用声线时下载一次；v5dev 的 cond、DiT、refcode 第一次选细腻档时再下载。gsv.cpp 自己的 `models/voices/<id>-<language>/manifest.json` 用到声线时生成，不放在包里。声线名是 `<id>-<language>-<档位>-<version>`：同一版本重装后，运行中的 gsv_server 沿用已载入的模型。

失败码：`invalid_voice_profile`（缺 `character` 或 `language`）、`invalid_voice_model`（`model` 或某个语言条目的形状不对）、`unknown_voice_engine`、`unknown_voice_model_variant`、`voice_language_not_in_model`、`missing_voice_reference_text`。

## 导出和发行种子

声线只留在主人自己的设备上。导出（`export_package`）带声线模型的包时，写出的包没有 `components.voice` 和模型的文件，`character.json` 按此重写；其余文件不变。只有声线绑定、没有 `model` 的包原样导出。发行种子（`distribution_seed.py`）装种子里的角色时同样去掉声线模型；用户自己的角色原样保留。
