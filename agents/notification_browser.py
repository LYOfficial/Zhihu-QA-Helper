import asyncio
import re
import shutil
import threading
import time
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit
from uuid import UUID

from playwright.async_api import Error as BrowserError, TimeoutError as BrowserTimeout, async_playwright


SIGN_IN = "https://www.zhihu.com/signin?next=%2Fnotifications"
ME = "https://www.zhihu.com/api/v4/me"
INVITE = "https://api.zhihu.com/notifications/v3/timeline/entry/invite"
WEB = "https://www.zhihu.com/api/v4/notifications/v2/"
CONFIRMED_PAGE = "data:text/html;charset=utf-8," + quote("""<!doctype html><html lang="zh-CN">
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>扫码成功 · 知乎答主助手</title><style>
body{font:16px/1.7 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;color:#243347}
main{max-width:30em;padding:2em}small{color:#546778}h1{font-size:1.65em;margin:.35em 0}
</style><main><small>知乎答主助手</small><h1>扫码成功</h1>
<p>已核对你的知乎账号。此窗口将自动关闭，请返回助手查看邀请通知的连接进度。</p></main></html>""")


def notification_url(url):
    parsed = urlsplit(url)
    if url.startswith(INVITE + "?") and parsed.path == urlsplit(INVITE).path:
        return url
    if url.startswith(WEB) and re.fullmatch(r"/api/v4/notifications/v2/(default|follow|vote_thank)", parsed.path):
        return url
    raise ValueError("无效的知乎通知地址")


