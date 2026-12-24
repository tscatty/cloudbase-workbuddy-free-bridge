# -*- coding: utf-8 -*-
"""一键启动 / 自检「WorkBuddy 吃 CloudBase 成长计划免费 Token」小程序桥接链路。

用法：
    python start_free_bridge.py            # 启动并自检（推荐）
    python start_free_bridge.py --doctor   # 只体检，不改动任何东西

链路：
    WorkBuddy -> http://127.0.0.1:8788/v1  (server.js 桥接队列)
              -> 微信开发者工具里的桥接小程序长轮询 /__bridge/poll
              -> wx.cloud.extend.AI.createModel('cloudbase')
              -> 结果回传 8788 -> 返回 WorkBuddy

启动后必须保持：① 8788 进程在线 ② 微信开发者工具保持登录 ③ 桥接小程序窗口打开（最小化可）。

环境变量（都可选，不设则自动探测）：
    NODE_EXE    node 可执行文件路径
    PY_EXE      跑 mcp_call.py 的 python（需装 pywin32 才走得动沙箱外拉起）
    MP_PROJECT  桥接小程序项目目录
    MCP_CALL    mcp_call.py 的绝对路径（可选，用于自动打开小程序窗口）
"""
import ctypes
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

PROXY_DIR = Path(__file__).resolve().parent
SERVER_JS = PROXY_DIR / "server.js"
CONFIG_JSON = PROXY_DIR / "config.json"
CONFIG_EXAMPLE = PROXY_DIR / "config.example.json"
PORT = int(os.environ.get("BRIDGE_PORT", "8788"))

# 小程序项目目录：默认取仓库里同级的 miniprogram/，也允许用环境变量覆盖
MP_PROJECT = Path(os.environ.get("MP_PROJECT")
                  or (PROXY_DIR.parent / "miniprogram"))

# mcp_call.py：可选，用于自动拉起小程序窗口；没有就提示手动打开
MCP_CALL = os.environ.get("MCP_CALL", "")

IDE_USER_DATA = Path(os.environ.get("IDE_USER_DATA")
                     or (Path.home() / "AppData/Local/微信开发者工具/User Data"))


# ------------------------------------------------------------ 运行时探测

def find_node():
    """找 node 可执行文件：环境变量 -> PATH -> 常见安装位置。"""
    env = os.environ.get("NODE_EXE")
    if env and Path(env).exists():
        return env
    which = shutil.which("node")
    if which:
        return which
    for cand in [
        Path.home() / ".workbuddy-ai/binaries/node/versions",
        Path("C:/Program Files/nodejs/node.exe"),
        Path("C:/Program Files (x86)/nodejs/node.exe"),
    ]:
        if cand.is_dir():
            for exe in sorted(cand.glob("*/node.exe"), reverse=True):
                return str(exe)
        elif cand.exists():
            return str(cand)
    return "node"


def find_py():
    """找跑 mcp_call.py 用的 python（优选装了 pywin32 的）。"""
    env = os.environ.get("PY_EXE")
    if env and Path(env).exists():
        return env
    for cand in [
        Path.home() / "AppData/Local/Programs/Python/Python311/python.exe",
        Path("C:/Program Files/Python311/python.exe"),
    ]:
        if cand.exists():
            return str(cand)
    return sys.executable


NODE = find_node()
PY_EXE = find_py()


# ---------------------------------------------------------------- 基础探测

def http_get(url, timeout=4):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", errors="replace")
    except Exception as e:
        return None, str(e)


def port_open(port, host="127.0.0.1"):
    s = socket.socket()
    s.settimeout(0.4)
    try:
        return s.connect_ex((host, port)) == 0
    finally:
        s.close()


def bridge_status():
    code, body = http_get(f"http://127.0.0.1:{PORT}/__bridge/status")
    if code != 200:
        return None
    try:
        return json.loads(body)
    except Exception:
        return None


def ide_service_port():
    """从 User Data 下的 Default/.ide 读开发者工具 CLI 服务端口。"""
    if not IDE_USER_DATA.exists():
        return None
    for ide_file in IDE_USER_DATA.glob("*/*/.ide"):
        try:
            txt = ide_file.read_text(encoding="utf-8", errors="replace").strip()
            if txt.isdigit():
                return int(txt)
        except Exception:
            continue
    return None


