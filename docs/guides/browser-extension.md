# 浏览器扩展

[English](browser-extension.en.md) · [文档索引](../README.md)

## 概述

Chrome MV3 扩展 `agent/browser/extension` 经 Native Messaging 把普通窗口的标签页状态交给本机 agentd。网站时长在「每日简报」右栏「应用」页签的「网站」里查看。扩展、native host 和 agentd 之间的消息格式见 [agentd](../architecture/agentd.md#浏览器扩展消息)。

浏览器导航需要开启「屏幕感知」「实时桌面协作」和「电脑操作」。连接扩展后，可以在协作栏里请求浏览器后退、前进、刷新或滚动。扩展仅在当前普通标签页处于前台时接收这些操作。页面、标签页或地址发生变化后，之前的请求失效。开启网页正文分享并非操作的前提。打开网址和发起搜索使用系统默认浏览器，无需扩展。连接扩展后，协作可核对新的首页文档是否加载，并在执行后退、前进、刷新后等待同一标签页更新。浏览器接受请求时仍可能没有加载出内容。

查找官网时，协作优先使用已配置的搜索服务。在浏览器搜索且允许读取网页正文时，扩展会核对当前搜索页和本次查询，最多提供八个可见外部链接的标题和 HTTPS 站点地址。模型只能从返回的站点里建议一个候选。请在协作栏核对地址后再确认。

## 采集范围与隐私

- 权限只有 `tabs`、`alarms`、`nativeMessaging`、`storage`；不申请 history、cookies、downloads、debugger 或 scripting。无痕窗口不运行。内容脚本只匹配 HTTP(S) 页面。
- 域名、标题、是否发声、窗口聚焦和文档身份构成注意力心跳。完整 URL 只在扩展本次运行的内存和 `storage.session` 里用来判断导航，不发给 agentd；关闭标签后删掉身份状态。
- 设置里的「允许读取网页正文」（`share_page_text`，默认关）同时控制正文与选区的采集和模型分享。关着时扩展不读正文和选区，native host 和 agentd 也拒收这两类文字。关掉开关不会自动删掉已有记录，可以用清空注意力或忘记近期删除。
- 开启后，正文取 article、main 或 body 里的可见文字，最多 2000 字符。跳过表单、输入框、可编辑区域、脚本、样式和隐藏元素，不读输入值。选区经过同样的可编辑区域检查。
- native host 每次采样前先取 agentd 的实时策略；agentd 没运行、观察暂停、重置、锁屏、睡眠或安全输入期间不采集。取策略失败时停止采集。黑名单域名和标题在扩展、host 和 agentd 三处过滤。
- 锁屏、休眠或安全输入时，agentd 立即结束浏览器的前台区间，并拒收在途数据；当前正文和选区要重新采样后才能再用。扩展采样中断超过 15 秒或 native host 重连时，重新等前台停留并刷新正文，丢掉跨过长空档的异步结果。

## 统计口径

前台页面每 5 秒合并采样一次；切标签、导航、标题、发声、窗口焦点变化时立即采样。失焦心跳结束前台区间，失焦后旧正文和选区不再算当前页。没有页面时也会关闭最后一个前台区间。每分钟一次的 alarm 是没有内容脚本时的心跳后备。

在前台停留至少 5 秒后才取正文。DOM 变化只做标记，采样时再读；同一页面的正文变化会增加 revision。正文清空会让旧正文失效。没变化时不重复发，持续停留时每 5 分钟刷新一次。异步结果会重新核对焦点、标签、URL、标题和采样序号。

- 网站时长：前台窗口 ∩ 活跃时间；发声页面只在窗口聚焦时能补充 AFK 区间。未知空档不填充，最多显示时长前 20 个网站。

## 安装与更新

1. 构建 Companion：`bash app/build_app.sh`。
2. `screen_awareness` 插件开着时，app 每次启动 agentd 都写入 native host 清单 `local.agenticcomplex.agentd.json`：macOS 写进已安装的 Chrome、Chromium、Edge、Brave 各自的 NativeMessagingHosts 目录，Windows 写 Chrome 和 Edge 的 HKCU 注册表项。插件关掉后删除。
3. 在 Chrome 的 `chrome://extensions` 打开开发者模式，加载或重新加载 `agent/browser/extension`。扩展 id 固定为 `oahafcajijleoficnkbfaedkmnkhnief`。
4. 刷新已经打开的网页，让新的内容脚本生效。

重载扩展不会替换旧网页里已经注入的内容脚本。内容脚本在扩展环境失效后会停掉定时器、DOM 观察和事件监听，并清空文字缓存。如果旧脚本已经报了 `Extension context invalidated`，刷新或关闭对应网页；扩展管理页里的历史错误记录可以手动清空。
