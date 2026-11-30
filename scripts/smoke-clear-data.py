"""在隔离数据目录中验证清理确认、后台任务取消与重启恢复。"""

import argparse
import os
import sqlite3
import tempfile
import threading
import urllib.error
from contextlib import closing
from http.server import ThreadingHTTPServer
from importlib import import_module
from pathlib import Path
from unittest.mock import patch

from playwright.sync_api import sync_playwright

smoke = import_module("smoke-test")


class Agent(smoke.Agent):
    entered = threading.Event()
    release = threading.Event()

    def do_POST(self):
        if self.path == "/v1/research/collect":
            self.entered.set()
            self.release.wait(60)
            try:
                self.send({"docs": [], "plan": {}, "warnings": []})
            except ConnectionAbortedError:
                pass
        else:
            super().do_POST()


def verify(app):
    assert not app.request("/session")["loggedIn"]
    assert not app.request("/settings/zhihu-open")["configured"]
    assert not app.request("/model")["hasKey"]
    assert app.request("/settings")["autoSync"]
    with closing(sqlite3.connect(app.directory / "zhihu-qa.db")) as db:
        for (table,) in db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"):
            expected = int(table in {"profile_meta", "settings", "model_config"})
            assert db.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0] == expected, table
    for path in ("domains/test/archive.md", "images/rail/sample.png", "logs/old.log", ".clear-local-data.pending"):
        assert not (app.directory / path).exists(), path
    assert (app.directory / "unrelated.txt").read_text() == "keep"


def run(binary):
    with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), Agent) as agent:
        threading.Thread(target=agent.serve_forever, daemon=True).start()
        root = Path(directory)
        app = smoke.Smoke(binary, root, agent)
        try:
            with app.core():
                app.seed()
                with closing(sqlite3.connect(root / "zhihu-qa.db")) as db, db:
                    db.execute("INSERT INTO onboarding_finished VALUES ('first-account')")
                    db.execute("INSERT INTO drafts(question_id,markdown) VALUES('other','fixture draft')")
                    db.execute("INSERT INTO zhihu_open_settings VALUES(1,'fixture-secret',0,'first-account')")
                    db.execute("UPDATE model_config SET api_key='fixture-key'")
                for file in ("domains/test/archive.md", "images/rail/sample.png", "logs/old.log", "unrelated.txt"):
                    path = root / file
                    path.parent.mkdir(exist_ok=True, parents=True)
                    path.write_text("keep")
                try:
                    app.request("/settings/clear-data", "POST", {"confirmed": False})
                except urllib.error.HTTPError as error:
                    assert error.code == 400
                else:
                    raise AssertionError("未确认的请求清除了数据")
                assert app.request("/drafts/other")["markdown"] == "fixture draft"
                with sync_playwright() as pw:
                    browser = pw.chromium.launch(channel="msedge", headless=True)
                    page = browser.new_page()
                    page.goto(app.base + "/settings/")
                    page.get_by_text("高级选项与本机状态", exact=True).click()
                    page.evaluate("localStorage.setItem('zhihu-qa:draft-recovery:other','fixture')")
                    trigger = page.get_by_role("button", name="清除全部缓存", exact=True)
                    trigger.click()
                    dialog = page.get_by_role("dialog", name="清除全部缓存并退出登录？")
                    dialog.get_by_role("button", name="取消").click()
                    assert app.request("/session")["loggedIn"]
                    assert page.evaluate("localStorage.getItem('zhihu-qa:draft-recovery:other')") == "fixture"
                    app.request("/questions/rail/research", "POST", {})
                    assert Agent.entered.wait(8), "未启动测试后台任务"
                    trigger.click()
                    dialog.get_by_role("button", name="清除并退出登录").click()
                    page.get_by_role("button", name="使用知乎账号登录").wait_for(timeout=25000)
                    assert page.evaluate("localStorage.getItem('zhihu-qa:draft-recovery:other')") is None
                    browser.close()
                Agent.release.set()
                verify(app)
            with app.core():
                verify(app)
                if os.name == "nt":
                    locked = root / "images/locked.png"
                    with locked.open("wb") as handle:
                        handle.write(b"fixture")
                        try:
                            app.request("/settings/clear-data", "POST", {"confirmed": True})
                        except urllib.error.HTTPError as error:
                            assert error.code == 400 and (root / ".clear-local-data.pending").exists()
                        else:
                            raise AssertionError("文件仍被占用却报告已清理")
                    assert app.request("/settings/clear-data", "POST", {"confirmed": True})["ok"]
                    assert not locked.exists()
                    verify(app)
            (root / ".clear-local-data.pending").touch()
            (root / "logs/old.log").write_text("unfinished")
            with app.core():
                verify(app)
            print("PASS: cancel, destructive confirmation, active job, credentials, files, sign-out and restart recovery")
        finally:
            Agent.release.set()
            agent.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--core", type=Path, default=smoke.ROOT / "target/nsis-build/release/zhihu-qa-core.exe")
    args = parser.parse_args()
    proxy = "http://127.0.0.1:1"
    with patch.dict(os.environ, {"HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "ALL_PROXY": proxy, "NO_PROXY": "127.0.0.1,localhost"}):
        run(args.core.resolve())
