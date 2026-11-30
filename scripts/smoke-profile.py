"""使用隔离数据库、本地智能体和模拟模型回归画像与链接导入。"""

import argparse
import json
import os
import re
import sqlite3
import sys
import tempfile
import threading
import urllib.error
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import import_module
from pathlib import Path
from unittest.mock import patch

smoke = import_module("smoke-test")
sys.path.insert(0, str(smoke.ROOT / "agents"))
import main as agent

TOTAL = 8105
DOMAINS = [{"label": f"领域{i}", "kind": ("primary" if i == 0 else "sub"), "count": 1} for i in range(5)]
seen_titles = set()
batches = []
read_tail = []


class OfflineProxy(BaseHTTPRequestHandler):
    hosts = []

    def do_CONNECT(self):
        self.hosts.append(self.path)
        self.send_error(403)

    def log_message(self, *args):
        pass


def model(cfg, messages, **kwargs):
    system = messages[0]["content"]
    content = messages[1]["content"]
    if "归纳最多五个" in system:
        return {"domains": DOMAINS}
    if "分配一个最具体" in system:
        titles = [entry[0] for entry in json.loads(content)["titles"]]
        seen_titles.update(titles)
        return {"labels": [int(title.split()[-1]) % 5 for title in titles]}
    if "阅读全部材料" in system:
        read_tail.append("长文结尾标记" in content)
        return {"note": "题目与原文阅读笔记，先解释术语，再举例。"}
    if "事实核查员" in system:
        return {"sources": []}
    return {"summary": "测试画像", "terms": [{**d, "weight": 0.8} for d in DOMAINS], "evidence": ["测试依据"]}


def seed(data):
    with closing(sqlite3.connect(data / "zhihu-qa.db")) as conn, conn:
        conn.execute("UPDATE settings SET auto_sync=0")
        conn.execute("""INSERT INTO account(id,zhihu_id,name,url_token,oauth_session,oauth_expires_at)
            VALUES(1,'fixture-account','测试账号','fixture-member','fixture-session',unixepoch()+3600)""")
        conn.execute("INSERT INTO creator_answer_sync VALUES('fixture-account','snapshot')")
        conn.executemany(
            """INSERT INTO creator_answers(account_id,answer_id,question_id,title,excerpt,created_time,
            metrics,synced_at,content) VALUES('fixture-account',?,?,?,?,?,?,'snapshot',?)""",
            (
                (
                    str(i),
                    str(30000 + i),
                    f"测试题 {i}",
                    "短文" * 160,
                    TOTAL - i,
                    json.dumps({"votes": 0, "favorites": TOTAL - i if i != 23 else TOTAL + 1}),
                    "<p>" + ("长文" * 20000 + "长文结尾标记" if i == 23 else "全文" * 180) + "</p>",
                )
                for i in range(TOTAL)
            ),
        )


