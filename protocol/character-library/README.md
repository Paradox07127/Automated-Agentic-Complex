# 角色包合同

`constants.json` 是角色包校验器（`agent/agentd/character_library.py`）的常量；`agent/agentd/tests/test_character_library_contract.py` 在两边不一致时失败。`fixtures/` 里是合同的样例：`library/` 和 `empty-library/` 是角色库，`voice-model-package/` 是带声线模型的纯文字角色包。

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
        "ar": {"file": "voice/zh/ar.gguf", "sha256": "…", "byte_count": 0},
        "reference": {"file": "voice/zh/reference.wav", "sha256": "…", "byte_count": 0, "text": "参考音说的话"}
      }
    }
  }
}
```

- `engine` 取 `voice_model.engines`。`variant` 取 `voice_model.variants`，是 AR 所属的 gsv.cpp 代际，必须和引擎的共用底模同一代；含义与声线包（`endfield-voice-pack/v1`）档位的 `variant` 相同。
- `languages` 的键取 `voice_model.languages`，非空，且包含 `language`。每种语言一个 AR（GGUF）和一段参考音；`reference.text` 是参考音的文字，不能为空。
- `ar` 和 `reference` 是普通的文件引用：文件必须在 `inventory` 里且引用与清单一致。载入时和其他文件一样只比字节数，sha256 只在安装、导入和升级时比。AR 只读开头 4 字节，必须是 `voice_model.ar_magic`；GGUF 的其余内容不解析。
- 共用底模（BERT、HuBERT、cond、DiT、refcode、vocoder、前端数据）不进包，第一次用声线时下载一次。gsv.cpp 自己的 `models/voices/<name>/manifest.json` 安装时生成，不放在包里。

失败码：`invalid_voice_profile`（缺 `character` 或 `language`）、`invalid_voice_model`（`model` 或某个语言条目的形状不对）、`unknown_voice_engine`、`unknown_voice_model_variant`、`voice_language_not_in_model`、`missing_voice_reference_text`、`invalid_voice_model_ar`（AR 不是 GGUF）；文件缺失、不在清单里或大小不符时是通用的 `missing_or_escaping_file`、`unindexed_component`、`file_length_mismatch`。

## 导出和发行种子

声线只留在主人自己的设备上。导出（`export_package`）带声线模型的包时，写出的包没有 `components.voice`，清单里没有模型的文件，`character.json` 按此重写；其余文件和它们的 sha256、字节数不变，所以导出的包照常导入。只有声线绑定、没有 `model` 的包原样导出。发行种子（`distribution_seed.py`）装种子里的角色时同样去掉声线模型；用户自己的角色原样保留。
