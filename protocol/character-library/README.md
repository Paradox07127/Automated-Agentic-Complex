# 角色包合同

角色包由 `agent/agentd/character_library.py` 读取。`fixtures/package/` 提供源文件，`fixtures/library/` 提供可直接加载的角色库。两种读取方式应得到相同的角色资料。`fixtures/empty-library/` 用于验证未导入角色的情况，`fixtures/voice-model-package/` 是带参考音的纯文字角色包。

## 格式

一个角色包是一个文件（`characters/packaging/container.py`：zip，条目全部不压缩，数据按 16 字节对齐），装进库后原地读，不解压。导入时检查：文件能按包打开（zip 结构、不压缩、条目名、越界）；`character.json` 写明 id、版本和名字；`components.persona` 的 `card`、`lore` 能读且通过校验，`card` 和 `game_data`（如有）里的名字与 `character.json` 一致；声线和 native bundle（如有）的必填字段齐全。不算哈希、没有文件清单。

- 库布局：`current.json`；`packages/<id>/<version>.acchar`；同一版本换了字节再导入时是 `<version>-2.acchar`（再有 `-3`…）；`packages/<id>/<包文件名去扩展名>.unpacked/<条目名>` 是 `gsv_server` 按路径打开的参考音（`voice/` 下全部），安装时写好，复制来的库缺它时第一次用到再补；`user/<id>/<version>/<条目名>` 是覆盖层，读条目时先看它；`user/<id>/imports/<kind>/` 是用户导入的记录和保留的源文件；`.undo/<revision>/` 是发布出当前 `revision` 的那次改动之前的状态，用于撤销，只留最近一次，7 天后不能再撤销，清理时删掉。
- 目录 `current.json`：`schema = endfield-character-library/v2`，`characters[] = {id, version, package, name, gender, render, vulkan_frame}`（`package` 是库内相对路径；后四个是发布时从包里抄的，外壳启动时只读它们，不开包；旧版写的条目没有，agentd 启动后补上），`default_character`，`revision`（整数，每次发布加 1，覆盖层的改动也经发布，所以也加 1；新库首次发布为 1，没有目录时读作 0；不是整数时读作 0）。读取端跳过不是对象、`id` 不合规、`package` 不是该 id 和版本的包文件名或与前面重复的条目；`default_character` 不在留下的条目里时不用它。`schema` 不对或 `characters` 不是数组时整个目录读不了。
- 换包时，新包的覆盖层在 `user/<id>/.import-*.tmp` 里做好，再写 `current.json`；中途停下，旧包和旧覆盖层不变。同一版本换包要占用同一个覆盖层目录：旧的先移到 `.import-*.tmp/overlay`，旁边的 `package` 写它属于哪个包文件，启动时 `current.json` 仍写着那个包就移回去。
- `imports/outfit/imports.json`、`imports/motion/imports.json` 里 `removed_at` 为 `null` 的记录是用户还要的外观和动作。包里没有的就是等着的：每次换包都再试，用户删除时才去掉记录。包自带的导入外观换包时照样带过去，并补上记录。新包里有同一个 ID 的动作时，身体、表情和音乐都相同的不重复加，不同的两个都留下，用户的那个换成 `-2` 这样的新 ID。`imports/outfit/<外观 ID 去掉 mod_>/` 是导入时复制的模组文件夹，换包时搬不过去的外观用它重做，随外观一起删；重做出来的 ID 由这个目录名决定，所以目录名不能改。没有这个目录的外观搬不过去时，已经做好的文件留在同名的 `.made/` 里，外观回到包里后删掉。
- 目录没写的包文件、unpacked 目录、覆盖层和 `.import-*.tmp`，启动时和每次发布后删掉；Windows 上被别的进程打开着删不掉的，下次再删。
- `character.json` 没有文件清单。组件引用（`render.native_bundle`、`persona.card`/`lore`、`ui.head`/`portrait`、`game_data`、声线的 `references`）只有 `{file}`，是包内条目名。
- `game_data` 的文件可选 `taste`：`{"picks": [系列标记], "topics": [话题标记]}`，她喜欢的礼物，对的是 `game-ui/gifts/gifts.json` 里每件礼物的 `pick` 和 `topics`（agentd 的 `character/gifts.py`）。没有它的角色对哪件礼物都一样。
- native bundle（包内的 `bundle.json`）写 `default_clip` 和文档引用（`presentation`、`actor_archive`、`source`、`library`、`graph`、`lighting`、`library_ssaa1`、`vulkan_frame`），引用是 `{file}`，从包根起。
- 包的身份是 id + 版本 + 包文件名；缓存另加覆盖层的修改时间（agentd 的 `Package.key`）。`check` 判断 `same` 比的是包文件字节；`outfits_left` 是新包搬不过去、又没有模组文件夹的外观，逐件在用完即删的目录里真做一遍得出，用户可先用 `outfit_tool.py import --appearance <外观 ID>` 补上文件夹再更新。
- 线上的 `package_key`（mod 设置、动作图返回体、动作衔接提案）是字符串 `<id>@<包文件名，不带后缀>#<覆盖层修订>`，同一版本的另一个包因此也不同；覆盖层修订是覆盖目录的 mtime 纳秒，没有覆盖层为 0（`Package.key_text`）。
- 改外观或动作的工具从 `Package.stamp`（包文件和覆盖层）做起，发布时它变了就拒绝（`upgrade_base_changed`）。覆盖层、导入记录和重新导入的模组文件夹由 `Library.publish_overlay` 在同一把锁里一起换；写不完时都回到改动前，中途停下的由下次清理放回（`.import-*.tmp/source-<目录的 revision>/`）。
- 几个人或几个任务共用的库在根目录放一个空文件 `.shared`。往这样的库里换包时，库里现在的包必须在新包 `character.json` 的 `built_from` 里（它从哪些包改来，值是 `Package.content_mark`），不在就拒绝（`upgrade_base_changed`）：不拒绝会盖掉别人刚装的改动。用户的库没有这个文件，照常替换。