def ide_running():
    """开发者工具主进程是否在跑（不依赖 wmic）。"""
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq 微信开发者工具.exe", "/FO", "CSV", "/NH"],
            capture_output=True,
        ).stdout.decode("gbk", errors="replace")
        return "微信开发者工具" in out
    except Exception:
        return None


# ---------------------------------------------------------------- 启动能力

def spawn_detached_8788():
    """在沙箱外把 8788 拉起来。优先 WMI（能脱离当前 Job Object），失败退回 Popen。"""
    logf = open(PROXY_DIR / "proxy-bg.log", "ab")
    cmd = f'"{NODE}" "{SERVER_JS}"'
    try:
        import win32com.client  # 需要 pywin32
        locator = win32com.client.Dispatch("WbemScripting.SWbemLocator")
        svc = locator.ConnectServer(".", "root\\cimv2")
        proc = svc.Get("Win32_Process")
        proc._FlagAsMethod("Create")
        ret = proc.Create(cmd, str(PROXY_DIR), None)
        if ret == 0:
            return "WMI"
    except Exception:
        pass
    flags = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED | NEW_GROUP | NO_WINDOW
    subprocess.Popen(
        [NODE, str(SERVER_JS)], cwd=str(PROXY_DIR),
        creationflags=flags, stdout=logf, stderr=logf, close_fds=True,
    )
    return "Popen"


def kill_stale_8788():
    """干掉会占用本端口的旧 server.js 进程（只杀本目录的，用 PID 精确终止）。"""
    try:
        import win32com.client
        wmi = win32com.client.GetObject("winmgmts:root\\cimv2")
        killed = []
        for p in wmi.ExecQuery("SELECT ProcessId,Name,CommandLine FROM Win32_Process WHERE Name='node.exe'"):
            cmd = p.CommandLine or ""
            if str(SERVER_JS) in cmd:
                k32 = ctypes.windll.kernel32
                h = k32.OpenProcess(1, False, int(p.ProcessId))
                if h:
                    k32.TerminateProcess(h, 0)
                    k32.CloseHandle(h)
                    killed.append(int(p.ProcessId))
        return killed
    except Exception:
        return []