class NotificationBrowser:
    def __init__(self, directory):
        self.root = Path(directory) / "notification-browser"
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.driver = None
        self.lock = asyncio.Lock()
        self.scanning = {}
        self.reader = None
        self.idle = None

    def call(self, operation, payload):
        if operation == "close-all":
            return asyncio.run_coroutine_threadsafe(self.close_all(), self.loop).result(timeout=8)
        profile = str(UUID(payload["profile"]))
        if profile != payload["profile"]:
            raise ValueError("无效的通知连接")
        handlers = {"open": self.open_scan, "connect": self.connect, "save": self.save, "verify": self.verify,
                    "page": self.page, "data": self.data, "forget": self.forget}
        future = asyncio.run_coroutine_threadsafe(handlers[operation](profile, payload), self.loop)
        return future.result(timeout=275)

    async def launch(self, profile, visible):
        if self.driver is None:
            self.driver = await async_playwright().start()
        for channel in ("msedge", "chrome"):
            try:
                return await self.driver.chromium.launch_persistent_context(
                    self.root / profile, channel=channel, headless=not visible, timeout=10000,
                    accept_downloads=False, viewport=None, locale="zh-CN",
                )
            except BrowserError:
                continue
        raise ValueError("无法打开浏览器，请确认已安装 Microsoft Edge 或 Google Chrome，再重试")

    async def get(self, context, url, required=False):
        response = await context.request.get(url, timeout=8000, max_redirects=0)
        try:
            if not response.ok:
                if required:
                    if response.status in (401, 403):
                        raise ValueError("知乎要求登录或验证，请在使用引导中重新扫码")
                    raise ValueError(f"HTTP {response.status}：知乎未返回请求的数据")
                return None
            try:
                return await response.json()
            except ValueError:
                return None
        finally:
            await response.dispose()

    async def open_scan(self, profile, payload):
        async with self.lock:
            context = await self.launch(profile, True)
            try:
                tab = context.pages[0] if context.pages else await context.new_page()
            except BrowserError:
                await context.close()
                raise ValueError("扫码窗口已关闭，请重新打开") from None
            self.scanning[profile] = (context, tab)
        try:
            await tab.goto(SIGN_IN, wait_until="commit", timeout=25000)
        except BrowserError:
            raise ValueError("知乎扫码窗口已关闭或网页未加载成功，请重试") from None
        return {"ok": True}

    async def connect(self, profile, payload):
        account = payload["account"]
        opened = self.scanning.get(profile)
        if opened is None:
            raise ValueError("扫码窗口已关闭，请重新打开")
        context, tab = opened
        try:
            deadline = time.monotonic() + 210
            while time.monotonic() < deadline:
                if tab.is_closed():
                    raise ValueError("扫码窗口已关闭，请重新打开")
                try:
                    identity = await self.get(context, ME)
                except BrowserTimeout:
                    identity = None
                if identity and identity.get("id") and identity["id"] != "0":
                    if identity["id"] != account:
                        raise ValueError("扫码账号与助手登录的账号不同，请重新扫码并选择同一账号")
                    break
                await asyncio.sleep(2)
            else:
                raise ValueError("等待知乎确认登录已超时，请检查网络后重新扫码")
        except BrowserError:
            raise ValueError("知乎扫码窗口已关闭或网页未加载成功，请重试") from None
        try:
            await tab.goto(CONFIRMED_PAGE, wait_until="domcontentloaded", timeout=2000)
        except BrowserError:
            pass
        return {"ok": True, "account": account}

    async def save(self, profile, payload):
        async with self.lock:
            opened = self.scanning.get(profile)
            if opened is None:
                raise ValueError("扫码连接已结束，请重新扫码")
            await opened[0].close()
            self.scanning.pop(profile)
        return {"ok": True}

    async def close_reader(self):
        if self.idle:
            self.idle.cancel()
            self.idle = None
        if self.reader:
            _, _, ctx = self.reader
            self.reader = None
            await ctx.close()

    async def close_idle(self, ctx):
        async with self.lock:
            if self.reader and self.reader[2] is ctx:
                await self.close_reader()

    async def verify(self, profile, payload):
        await self.page(profile, {"account": payload["account"], "url": INVITE + "?invite_with_time_slice=1&limit=1"})
        return {"ok": True}

    async def page(self, profile, payload):
        data = await self.read(profile, payload["account"], notification_url(payload["url"]))
        if not isinstance(data.get("data"), list):
            raise ValueError("知乎暂未返回此类通知，请重试或在使用引导中重新扫码")
        return {"ok": True, "page": data}

    async def data(self, profile, payload):
        url = payload["url"]
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.netloc != "www.zhihu.com" or not re.fullmatch(
            r"/api/v4/(?:(?:questions|answers)/[0-9]{1,32}|creators/creations/v2/answer|"
            r"members/[\w-]+(?:\.[\w-]+)*/(?:answers|articles)|search_v3)", unquote(parsed.path)
        ):
            raise ValueError("无效的知乎数据地址")
        return {"ok": True, "page": await self.read(profile, payload["account"], url)}

    async def read(self, profile, account, url):
        async with self.lock:
            if self.reader is None or self.reader[:2] != (profile, account):
                await self.close_reader()
                context = await self.launch(profile, False)
                try:
                    identity = await self.get(context, ME)
                    if not identity or identity.get("id") != account:
                        raise ValueError("知乎网页登录已失效，请在设置的使用引导中重新扫码")
                except BaseException:
                    await context.close()
                    raise
                self.reader = (profile, account, context)
            context = self.reader[2]
            try:
                data = await self.get(context, url, required=True)
                if not isinstance(data, dict) or "error" in data:
                    raise ValueError("知乎没有返回可读取的数据，请稍后重试")
                return data
            except BrowserTimeout:
                raise ValueError("连接知乎超时，请检查网络后重试") from None
            finally:
                if self.idle:
                    self.idle.cancel()
                self.idle = self.loop.call_later(30, lambda: asyncio.create_task(self.close_idle(context)))

    async def forget(self, profile, payload):
        async with self.lock:
            opened = self.scanning.pop(profile, None)
            if opened:
                await opened[0].close()
            if self.reader and self.reader[0] == profile:
                await self.close_reader()
            path = self.root / profile
            if path.exists():
                shutil.rmtree(path)
        return {"ok": True}

    async def close_all(self):
        async with self.lock:
            contexts = list(self.scanning.values())
            self.scanning.clear()
            for context, _ in contexts:
                await context.close()
            await self.close_reader()
            if self.driver:
                await self.driver.stop()
                self.driver = None
        return {"ok": True}
