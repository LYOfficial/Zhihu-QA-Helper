# 知乎 OAuth 迁移

桌面端通过官方 OAuth 确认身份。首次引导另外打开知乎官网的扫码页面，用于连接私人邀请通知。扫码在专用的本机浏览器会话中进行，须与 OAuth 账号一致。

## 部署与凭证

保持已登记的回调地址 `https://zh.ijune.cn/oauth/zhihu/callback`。APP ID 和 APP Key 填在回调服务器的 `deploy/.env`，变量为 `ZHIHU_OAUTH_APP_ID`、`ZHIHU_OAUTH_APP_KEY`。服务器配置和启动命令见[部署说明](../deploy/README.md)。

## 授权与数据

- 服务器按官方文档使用表单提交 `app_id`、`app_key`、`grant_type=authorization_code`、`redirect_uri` 和 `code`。回调须返回与本次请求匹配的 `state` 且来自发起授权的同一浏览器。桌面端使用独立的一次性凭据领取会话，服务端保存知乎 OAuth 令牌。
- 真实 HTTPS 授权已验证知乎会回传 `state`，并可使用 `GET https://openapi.zhihu.com/user` 和 Bearer 令牌读取账号资料。应用使用 `hash_id` 和 `fullname`，用户信息接口返回的电话和邮箱字段不进入桌面会话。登录状态按令牌有效期到期，用户可随时退出并重新授权。
- 桌面端画像通过当前账号启用的个人 Access Secret 查询本人创作，未设置、关闭或请求失败时使用 zhurl 兼容接口。本机按账号保存历史作答。回调服务保留旧版客户端的授权摘要接口。
- 安装器每次运行成功都会刷新安装标记。首次启动时清除旧的 OAuth 会话、扫码连接和引导完成记录，保留已有配置和创作数据。同一次安装内重登上一个已完成引导的账号可直接进入，换号须重新引导。
