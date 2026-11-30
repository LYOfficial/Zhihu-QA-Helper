# 知乎接口备忘

登录使用[知乎官方 OAuth](https://developer.zhihu.com/docs?key=zhihu_oauth_integrated)，部署和凭证配置见[授权服务](../deploy/README.md)。

OAuth 确认账号后，首次引导打开独立浏览器中的知乎官网扫码页。助手通过浏览器核对网页账号 ID，并试读邀请时间线；浏览器会话留在本机专用目录。通知读取沿用下列 zhurl 兼容接口。兼容路径还支持同账号的知乎++会话或旧版网页会话。Access Secret 的问题推荐单独记录。

## 通知 → 邀请回答

```
GET https://api.zhihu.com/notifications/v3/timeline/entry/invite?invite_with_time_slice=1&limit=20
GET https://www.zhihu.com/api/v4/notifications/v2/default?limit=20
GET https://www.zhihu.com/api/v4/notifications/v2/follow?limit=20
GET https://www.zhihu.com/api/v4/notifications/v2/vote_thank?limit=20
```

独立的 `invite` 是移动端邀请回答时间线，使用与 `zhurl --android` 一致的移动端请求头，不做 Web 签名。
另外三个 Web 源也要拉，用于覆盖推荐回答及仍出现在旧通知中心的邀请。所有来源都跟随响应里的
`paging.next` 翻页，以 `paging.is_end` 判断结束，不再自行递增 `offset`；近三天模式遇到整页
带时间戳的条目均早于截止时间后停止。

条目结构在 Web v2 与 Android v3 间有差异，`crates/core/src/zhihu.rs::parse_notification` 做了容错：

1. 独立 `invite` 来源直接按邀请处理，其他来源看 `content.verb` / 文案是否包含邀请或推荐语义；
2. 问题对象兼容 `content.subject`、`content.target`、`target`、`targetSource`，回答对象会下钻到 `question`；
3. 同时读取字符串或数字 ID，并可从 `url` / `link` / `targetLink` 里的 `/question/<id>` 提取；
4. 时间字段兼容 `create_time`、`created_time`、`created` 等，秒和毫秒统一转成秒；
5. 邀请人兼容 `actor`、`actors[]` 与移动端 `head.author`。

宁可漏，不可错 —— 解析不出问题 id 的条目直接丢弃，不猜。请求失败、非 JSON 风控页和缺少
`data` 数组都会记录明确错误；所有来源失败时任务直接失败，不再伪装成“同步成功，读取 0 条”。

## 画像的数据来源与分析深度

OAuth 登录确认账号身份。桌面端在当前账号启用个人 Access Secret 时，优先分页读取开放平台的本人创作目录，需要研读全文时另取正文。未启用或开放平台不可用时使用 zhurl 兼容的知乎接口。有同账号网页会话时可读创作中心，否则尝试公开的成员作答列表。知乎要求登录或验证、网络故障时，画像可使用本账号上次同步的作答目录及已保存的正文。

浅分析阅读摘录，中度和深度分析会从近期作答中按赞同与收藏选出代表作研读。全量分析先读完可访问的作答题目，再分领域挑选代表作。某篇全文不可读时，按同组排名递补，有可读摘录的回答仍可参与摘录分析。仅取得摘录时会在「作品依据」中提示。所有作品都没有可读文字时，任务会提示重试并保留原画像。

## 历史作答与选题数据

| 请求 | 用途 |
| --- | --- |
| `GET https://www.zhihu.com/api/v4/creators/creations/v2/answer?start=0&end=0&limit=20&offset=0&need_co_creation=1&sort_type=created` | 从当前登录账号的创作中心读取历史回答。用 `paging.next` 中的偏移量翻页，`paging.is_end` 为真时结束。正文摘要在条目的 `data` 中，阅读、赞同、评论、收藏和喜欢在 `reaction` 中。 |
| `GET https://www.zhihu.com/api/v4/answers/{id}?include=content,content_need_truncated` | 打开历史回答时读取正文，根据 `content_need_truncated` 标注正文是否截断。 |
| `GET https://www.zhihu.com/api/v4/questions/{id}` | 导入、主动找题或刷新收件箱机会数据时读取浏览数、回答数、关注数与提问时间。 |

质效分与答题分参考 [知乎创作效率工具箱](https://github.com/kestory/zhihu-creator-userscripts)。
历史作答优先使用本人扫码连接的网页会话读取创作中心。创作中心不可用时，依次尝试已启用的开放平台和成员作答列表。原题详情、成员作答、回答正文及网页搜索也可以使用同账号扫码会话。不同来源的互动指标按字段合并，接口返回零时按零参与计算。
打开问题收件箱或同步通知时，从已保存的原题链接自动补齐待答问题的数据。查询失败时保留上次已取得的数据，手动刷新可以立即重试。

## 签名 x-zse-96

网页端 v4 接口普遍要求：

```
x-zse-93: 101_3_3.0
x-zse-96: 2.0_<加密后的签名>
```

签名原文是 `101_3_3.0+{path?query}+{d_c0}`，`path?query` 为去掉域名的完整路径，含 query，不含 hash。
不能只做 `base64(md5(...))`：现行算法还会执行自定义块变换与字符表编码。本项目直接使用
`zhihu_sign = "=0.1.0"`（与 `zly2006/zhurl` 相同），实现在
`crates/core/src/zhihu.rs::send_web`。

**注意**：签名算法可能随知乎迭代失效。因此设置里给了三档：

| 模式 | 行为 |
| --- | --- |
| `auto`（默认） | 先带签名；遇 401/403/404 自动用不带签名的请求重试一次 |
| `always` | 始终带签名 |
| `off` | 从不签名 |

如果同步一直 403，先切 `off` 试试；能拉到数据说明是签名算法过期，而不是账号问题。

## 不要做的事

- 本项目**不调用**任何写接口（点赞、关注、发回答、发评论）。所有写操作都由你本人在知乎完成。
- 只同步本人的历史作答。收件箱的机会数据刷新限于本机收件箱中已收录的待答问题。
