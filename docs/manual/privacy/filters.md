---
id: filters
group: privacy
title: 排除名单与脱敏
order: 1
target: {"page":"features","item":"exclude"}
related: screen-awareness, local-data
---

前台应用名和窗口状态只在本机读取，用来决定她的动作，不会发出去；无痕窗口一律不读。

[功能 › 屏幕感知](app:features/exclude)的详情里有两种名单：「仅允许名单」只读你列出的应用和网站，「排除名单」读其他一切、只跳过你列出的。屏幕感知关着时也能看到，打开后才能编辑。

[发送前脱敏敏感信息](app:settings/privacy/mask)打开时，密钥、邮箱和电话在发给模型前会被遮住；截图里的画面不会被遮住。

想看哪些内容会发出去、发到哪里，看[设置 › 隐私与数据](app:settings/privacy/out)最上面的「外部数据流向」：左列是她读到的（你说的话、窗口文字、网页正文、截图等），中间是发送前的脱敏和名单，右列是送到的服务。关着的项目是灰的，写着「未开启」；点任何一项都会跳到控制它的那一行。这页不放功能开关，开关都在[功能](app:features)。

同一页的[系统权限](app:settings/privacy/perms)列出每项系统权限给了没有、被哪些开着的功能用到；没有开着的功能用到的权限是灰的，不会标「需要注意」。