## 声线组件

`character.json` 的 `components.voice` 可选。只有 `character`（声线 ID）和 `language` 时，它只是默认的声线绑定；用户自己绑的声线优先。可选的 `model` 是角色包自带的参考音，给本机的 gsv.cpp 和 Breeze 用；模型都在共用底模里，不进包：

```json
"voice": {
  "character": "voiced",
  "language": "zh",
  "model": {
    "languages": {
      "zh": {
        "references": [
          {"file": "voice/zh/reference-1.wav", "text": "参考音说的话", "emotions": ["happy", "shy"]},
          {"file": "voice/zh/reference-2.wav", "text": "另一段参考音说的话"}
        ]
      }
    }
  }
}
```

- `languages` 的键取 `VOICE_LANGUAGES`，非空，且包含 `language`。每种语言至少一段参考音（约 5 秒）；`text` 是那段参考音的文字，不能为空。第一段是默认；用户在声线页选的那段（声线调参的 `reference_id`，即文件名去掉 `.wav`）提示每句话，包里没有那段时用默认段。
- 参考音可选 `emotions`：字符串列表，取情绪标记 `[emotion:x]` 的名字（`brain/markers.py` 的 `EMOTIONS`）。一句话带情绪时，内置引擎用第一段 `emotions` 含这个情绪的参考音；没有这样的参考音，或这句不带情绪时，按上一条选。
- 参考音可选 `default_for`：字符串列表，写把这段当默认参考音的语音引擎（provider）名；目前只有 `breeze_cpp` 被读：Breeze 用第一段 `default_for` 含它的参考音做默认，没有就用第一段，用户选了别的一段（角色的 Breeze 参数里的 `reference_id`）则用那一段。gsv.cpp 不读 `default_for`。Breeze 只在当前这段是包内参考音、用户又没改过这个情绪时按 `emotions` 选；`calm` 不带情绪，用当前这段。用户自己上传的参考音不在包里，放在角色库的 `imports/` 下，见[语音合成服务](../../docs/architecture/voice.md#参考音)。
- `references` 里的 `file` 是普通的文件引用，在 `voice/` 下。加载包时不读它们，合成时才读。
- `voice` 可选 `sounds`：`{"file": "voice/sounds.json"}`，角色自己的录音。这份 JSON 写 `rate`（采样率）、`block`（每个 512 字节块的采样数）、`adpcm`（单声道 IMA ADPCM 文件的引用）；一段录音是 `[第一个块, 采样数]`。`sounds` 是 `{"<种类>_<编号>": 录音}`，`feelings` 是 `{情绪标记名: [录音名]}`，`clips` 是 `{动作名: 种类}`，`lines` 是 `[{"kind": "greeting" | "gift" | "give" | "rest", "text", "take": 录音}]`，agentd 不放其中的整句。加载包时不读它。
- 共用底模（AR、BERT、HuBERT、cond、DiT、refcode、vocoder、前端数据）不进包，第一次用声线时下载一次。gsv.cpp 自己的 `voices/v5turbo/manifest.json` 用到声线时生成，不放在包里。

失败码：`invalid_voice_profile`（缺 `character` 或 `language`）、`invalid_voice_model`（`model` 或某个语言条目的形状不对）、`voice_language_not_in_model`、`missing_voice_reference_text`。

## 导出和发行种子

导出（`export_package`）时，包没有覆盖层、也没有改过名的动作，就复制包文件；否则按合并后的条目写一个新包，动作用改后的名字。包里的参考音和录音照样带上，收到的人才能让角色用这些声音说话；用户自己加的参考音不在包里，不带。
