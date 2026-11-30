"""从 GitHub 最新正式 Release 生成官网和桌面更新共用的索引。"""

import json
import re
import sys

REPO = "LYOfficial/Zhihu-QA-Helper"


def release_index(release):
    tag = release["tag_name"]
    if release["draft"] or release["prerelease"] or not re.fullmatch(r"v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}", tag):
        raise ValueError("需要已发布的正式版本")
    setup = f"Zhihu-QA-Helper_{tag[1:]}_x64-setup.exe"
    assets = []
    for asset in release["assets"]:
        name = asset["name"]
        if name not in (setup, "SHA256SUMS.txt") or asset["state"] != "uploaded":
            continue
        url = f"https://github.com/{REPO}/releases/download/{tag}/{name}"
        if asset["browser_download_url"] != url or asset["size"] <= 0:
            raise ValueError("发布附件的地址或大小不匹配")
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", asset.get("digest") or ""):
            raise ValueError("发布附件缺少 GitHub 校验值")
        assets.append({key: asset[key] for key in ("name", "state", "size", "digest", "browser_download_url")})
    if not any(asset["name"] == setup for asset in assets):
        raise ValueError("正式版本缺少 Windows x64 安装包")
    return {"tag_name": tag, "draft": False, "prerelease": False, "assets": assets}


if __name__ == "__main__":
    print(json.dumps(release_index(json.load(sys.stdin)), indent=2))