def run_test(app, ui):
    seed(app.directory)
    assert app.request("/session")["canSyncAnswers"]
    if ui:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="msedge", headless=True)
            page = browser.new_page()
            page.goto(app.base + "/profile/")
            for _ in range(3):
                page.get_by_role("button", name="下一步").click()
            page.get_by_role("dialog", name="欢迎使用知乎答主助手").get_by_label(
                "画像分析深度"
            ).select_option("full")
            page.get_by_role("button", name="分析我的画像").click()
            page.get_by_role("dialog", name="开始全量分析？").get_by_role("button", name="取消").click()
            page.get_by_role("button", name="跳过引导").click()
            page.get_by_role("dialog", name="欢迎使用知乎答主助手").wait_for(state="hidden")
            page.goto(app.base + "/profile/")
            page.get_by_label("画像分析深度").select_option("full")
            page.locator(".page-actions .btn-primary").click()
            page.get_by_role("dialog", name="开始全量分析？").get_by_role("button", name="取消").click()
            assert not [j for j in app.request("/jobs")["jobs"] if j["kind"] == "profile"]
            page.goto(app.base + "/inbox/")
            page.get_by_role("button", name=re.compile("导入问题|收录奏章")).click()
            page.get_by_label("问题或回答链接").fill("https://www.zhihu.com/question/4321987/answer/1234")
            page.get_by_role("button", name="导入并置顶").click()
            page.get_by_role("link", name=re.compile("去写作台补全题目")).click()
            page.get_by_label("题目标题").fill("如何在写作台补全原题？")
            page.get_by_role("button", name="保存题目").click()
            page.get_by_role("heading", name="如何在写作台补全原题？").wait_for()
            browser.close()
    try:
        app.request("/profile/analyze", "POST", {"depth": "full"})
    except urllib.error.HTTPError as error:
        assert error.code == 400
    else:
        raise AssertionError("全量模式须确认")
    link = "https://www.zhihu.com/question/2106518515012392487/answer/2110565662116652622"
    imported = app.request("/questions/import", "POST", {"url": link})["results"][0]
    assert imported["needsTitle"]
    local_id = imported["id"]
    assert app.request("/questions/import", "POST", {"url": link})["results"][0]["id"] == local_id
    try:
        app.request(f"/questions/{local_id}/research", "POST", {})
    except urllib.error.HTTPError as error:
        assert "补全题目" in json.load(error)["error"]
    else:
        raise AssertionError("未补题目不应启动拟稿")
    app.request(f"/questions/{local_id}/title", "PUT", {"title": "作者补充的真实题目"})
    assert app.request(f"/questions/{local_id}")["title"] == "作者补充的真实题目"
    for depth, total, full in [("light", 24, 0), ("medium", 50, 5), ("deep", 100, 10), ("full", 300, 50)]:
        if depth == "deep":
            app.request(
                "/settings/zhihu-open",
                "PUT",
                {"enabled": True, "accessSecret": "invalid-fixture", "profileAccountId": "fixture-account"},
            )
        if depth == "full":
            app.request("/settings/zhihu-open", "PUT", {"enabled": False})
        OfflineProxy.hosts.clear()
        read_tail.clear()
        job = app.request("/profile/analyze", "POST", {"depth": depth, "confirmed": depth == "full"})["jobId"]
        end = smoke.wait_for(
            lambda: (r if (r := app.request("/jobs/" + job))["state"] != "running" else None), 100
        )
        assert end["state"] == "done", end
        samples = batches[-1]
        assert len(samples) == len({r["title"] for r in samples}) == total
        deep = [int(r["title"].split()[-1]) for r in samples if r["full"]]
        assert len(deep) == full
        if depth in ("medium", "deep"):
            assert set(deep) == {23, *range(full - 1)}, deep
        if depth == "full":
            assert len(seen_titles) == TOTAL
            for group in range(5):
                assert sum(i % 5 == group for i in deep) == 10
        assert any(read_tail) == bool(full)
        assert app.request("/profile")["sampleSize"] == total
        hosts = [h.split(":")[0] for h in OfflineProxy.hosts]
        assert "www.zhihu.com" in hosts, hosts
        if depth == "deep":
            assert hosts.index("developer.zhihu.com") < hosts.index("www.zhihu.com"), hosts
        else:
            assert "developer.zhihu.com" not in hosts, hosts
    def analyze(depth):
        job = app.request("/profile/analyze", "POST", {"depth": depth, "confirmed": depth == "full"})["jobId"]
        return smoke.wait_for(lambda: (r if (r := app.request("/jobs/" + job))["state"] != "running" else None), 100)

    # 模拟目录有摘录但详情不可用、仅有截断缓存以及只有图片的代表作。
    with closing(sqlite3.connect(app.directory / "zhihu-qa.db")) as conn, conn:
        conn.execute("UPDATE creator_answers SET content=NULL, excerpt=? WHERE answer_id='23'", ("摘" * 225,))
        conn.execute("UPDATE creator_answers SET content='<figure><img src=x></figure>', excerpt='' WHERE answer_id='0'")
        conn.execute("UPDATE creator_answers SET truncated=1, excerpt='', content='<p>仅部分正文</p>' WHERE answer_id='1'")
    for depth, full in [("medium", 5), ("deep", 10), ("full", 50)]:
        end = analyze(depth)
        assert end["state"] == "done", end
        rows = {int(r["title"].split()[-1]): r for r in batches[-1]}
        assert not rows[23]["full"] and rows[23]["text"] == "摘" * 225
        assert not rows[1]["full"] and rows[1]["text"] == "仅部分正文"
        assert 0 not in rows and len(rows) == len(batches[-1])
        deep = sorted(i for i, row in rows.items() if row["full"])
        assert len(deep) == full
        if depth == "full":
            for group in range(5):
                expected = [i for i in range(group, TOTAL, 5) if i not in {0, 1, 23}][:10]
                assert [i for i in deep if i % 5 == group] == expected
            assert len(rows) == 300
        else:
            assert deep == list(range(2, 2 + full))
        profile = app.request("/profile")
        assert profile["sampleSize"] == len(rows) and any("全文不可读" in e for e in profile["evidence"])

    with closing(sqlite3.connect(app.directory / "zhihu-qa.db")) as conn, conn:
        conn.execute("UPDATE creator_answers SET content=NULL")
    OfflineProxy.hosts.clear()
    end = analyze("full")
    assert end["state"] == "done", end
    assert len(batches[-1]) == 250 and not any(r["full"] for r in batches[-1])
    assert 0 < len(OfflineProxy.hosts) <= 205, len(OfflineProxy.hosts)
    saved = app.request("/profile")
    assert any("仅依据摘录" in e for e in saved["evidence"])
    with closing(sqlite3.connect(app.directory / "zhihu-qa.db")) as conn, conn:
        conn.execute("UPDATE creator_answers SET excerpt='',content=NULL")
    failed = analyze("medium")
    assert failed["state"] == "failed" and "正文或摘录" in failed["message"]
    assert app.request("/profile") == saved
    print(
        "PASS: four depths, same-domain replacements, excerpts without full bodies, empty materials preserve prior profile"
    )


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--core", type=Path, default=smoke.ROOT / "target/nsis-build/release/zhihu-qa-core.exe")
    args.add_argument("--ui", action="store_true")
    options = args.parse_args()
    prepare = agent.prepare_profile

    def capture(payload):
        prepared = prepare(payload)
        if "samples" in payload:
            batches.append(payload["samples"])
            written = "".join(prepared["blocks"])
            assert "短文" * 120 in written and "短文" * 121 not in written
        return prepared

    with (
        tempfile.TemporaryDirectory(prefix="zhihu-profile-") as folder,
        ThreadingHTTPServer(("127.0.0.1", 0), agent.Handler) as server,
        ThreadingHTTPServer(("127.0.0.1", 0), OfflineProxy) as offline,
    ):
        proxy = f"http://127.0.0.1:{offline.server_port}"
        for service in (server, offline):
            threading.Thread(target=service.serve_forever, daemon=True).start()
        try:
            with (
                patch.dict(
                    os.environ,
                    {
                        "HTTPS_PROXY": proxy,
                        "HTTP_PROXY": proxy,
                        "ALL_PROXY": proxy,
                        "NO_PROXY": "127.0.0.1,localhost",
                    },
                ),
                patch.object(agent.llm, "sync_catalog", return_value={}),
                patch.object(agent.llm, "chat_json", side_effect=model),
                patch.object(agent, "prepare_profile", side_effect=capture),
                patch.object(agent.Handler, "log_message", return_value=None),
            ):
                app = smoke.Smoke(options.core.resolve(), Path(folder), server)
                with app.core():
                    run_test(app, options.ui)
        finally:
            server.shutdown()
            offline.shutdown()


if __name__ == "__main__":
    main()
