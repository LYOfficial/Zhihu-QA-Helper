import argparse
import base64
import json
import os
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
QUESTION = "如何配置铁路信号？"
FIRST_DRAFT = "先看入口是否有信号，再检查区段边界。"
MANUAL_DRAFT = "手工补充：先在测试线路上验证区段边界。"
DIRECTION = "我的判断：先检查入口，不应该一开始就重做全线。"


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def wait_for(check, timeout=12):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(0.08)
    raise AssertionError("等待集成检查超时")


class Agent(BaseHTTPRequestHandler):
    calls = Counter()
    review_release = threading.Event()
    scan_gates = {}

    def send(self, payload):
        data = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        try:
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send({"ok": True})

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        stage = self.path.rsplit("/", 1)[-1]
        self.calls[stage] += 1
        if self.path.startswith("/v1/notification-browser/"):
            assert self.headers.get("Authorization", "").startswith("Bearer ")
            if stage in self.scan_gates:
                self.scan_gates[stage].wait(15)
        if self.path == "/v1/notification-browser/connect":
            assert self.headers.get("Authorization", "").startswith("Bearer ")
            self.send({"ok": True, "account": payload["account"]})
        elif self.path == "/v1/notification-browser/page":
            self.send({"ok": True, "page": {"data": [], "paging": {"is_end": True}}})
        elif self.path == "/v1/notification-browser/data":
            url = urllib.parse.urlsplit(payload["url"])
            if url.path.startswith("/api/v4/questions/"):
                item = {"id": url.path.rsplit("/", 1)[1], "title": QUESTION, "answer_count": 0}
            elif url.path.endswith("/creators/creations/v2/answer"):
                item = {"data": [{"data": {"id": "900", "question_id": "901", "title": "历史作答"},
                                  "reaction": {"read_count": 808, "like_count": 0, "vote_up_count": 9,
                                               "comment_count": 1, "collect_count": 2}}], "paging": {"is_end": True}}
            else:
                item = {"data": [], "paging": {"is_end": True}}
            self.send({"ok": True, "page": item})
        elif self.path == "/v1/zhihu-open/test":
            assert payload == {"zhihuAccessSecret": "local-smoke-fixture"}
            self.send({"user_contents": {"ok": True, "message": "连接成功"},
                       "zhihu_search": {"ok": True, "message": "连接成功"},
                       "global_search": {"ok": False, "message": "HTTP 429"}})
        elif stage == "collect":
            if self.calls[stage] == 1:
                assert payload["direction"] == DIRECTION
            self.send({"docs": [], "plan": {}, "warnings": ["回归测试：未连接外部资料站"]})
        elif stage == "qualify":
            self.send({**payload["material"], "findings": []})
        elif stage == "draft":
            if self.calls[stage] <= 2:
                assert payload["direction"] == DIRECTION
            elif self.calls[stage] == 3:
                assert payload["direction"] == "这是重新拟稿时填写的判断。"
            if self.calls[stage] == 1:
                self.send({"ok": False, "error": "回归测试：模拟模型暂时不可用"})
            else:
                self.send({"draft": {"markdown": FIRST_DRAFT, "doubts": [
                    {"text": "是否必须设置出口信号", "status": "unverified", "verdict": "尚未核查"},
                ], "citations": []}, "warnings": payload["material"]["warnings"]})
        elif stage == "review":
            self.review_release.wait(50)
            self.send({"doubts": [{**doubt, "verdict": "现有资料不足", "confidence": 25, "evidence": [{
                "url": "https://example.org/manual", "label": "Railroad signalling reference: operating conditions and section boundaries in the test configuration", "sourceName": "发布方", "kind": "official",
                "publishedAt": "2025-06-01", "quote": "仅适用于演示线路，不覆盖其他设置。", "stance": "context",
            }]} for doubt in payload["doubts"]]})
        elif stage == "images":
            if payload.get("supplement"):
                self.send({"images": []})
                return
            filename = "b" * 32 + ".png"
            folder = Path(payload["imagesDir"])
            folder.mkdir(parents=True, exist_ok=True)
            (folder / filename).write_bytes((ROOT / "crates/desktop/icons/128x128.png").read_bytes())
            self.send({"images": [{"filename": filename, "caption": "铁路信号示意", "autoInsert": True,
                                   "sourceName": "发布方", "sourceUrl": "https://example.org/illustrations"}]})
        elif stage == "import":
            filename = "a" * 32 + ".png"
            if filename in payload["existingImages"]:
                self.send({"images": []})
                return
            folder = Path(payload["imagesDir"])
            folder.mkdir(parents=True, exist_ok=True)
            (folder / filename).write_bytes(base64.b64decode(payload["imageData"]))
            self.send({"images": [{"filename": filename, "caption": payload["caption"],
                                   "sourceName": "手动导入", "sourceUrl": payload["sourceUrl"]}]})
        else:
            self.send({"ok": True})


