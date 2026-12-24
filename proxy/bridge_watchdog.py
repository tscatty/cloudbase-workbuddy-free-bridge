# -*- coding: utf-8 -*-
"""桥接看门狗：盯着 8788 和小程序 worker，掉了就自己拉回来。

用法：
    python bridge_watchdog.py            # 前台常驻，每 20 秒体检一次
    python bridge_watchdog.py --once     # 只查一次（给计划任务用）
    python bridge_watchdog.py --install  # 注册为开机自启（计划任务）

它能处理的三类故障：
    1. 8788 进程没了        -> 自动重新拉起（沙箱外）
    2. 桥接小程序窗口关了    -> 只会告警，无法代劳；用 mcp_call.py 可尝试重开
    3. worker 卡死          -> 连续 3 次心跳超时判定掉线，告警

日志写到 watchdog.log，同时弹 Windows 通知（失败就只写日志）。
"""
import json
import os
import subprocess
import sys
import time
import urllib.request
from datetime import datetime
from pathlib import Path

PROXY_DIR = Path(__file__).resolve().parent
LOG_FILE = PROXY_DIR / "watchdog.log"
STATE_FILE = PROXY_DIR / "watchdog.state.json"
PORT = int(os.environ.get("BRIDGE_PORT", "8788"))
CHECK_INTERVAL = 20
WORKER_OFFLINE_LIMIT = 3   # 连续 3 次（约 60 秒）无心跳才告警，避免误报

sys.path.insert(0, str(PROXY_DIR))


def log(msg):
    line = f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {msg}"
    print(line, flush=True)
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def notify(title, body):
    """Windows 气泡通知；失败静默降级为只写日志。"""
    try:
        ps = (
            "[reflection.assembly]::loadwithpartialname('System.Windows.Forms')|Out-Null;"
            "[reflection.assembly]::loadwithpartialname('System.Drawing')|Out-Null;"
            "$n=New-Object System.Windows.Forms.NotifyIcon;"
            "$n.Icon=[System.Drawing.SystemIcons]::Warning;$n.Visible=$true;"
            f"$n.ShowBalloonTip(8000,'{title}','{body}','Warning');"
            "Start-Sleep -Seconds 9;$n.Dispose()"
        )
        subprocess.Popen(["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps],
                         creationflags=0x08000000)
    except Exception:
        pass


def status():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/__bridge/status", timeout=4) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def load_state():
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {"worker_miss": 0}


def save_state(s):
    try:
        STATE_FILE.write_text(json.dumps(s, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def restart_proxy():
    import start_free_bridge as sfb
    sfb.kill_stale_8788()
    mode = sfb.spawn_detached_8788()
    for _ in range(24):
        time.sleep(0.5)
        if status():
            return True, mode
    return False, mode


def check_once(state):
    st = status()

    if st is None:
        log("8788 无响应，准备重启 ...")
        ok, mode = restart_proxy()
        if ok:
            log(f"8788 已重启成功（{mode}）")
            notify("桥接已自动恢复", "8788 反代之前掉线，已重新拉起。若小程序窗口已关，请重新打开桥接小程序。")
        else:
            log("8788 重启失败，请看 proxy-bg.log")
            notify("桥接恢复失败", "8788 反代拉不起来，需要人工看 proxy-bg.log")
        return

    workers = st.get("workers", [])
    online = [w for w in workers if w.get("online")]
    stats = st.get("stats", {})

    if not online:
        state["worker_miss"] = state.get("worker_miss", 0) + 1
        log(f"小程序 worker 无心跳（第 {state['worker_miss']} 次）"
            f" queued={st.get('queued')} 累计失败={stats.get('failed')}")
        if state["worker_miss"] == WORKER_OFFLINE_LIMIT:
            notify("桥接小程序掉线", "8788 在跑但没小程序轮询。请打开微信开发者工具里的桥接小程序窗口。")
    else:
        if state.get("worker_miss", 0) >= WORKER_OFFLINE_LIMIT:
            log("小程序 worker 已恢复心跳")
            notify("桥接已恢复", "桥接小程序重新上线。")
        state["worker_miss"] = 0
        log(f"正常：8788 在线，worker {len(online)}/{len(workers)} 在线，"
            f"队列 {st.get('queued')}，累计 成功{stats.get('completed')}/失败{stats.get('failed')}")

    save_state(state)


def install_autostart():
    """把看门狗注册成登录后自启的计划任务。"""
    py = sys.executable
    script = Path(__file__).resolve()
    name = "WorkBuddyCloudBaseBridgeWatchdog"
    cmd = f'"{py}" "{script}"'
    ps = (
        f"$a=New-ScheduledTaskAction -Execute '{py}' -Argument '\"{script}\"';"
        f"$t=New-ScheduledTaskTrigger -AtLogOn;"
        f"$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1);"
        f"Register-ScheduledTask -TaskName '{name}' -Action $a -Trigger $t -Settings $s -Force"
    )
    r = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True)
    print(r.stdout.strip() or r.stderr.strip())
    if r.returncode == 0:
        print(f"已注册计划任务 {name}（登录后自动启动看门狗）")
        print(f"手动命令：\n  {cmd}")
    else:
        print("注册失败，可手动把上面的命令放进『启动』文件夹或任务计划程序。")


def main():
    if "--install" in sys.argv:
        install_autostart()
        return
    state = load_state()
    if "--once" in sys.argv:
        check_once(state)
        return
    log(f"看门狗启动（每 {CHECK_INTERVAL}s 一次，连续 {WORKER_OFFLINE_LIMIT} 次无心跳告警）")
    while True:
        try:
            check_once(state)
        except Exception as e:
            log(f"检查异常: {e!r}")
        time.sleep(CHECK_INTERVAL)


if __name__ == "__main__":
    main()