def open_bridge_window():
    if not MCP_CALL or not Path(MCP_CALL).exists():
        return None, ("未配置 MCP_CALL，请手动用微信开发者工具打开小程序项目：" + str(MP_PROJECT))
    try:
        out = subprocess.run(
            [PY_EXE, MCP_CALL, "open_project_window",
             "--args-json", json.dumps({"project": str(MP_PROJECT)}, ensure_ascii=False)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=150,
        )
        return out.stdout.strip(), None
    except Exception as e:
        return None, f"打开项目窗口失败：{e}"


# ---------------------------------------------------------------- 主流程

def ensure_config():
    """config.json 不存在就从 example 拷一份。"""
    if not CONFIG_JSON.exists() and CONFIG_EXAMPLE.exists():
        shutil.copyfile(CONFIG_EXAMPLE, CONFIG_JSON)
        return "已从 config.example.json 生成 config.json，请先填入你的 apiKey"
    return None


def ensure_proxy(wait_s=12):
    st = bridge_status()
    if st:
        return True, "已在运行"
    killed = kill_stale_8788()
    mode = spawn_detached_8788()
    for _ in range(int(wait_s / 0.5)):
        time.sleep(0.5)
        if bridge_status():
            return True, f"已启动（{mode}）" + (f"，清掉旧进程 {killed}" if killed else "")
    return False, "启动失败，看 proxy-bg.log"


def wait_worker_online(wait_s=45):
    """等桥接小程序开始轮询。返回 (online, 最后一次状态)。"""
    last = None
    for _ in range(int(wait_s / 1.5)):
        last = bridge_status()
        if last:
            for w in last.get("workers", []):
                if w.get("online"):
                    return True, last
        time.sleep(1.5)
    return False, last


def doctor():
    print("=" * 62)
    print("CloudBase 免费额度桥接 · 体检报告")
    print("=" * 62)
    problems = []

    ok = SERVER_JS.exists()
    print(f"[{'OK ' if ok else 'FAIL'}] server.js        {SERVER_JS}")
    if not ok:
        problems.append("server.js 不存在")

    print(f"[{'OK ' if NODE else 'WARN'}] node             {NODE}")

    ok = Path(MP_PROJECT, "bridge.js").exists() and Path(MP_PROJECT, "app.js").exists()
    print(f"[{'OK ' if ok else 'FAIL'}] 桥接小程序       {MP_PROJECT}")
    if not ok:
        problems.append("桥接小程序文件缺失（检查 miniprogram/ 目录）")

    cfg = {}
    try:
        cfg = json.loads(CONFIG_JSON.read_text(encoding="utf-8"))
    except Exception:
        pass
    has_key = bool(cfg.get("apiKey")) and "这里填" not in str(cfg.get("apiKey", ""))
    print(f"[{'OK ' if has_key else 'WARN'}] config.json       apiKey={'已填' if has_key else '未填（仅桥接模式可先不填）'}")
    print(f"[{'OK ' if cfg.get('bridge') else 'WARN'}] bridge 开关      config.json bridge={cfg.get('bridge')}")
    if cfg.get("bridge") is False:
        problems.append("config.json 里 bridge=false，桥接模式没开")

    ok = port_open(PORT)
    print(f"[{'OK ' if ok else 'FAIL'}] {PORT} 端口        {'监听中' if ok else '未监听'}")
    if not ok:
        problems.append(f"{PORT} 未启动")

    st = bridge_status()
    if st:
        print(f"[OK ] 桥接模式       bridgeMode={st.get('bridgeMode')} "
              f"queued={st.get('queued')} stats={st.get('stats')}")
        workers = st.get("workers", [])
        online = [w for w in workers if w.get("online")]
        print(f"[{'OK ' if online else 'FAIL'}] 小程序 worker   "
              f"在线 {len(online)}/{len(workers)} 个" + (f" {[w['id'] for w in online]}" if online else ""))
        if not online:
            problems.append("没有小程序在轮询：确认开发者工具已登录且桥接小程序窗口处于打开状态")
    else:
        print("[FAIL] 桥接状态接口   无法访问 /__bridge/status")
        problems.append("桥接状态接口不可达")

    ide_port = ide_service_port()
    print(f"[{'OK ' if ide_port else 'WARN'}] 开发者工具端口   {ide_port or '未找到 .ide'}")
    if not ide_port:
        problems.append("开发者工具 CLI 服务端口未开启（设置 -> 安全设置 -> 服务端口）")

    print("-" * 62)
    if problems:
        print("发现 %d 个问题：" % len(problems))
        for i, p in enumerate(problems, 1):
            print(f"  {i}. {p}")
    else:
        print("全部正常。WorkBuddy 里直接用 hy4 / hy4-flash / deepseek-v4.1-flash 即可。")
    print("=" * 62)
    return not problems


def main():
    if "--doctor" in sys.argv or "-d" in sys.argv:
        sys.exit(0 if doctor() else 1)

    note = ensure_config()
    if note:
        print("  " + note)

    print("正在启动桥接链路 ...")
    ok, msg = ensure_proxy()
    print(f"  {PORT} 反代：", msg)
    if not ok:
        doctor()
        sys.exit(1)

    ide_port = ide_service_port()
    if not ide_port:
        print("  警告：没找到开发者工具的 .ide 端口文件；若桥接没上线，"
              "请在开发者工具「设置 -> 安全设置」里开启服务端口。")

    if not ide_running():
        print("  警告：没检测到微信开发者工具在运行，请先打开它并扫码登录。")

    out, err = open_bridge_window()
    if err:
        print("  " + err)
    else:
        print("  桥接小程序窗口：", (out or "").splitlines()[0][:120] if out else "已请求打开")

    print("  等待小程序开始轮询（最多 45 秒）...")
    online, st = wait_worker_online(45)
    if online:
        print("  桥接已就绪，worker 在线：")
        for w in st.get("workers", []):
            if w.get("online"):
                print(f"    - {w['id']}（{w.get('lastSeenAgoMs')}ms 前心跳，已处理 {w.get('claimed')} 单）")
        print()
        print("搞定。WorkBuddy 里直接选模型 hy4 / hy4-flash / deepseek-v4.1-flash 即可。")
        print("保持微信开发者工具登录，桥接小程序窗口别关（最小化可以）。")
    else:
        print("  45 秒内没等到小程序轮询，走一遍体检定位：")
        doctor()
        sys.exit(1)


if __name__ == "__main__":
    main()