class Smoke:
    def __init__(self, binary, directory, agent):
        self.binary = binary
        self.directory = directory
        self.port = free_port()
        self.agent = agent
        self.base = f"http://127.0.0.1:{self.port}"

    def request(self, path, method="GET", data=None):
        body = None if data is None else json.dumps(data).encode()
        req = urllib.request.Request(self.base + "/api" + path, method=method, data=body,
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=4) as response:
            return json.load(response)

    @contextmanager
    def core(self):
        env = {**os.environ, "ZHIHU_QA_DATA": str(self.directory), "ZHIHU_QA_PORT": str(self.port),
               "ZHIHU_QA_AGENT_PORT": str(self.agent.server_port)}
        process = subprocess.Popen([str(self.binary)], cwd=ROOT, env=env, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL)
        try:
            wait_for(lambda: self.request("/health")["agent"])
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=5)

    def seed(self):
        with closing(sqlite3.connect(self.directory / "zhihu-qa.db")) as database, database:
            database.execute("UPDATE settings SET auto_sync=0")
            database.execute("""INSERT INTO account (id,name,cookie,zhihu_id,oauth_session,oauth_expires_at)
                                VALUES (1,'本机测试答主','fixture','first-account','fixture-session',unixepoch()+3600)""")
            for qid, title in (("rail", QUESTION), ("other", "另一条测试问题")):
                database.execute("INSERT INTO questions (id,question_id,title,domain,tags) VALUES (?,?,?,?,?)",
                                 (qid, "123456789" if qid == "other" else "987654321", title, "测试资料", '["铁路"]'))
            database.execute("UPDATE questions SET bucket='selected' WHERE id='rail'")
            database.execute("INSERT INTO questions (id,question_id,title) VALUES ('already','42','已经回答的题')")
            database.execute("INSERT INTO answered_questions VALUES ('first-account','42')")
            database.execute("INSERT INTO answered_questions VALUES ('other-account','123456789')")

    def stage(self):
        return self.request("/questions/rail/research")

    def start(self):
        return self.request("/questions/rail/research", "POST", {})["jobId"]

    def draft(self):
        return self.request("/drafts/rail")

    def test_workflow(self):
        with self.core():
            self.seed()
            assert self.request("/session")["onboardingRequired"]
            assert {item["id"] for item in self.request("/questions?status=all")["questions"]} == {"rail", "other"}
            try:
                self.request("/session/onboarding/finish", "POST", {})
            except urllib.error.HTTPError as error:
                assert error.code == 400 and "扫码" in json.load(error)["error"]
            else:
                raise AssertionError("未扫码即可跳过引导")
            Agent.scan_gates = {stage: threading.Event() for stage in ("open", "connect", "save", "verify")}
            try:
                scan = self.request("/session/notifications/connect", "POST", {})["jobId"]
                for action, title in zip(Agent.scan_gates, ("打开扫码窗口", "等待手机确认", "扫码成功", "验证邀请通知")):
                    wait_for(lambda: self.request("/jobs/" + scan)["stage"] == title)
                    assert not self.request("/session")["notificationLinked"]
                    Agent.scan_gates[action].set()
            finally:
                for gate in Agent.scan_gates.values():
                    gate.set()
                Agent.scan_gates = {}
            wait_for(lambda: self.request("/session")["notificationLinked"])
            with closing(sqlite3.connect(self.directory / "zhihu-qa.db")) as database, database:
                database.execute("""UPDATE questions SET metrics='{"views":101,"followers":2,"answers":5}'
                                    WHERE id='rail'""")
            job = self.request("/questions/metrics/sync", "POST", {})["jobId"]
            wait_for(lambda: self.request("/jobs/" + job)["state"] == "done")
            metrics = self.request("/questions/rail")["metrics"]
            assert (metrics["views"], metrics["followers"], metrics["answers"]) == (101, 2, 0)
            job = self.request("/answers/sync", "POST", {})["jobId"]
            wait_for(lambda: self.request("/jobs/" + job)["state"] == "done")
            assert self.request("/answers")["answers"][0]["metrics"] == {
                "reads": 808, "votes": 9, "likes": 0, "comments": 1, "favorites": 2}
            print("PASS 扫码阶段可见、验证后连接、历史作答五项指标、原题部分字段更新及零值")
            self.request("/session/onboarding/finish", "POST", {})
            assert not self.request("/session")["onboardingRequired"]
            shares = "另一条测试问题 - 知乎\nhttps://www.zhihu.com/question/123456789\nhttps://www.zhihu.com/question/123456789/answer/12\nhttps://zhuanlan.zhihu.com/p/555"
            imported = self.request("/questions/import", "POST", {"url": shares})["results"]
            assert [result.get("id") for result in imported] == ["other", None] and "专栏" in imported[1]["error"]
            assert self.request("/questions")["questions"][0]["source"] == "imported"
            assert self.request("/settings")["writingMode"] == "automatic"
            self.request("/settings", "PUT", {"writingMode": "subjective"})
            try:
                self.start()
            except urllib.error.HTTPError as error:
                assert error.code == 400 and "主观模式" in json.load(error)["error"]
            else:
                raise AssertionError("主观模式重点题必须填写思路")
            self.request("/drafts/rail/direction", "PUT", {"direction": DIRECTION})
            assert self.draft()["direction"] == DIRECTION and self.draft()["markdown"] == ""
            assert self.request("/settings")["verifyTimeoutSeconds"] == 180
            self.request("/settings", "PUT", {"verifyTimeoutSeconds": 90})
            assert self.request("/settings")["verifyTimeoutSeconds"] == 90
            self.start()
            wait_for(lambda: self.stage()["job"]["state"] == "failed")
            assert self.draft()["direction"] == DIRECTION and self.draft()["markdown"] == ""
            assert self.stage()["resumable"] and not self.stage()["draftSaved"]
            job = self.start()
            assert job == self.start(), "重复点击不能创建第二份稿子"
            wait_for(lambda: self.stage()["draftSaved"])
            timing = wait_for(lambda: self.stage().get("verification"))
            assert timing["limitSeconds"] == 90 and timing["startedMs"] > 0
            assert self.draft()["markdown"] == FIRST_DRAFT + "\n\n[IMG:" + "b" * 32 + ".png]"
            assert self.draft()["images"][0]["sourceName"] == "发布方"
            try:
                self.request("/drafts/rail/reset", "POST")
            except urllib.error.HTTPError as error:
                assert error.code == 400
            else:
                raise AssertionError("拟稿任务进行中不能清空稿件")
            self.request("/drafts/rail", "PUT", {"markdown": MANUAL_DRAFT})
        with self.core():
            assert self.request("/settings")["verifyTimeoutSeconds"] == 90
            interrupted = self.stage()
            assert interrupted["draftSaved"] and interrupted["job"]["state"] == "failed"
            assert self.draft()["markdown"] == MANUAL_DRAFT
            Agent.review_release.set()
            self.start()
            wait_for(lambda: self.stage()["job"]["state"] == "done")
            assert self.draft()["markdown"] == MANUAL_DRAFT
            assert not self.stage()["resumable"]
            assert Agent.calls["collect"] == 1 and Agent.calls["qualify"] == 1 and Agent.calls["draft"] == 2
            assert self.draft()["doubts"][0]["evidence"][0]["url"] == "https://example.org/manual"
            self.request("/settings", "PUT", {"writingMode": "automatic"})
            print("PASS API：按账号过滤已答、分享导入去重置顶、主观模式校验、思路保存并用于失败续跑")
            print("PASS API：前置核查、查证出处、自动配图、失败续跑、重启恢复及保留手工正文")

    def check_zhihu_settings(self, page, output):
        page.goto(self.base + "/settings/")
        page.get_by_role("button", name="配置 Access Secret").click()
        zhihu = page.get_by_role("region", name="知乎开放平台")
        secret = zhihu.get_by_label("Access Secret 值")
        enabled = zhihu.get_by_role("checkbox", name="启用知乎 API")
        save = zhihu.get_by_role("button", name="保存", exact=True)
        test = zhihu.get_by_role("button", name="测试连接")
        credentials_path = "/settings/zhihu-open"
        initial = {"enabled": False, "configured": False, "profileEnabled": False}
        wait_for(lambda: enabled.is_enabled() and "本机测试答主" in zhihu.inner_text())
        assert self.request(credentials_path) == initial
        assert secret.get_attribute("type") == "password"
        page.route("**/api/open-url", lambda route: route.fulfill(json={"ok": True}))
        with page.expect_request("**/api/open-url") as external:
            zhihu.get_by_role("button", name="前往创建 Access Secret").click()
        assert external.value.post_data_json == {"url": "https://developer.zhihu.com/profile"}
        page.unroute("**/api/open-url")
        secret.fill("local-smoke-fixture")
        test.click()
        zhihu.get_by_text("全网搜索：失败（HTTP 429）", exact=True).wait_for()
        assert self.request(credentials_path) == initial
        enabled.check()
        save.click()
        expected = {"enabled": True, "configured": True, "profileEnabled": True}
        wait_for(lambda: self.request(credentials_path) == expected)
        page.reload()
        page.get_by_role("button", name="配置 Access Secret").click()
        wait_for(lambda: enabled.is_checked() and "已保存" in (secret.get_attribute("placeholder") or ""))
        assert secret.input_value() == ""
        zhihu.screenshot(path=output / "zhihu-open-settings.png")
        with closing(sqlite3.connect(self.directory / "zhihu-qa.db")) as database, database:
            database.execute("UPDATE account SET zhihu_id='other-account' WHERE id=1")
        assert self.request(credentials_path) == {**expected, "profileEnabled": False}
        enabled.uncheck()
        save.click()
        wait_for(lambda: self.request(credentials_path) == {**expected, "enabled": False, "profileEnabled": False})
        test.click()
        zhihu.get_by_text("知乎搜索：连接成功", exact=True).wait_for()
        zhihu.get_by_role("button", name="移除密钥").click()
        wait_for(lambda: self.request(credentials_path) == initial)
        with closing(sqlite3.connect(self.directory / "zhihu-qa.db")) as database, database:
            database.execute("UPDATE account SET zhihu_id='first-account' WHERE id=1")
        print("PASS 知乎开放平台设置：外链、凭证测试、保存、重载不回显、账户隔离、关闭、移除")

    def check_workspace_themes(self, page, output):
        with closing(sqlite3.connect(self.directory / "zhihu-qa.db")) as db, db:
            db.execute("UPDATE profile_meta SET status='ready', summary='常回答铁路信号问题', evidence='[\"测试线路配置记录\"]' WHERE id=1")
            db.execute("INSERT OR REPLACE INTO profile_terms (id,kind,label,keywords,weight) VALUES (?,?,?,?,?)",
                       ("theme-term", "primary", "铁路", '["信号"]', 0.9))
            db.execute("INSERT OR REPLACE INTO sources (id,domain,name,base_url,kind) VALUES (?,?,?,?,?)",
                       ("theme-source", "铁路", "测试手册", "https://example.org/manual", "official"))
            db.execute("INSERT INTO events (kind,title,detail,created_at) VALUES ('job','任务完成',?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                       ("初稿和素材已保存，等待人工批阅",))
        screens = [
            ("/", "概览", "御案总览"), ("/inbox/", "问题收件箱", "奏章房"), ("/desk/?id=rail", "写作台", "御批案"),
            ("/profile/", "领域画像", "专长册"), ("/sources/", "资料来源", "典籍库"), ("/stats/", "活动统计", "奏事簿"),
            ("/answers/", "历史作答", "批答存档"), ("/settings/", "设置", "御案设置"),
        ]
        for paper in (False, True):
            if paper:
                page.locator(".theme-toggle").click()
            for path, modern_name, paper_name in screens:
                page.goto(self.base + path)
                page.get_by_role("heading", level=1, name=paper_name if paper else modern_name, exact=True).wait_for()
                assert page.locator(".page-scroll").evaluate("el => el.scrollWidth <= el.clientWidth + 1")
                if not paper:
                    text = page.locator(".app").inner_text()
                    assert all(word not in text for word in ("奏章", "批阅", "御批", "待批", "翰林院"))
                if path == "/":
                    summary = page.locator(".disclosure > summary")
                    summary.click()
                    expected = "奏稿与考据已备" if paper else "回答草稿和素材已保存"
                    page.locator(".activity-line").filter(has_text=expected).first.wait_for()
                    assert "等待人工批阅" not in page.locator(".disclosure").inner_text()
                    summary.click()
                if path == "/desk/?id=rail":
                    page.locator(".manuscript-heading").get_by_text(QUESTION, exact=True).wait_for()
                    assert not page.locator(".desk-side").is_visible()
                if path == "/profile/":
                    page.get_by_role("button", name="编辑 ›").first.click()
                    page.get_by_label("关键词与别名").fill("信号、区段")
                    page.get_by_role("button", name="应用修改").click()
                    page.get_by_role("button", name="保存", exact=True).click()
                    wait_for(lambda: any("区段" in term["keywords"] for term in self.request("/profile")["terms"]))
                    page.locator(".pending-changes").wait_for(state="hidden")
                if path == "/sources/":
                    switch = page.get_by_role("button", name="启用 测试手册")
                    switch.click()
                    wait_for(lambda: switch.get_attribute("aria-pressed") == "false")
                    page.get_by_role("button", name="已停用", exact=True).click()
                    page.get_by_role("button", name="查看 测试手册 详情").click()
                    page.get_by_label("可信度").select_option("5")
                    wait_for(lambda: any(s["trust"] == 5 for s in self.request("/sources")["sources"] if s["id"] == "theme-source"))
                    page.get_by_role("dialog", name="测试手册").get_by_role("button", name="关闭", exact=True).click()
                    switch.click()
                    wait_for(lambda: not switch.count())
                    page.get_by_role("button", name="全部", exact=True).click()
                page.screenshot(path=output / f"{'paper' if paper else 'modern'}-{modern_name}.png")
        page.locator(".theme-toggle").click()
        print("PASS 双主题：八页导航、持久化、稿件原题、领域编辑与来源筛选保存")

    def test_browser(self, output):
        from playwright.sync_api import sync_playwright

        output.mkdir(parents=True, exist_ok=True)
        with self.core(), sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel="msedge", headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 820})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.route("**/api/session", lambda route: route.fulfill(json={"loggedIn": False}))
            page.route("**/api/session/oauth/start", lambda route: route.fulfill(json={"ok": True}))
            page.route("**/api/session/oauth/poll", lambda route: route.fulfill(json={"status": "pending"}))
            page.route("**/api/session/oauth/cancel", lambda route: route.fulfill(json={"ok": True}))
            page.goto(self.base)
            login = page.get_by_role("button", name="使用知乎账号登录")
            login.click()
            page.get_by_role("status").filter(has_text="请在浏览器完成知乎授权").wait_for()
            page.route("**/api/session/oauth/poll", lambda route: route.fulfill(json={"status": "exchanging"}))
            page.get_by_text("已收到知乎授权，正在验证账号…").wait_for()
            page.get_by_role("button", name="取消授权等待").click()
            login.wait_for()
            page.screenshot(path=output / "oauth-login.png")
            page.unroute("**/api/session")
            self.check_zhihu_settings(page, output)
            page.goto(self.base + "/settings/")
            page.get_by_role("button", name="重新查看使用引导").click()
            guide = page.get_by_role("dialog", name="欢迎使用知乎答主助手")
            guide.get_by_role("heading", name="扫码连接邀请通知（必填）").wait_for()
            guide.get_by_role("button", name="下一步").click()
            guide.get_by_role("heading", name="连接大模型").wait_for()
            guide.get_by_role("button", name="下一步").click()
            guide.get_by_role("heading", name="知乎 Access Secret（选填）").wait_for()
            guide.get_by_role("button", name="下一步").click()
            guide.get_by_role("radio", name="主观模式").check()
            wait_for(lambda: self.request("/settings")["writingMode"] == "subjective")
            page.screenshot(path=output / "onboarding-mode.png")
            guide.get_by_role("radio", name="全自动模式").check()
            wait_for(lambda: self.request("/settings")["writingMode"] == "automatic")
            for title in ["分析领域画像", "同步问题", "试写第一份初稿"]:
                guide.get_by_role("button", name="下一步").click()
                guide.get_by_role("heading", name=title).wait_for()
            guide.get_by_role("button", name="跳过其余步骤").click()
            guide.wait_for(state="hidden")
            page.screenshot(path=output / "settings.png")
            page.goto(self.base + "/inbox/")
            page.get_by_role("button", name="主动找题").click()
            page.get_by_text("请先分析领域画像或添加擅长的领域", exact=False).wait_for()
            page.get_by_role("button", name="导入问题").click()
            dialog = page.get_by_role("dialog", name="导入知乎问题")
            dialog.get_by_label("问题或回答链接").fill("测试 - 知乎\nhttps://www.zhihu.com/question/123456789/answer/321\nhttps://zhuanlan.zhihu.com/p/555")
            dialog.get_by_role("button", name="导入并置顶").click()
            dialog.get_by_text("已导入或置顶 1 个问题").wait_for()
            dialog.get_by_text("专栏文章不是问题", exact=False).first.wait_for()
            bounds = dialog.bounding_box()
            assert abs(bounds["x"] + bounds["width"] / 2 - 640) < 4
            assert abs(bounds["y"] + bounds["height"] / 2 - 429) < 4
            page.screenshot(path=output / "import-questions.png")
            dialog.get_by_role("button", name="完成").click()
            assert "另一条测试问题" in page.locator("article.question-row").first.inner_text()
            print("PASS 界面：精简设置、七步引导、模式切换、分享文本批量导入与置顶")
            page.goto(self.base + "/desk/?id=rail")
            editor = page.get_by_role("textbox", name="回答正文")
            page.get_by_role("button", name="编辑", exact=True).click()
            editor.wait_for()
            logo = page.locator(".app-titlebar-brand img")
            assert logo.evaluate("img => img.complete && img.naturalWidth > 0")
            assert 16 <= logo.bounding_box()["x"] <= 18
            assert editor.input_value() == MANUAL_DRAFT
            updated = MANUAL_DRAFT + "\n\n离开页面前输入的文字。"
            editor.fill(updated)
            page.reload()
            editor.wait_for()
            wait_for(lambda: editor.input_value() == updated)
            wait_for(lambda: self.draft()["markdown"] == updated)
            page.get_by_role("button", name="预览", exact=True).click()
            page.get_by_text("离开页面前输入的文字。", exact=True).wait_for()
            page.get_by_role("button", name="资料与核查").click()
            evidence = page.get_by_text("背景 · 发布方", exact=True)
            evidence.click()
            page.get_by_text("仅适用于演示线路，不覆盖其他设置。", exact=True).wait_for()
            assert evidence.locator("..").evaluate("element => element.scrollWidth <= element.clientWidth + 1")
            page.locator(".desk-side .view-tabs button").filter(has_text="配图").click()
            page.get_by_role("button", name="找配图", exact=True).click()
            search = page.get_by_role("button", name="自动搜图")
            search.click()
            page.get_by_role("status").filter(has_text="没有新增合适的配图").wait_for()
            page.get_by_label("导入本地图片").set_input_files(ROOT / "crates/desktop/icons/128x128.png")
            page.get_by_label("来源网页（可选）").fill("https://example.org/source")
            page.get_by_role("button", name="加入备选").click()
            page.get_by_role("status").filter(has_text="已加入 1 张备选图").wait_for()
            page.get_by_role("button", name="加入备选").click()
            page.get_by_role("status").filter(has_text="未重复添加").wait_for()
            page.screenshot(path=output / "illustration-tools.png")
            page.locator(".modal").get_by_role("button", name="关闭", exact=True).click()
            assert self.draft()["markdown"] == updated
            assets = self.request("/images/rail")
            assert len(assets) == 2 and any(asset["sourceUrl"] == "https://example.org/source" for asset in assets)
            page.screenshot(path=output / "workbench.png")
            page.set_viewport_size({"width": 820, "height": 600})
            page.screenshot(path=output / "workbench-narrow.png")
            assert 16 <= logo.bounding_box()["x"] <= 18
            assert page.locator(".page-scroll").evaluate("el => el.scrollWidth <= el.clientWidth + 1")
            page.get_by_role("combobox", name="切换问题").select_option("other")
            page.get_by_role("heading", name="另一条测试问题").wait_for()
            thoughts = page.get_by_role("textbox", name="答题思路")
            assert thoughts.input_value() == ""
            thoughts.fill("先核对问题的前提。")
            wait_for(lambda: self.request("/drafts/other")["direction"] == "先核对问题的前提。")

            page.get_by_role("button", name="更多").click()
            page.get_by_role("button", name="弃用问题", exact=True).click()
            page.get_by_role("button", name="确认弃用").click()
            wait_for(lambda: self.request("/questions/other")["status"] == "dismissed")
            page.goto(self.base + "/inbox/")
            page.get_by_label("归档筛选").select_option("dismissed")
            page.get_by_role("button", name="恢复", exact=True).click()
            page.get_by_role("button", name="恢复", exact=True).wait_for(state="detached")
            page.get_by_role("button", name="待回答").click()
            page.get_by_role("button", name="另一条测试问题").wait_for()
            restored = self.request("/questions/other")
            assert (restored["status"], restored["bucket"]) == ("inbox", "queue")

            page.goto(self.base + "/desk/?id=rail")
            reset = page.get_by_role("button", name="清空并重新拟稿")
            page.get_by_role("button", name="更多").click()
            reset.click()
            page.get_by_role("button", name="取消").click()
            assert self.draft()["markdown"] == updated
            page.get_by_role("button", name="编辑", exact=True).click()
            editor.fill(updated + "\n\n清空前的最新改动。")
            page.get_by_role("button", name="更多").click()
            reset.click()
            page.get_by_role("button", name="确认清空").click()
            page.get_by_role("button", name="生成回答草稿").wait_for()
            assert self.request("/questions/rail")["status"] == "inbox"
            blank = self.draft()
            assert blank["markdown"] == "" and blank["wordCount"] == 0
            assert not any(blank[field] for field in ("doubts", "citations", "warnings"))
            assert blank["images"] == assets and not self.stage()["resumable"]
            page.reload()
            page.get_by_role("button", name="生成回答草稿").wait_for()
            assert thoughts.input_value() == "" and self.draft()["markdown"] == ""
            page.get_by_role("button", name="资料与核查").click()
            page.locator(".desk-side .view-tabs button").filter(has_text="配图").click()
            assert page.locator(".img-card").count() == len(assets)
            page.locator(".img-card").first.click()
            assert thoughts.input_value() == ""
            page.get_by_role("button", name="关闭资料栏").click()
            previous_job = self.stage()["job"]["id"]
            collect_count = Agent.calls["collect"]
            thoughts.fill("这是重新拟稿时填写的判断。")
            Agent.review_release.clear()
            try:
                page.get_by_role("button", name="生成回答草稿").click()
                timer = page.get_by_role("progressbar", name="本轮核查已用时间")
                timer.wait_for(timeout=20_000)
                assert timer.get_attribute("max") == "90"
                wait_for(lambda: int(timer.get_attribute("value")) >= 31, timeout=37)
                assert self.stage()["job"]["state"] == "running"
                page.screenshot(path=output / "verification-timer.png")
            finally:
                Agent.review_release.set()
            wait_for(lambda: self.stage()["job"]["id"] != previous_job and self.stage()["job"]["state"] == "done")
            assert Agent.calls["collect"] == collect_count + 1 and FIRST_DRAFT in self.draft()["markdown"]
            assert self.draft()["direction"] == "这是重新拟稿时填写的判断。"
            page.set_viewport_size({"width": 1280, "height": 840})
            self.check_workspace_themes(page, output)
            assert not errors, errors
            browser.close()
            print("PASS 界面：登录可重试、Logo 对齐、刷新恢复、搜图、导入去重、窄窗口、切换问题")
            print("PASS 界面：恢复弃用问题、清空重拟稿，以及补充核查超过旧 29 秒仍显示剩余时间")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--core", type=Path, default=ROOT / "target/nsis-build/release/zhihu-qa-core.exe")
    parser.add_argument("--screenshots", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="zhihu-qa-smoke-") as name, ThreadingHTTPServer(("127.0.0.1", 0), Agent) as agent:
        threading.Thread(target=agent.serve_forever, daemon=True).start()
        try:
            smoke = Smoke(args.core.resolve(), Path(name), agent)
            smoke.test_workflow()
            if args.screenshots:
                smoke.test_browser(args.screenshots)
        finally:
            Agent.review_release.set()
            agent.shutdown()


if __name__ == "__main__":
    main()
