#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CloudBase API Key 体检器。

直接向上游网关发探针，判定一个 Key 到底能不能用、属于哪个环境、什么状态。
不改任何文件，纯只读探测。

用法：
  python probe-key.py "<APIKey>"
  python probe-key.py --file key.txt
  python probe-key.py --from-config "C:/path/cloudbase-proxy/config.json"

退出码：0 可用 / 2 额度或鉴权问题 / 3 网络或参数问题
"""
import argparse
import base64
import json
import ssl
import sys
import urllib.error
import urllib.request

SDK_UA = 'adapter-node/@cloudbase/js-sdk/3.10.4'
CTX = ssl.create_default_context()


def decode_payload(key):
    try:
        seg = key.split('.')[1]
        seg += '=' * (-len(seg) % 4)
        return json.loads(base64.urlsafe_b64decode(seg))
    except Exception:
        return {}


def probe(key, model='hy4'):
    p = decode_payload(key)
    aud = p.get('aud') or ''
    info = {
        'env_id': aud,
        'project_id': p.get('project_id'),
        'is_system_admin': p.get('is_system_admin'),
        'exp': p.get('exp'),
        'key_len': len(key),
        'key_tail': key[-4:],
    }
    if not aud:
        info['verdict'] = 'FAIL: aud 解析失败，Key 不是有效的 CloudBase API Key'
        return info

    upstream = f'https://{aud}.api.tcloudbasegateway.com'
    body = {
        'model': model,
        'stream': True,
        'max_tokens': 1,
        'messages': [{'role': 'user', 'content': 'Reply with OK.'}],
    }
    req = urllib.request.Request(
        upstream + '/v1/ai/cloudbase/chat/completions',
        data=json.dumps(body).encode('utf-8'),
        headers={
            'Authorization': f'Bearer {key}',
            'Content-Type': 'application/json',
            'Accept': 'text/event-stream',
            'User-Agent': SDK_UA,
            'X-SDK-Version': '@cloudbase/js-sdk/3.10.4',
            'X-TCB-Region': 'ap-shanghai',
        },
        method='POST',
    )
    info['upstream'] = upstream
    try:
        with urllib.request.urlopen(req, timeout=40, context=CTX) as resp:
            raw = resp.read(4096).decode('utf-8', 'replace')
            info['status'] = resp.status
            info['first_bytes'] = raw[:300]
            info['verdict'] = 'OK: Key 可用'
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', 'replace')
        info['status'] = e.code
        info['error_body'] = raw[:400]
        code = ''
        try:
            code = json.loads(raw).get('code', '') or ''
        except Exception:
            pass
        info['code'] = code
        if e.code == 429:
            if 'EXCEED_TOKEN_QUOTA_LIMIT' in (code or ''):
                info['verdict'] = '额度耗尽 (EXCEED_TOKEN_QUOTA_LIMIT): ' + raw[:160]
                info['advice'] = ('额度已耗尽（Key 本身未过期）。本地反代属非允许来源，'
                                  '需资源点套餐且有可用套餐额度；换 Key 不换环境通常无效。')
            elif 'EXCEED_CONCURRENT_REQUEST_LIMIT' in (code or ''):
                info['verdict'] = '并发撞顶 (EXCEED_CONCURRENT_REQUEST_LIMIT): ' + raw[:160]
                info['advice'] = '等几秒重试即可，与额度无关。'
            else:
                info['verdict'] = '429: ' + raw[:160]
        elif code == 'AI_CHANNEL_NOT_ALLOWED':
            info['verdict'] = '来源被拒 (403 AI_CHANNEL_NOT_ALLOWED): 当前来源不能消耗成长计划免费额度，Key 本身有效'
            info['advice'] = ('2026-12-24 起全面收紧：WorkBuddy、脚本、直接 HTTP 均为非允许来源。'
                              '本地反代继续用必须同时满足：1) 环境升级为资源点套餐；'
                              '2) AI 控制台启用对应模型；调用改扣套餐额度。'
                              '免费额度只限小程序 wx.cloud.extend.AI、小程序调云函数/云托管（带 user）、云开发控制台。')
        elif e.code == 401 or e.code == 403:
            info['verdict'] = f'鉴权被拒 ({e.code}): ' + raw[:160]
            info['advice'] = '检查 Key 是否复制完整、是否为 api_key 类型（不是 publish_key）。'
        else:
            info['verdict'] = f'HTTP {e.code}: ' + raw[:200]
    except Exception as e:
        info['verdict'] = f'请求异常: {type(e).__name__}: {e}'
    return info


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('key', nargs='?', help='API Key 字符串')
    ap.add_argument('--file', help='从文件读 Key（首行非空）')
    ap.add_argument('--from-config', help='从 config.json 读 apiKey')
    ap.add_argument('--model', default='hy4')
    args = ap.parse_args()

    key = None
    if args.key:
        key = args.key.strip()
    elif args.file:
        with open(args.file, encoding='utf-8-sig') as f:
            key = f.readline().strip()
    elif args.from_config:
        with open(args.from_config, encoding='utf-8-sig') as f:
            key = json.load(f).get('apiKey', '').strip()
    if not key:
        print('需要提供 Key：位置参数 / --file / --from-config 三选一')
        return 3

    info = probe(key, args.model)
    print('=== Key 体检结果 ===')
    for k in ('env_id', 'project_id', 'is_system_admin', 'exp', 'key_len', 'key_tail', 'upstream', 'status', 'code'):
        if k in info:
            print(f'  {k:16}= {info[k]}')
    print(f'  verdict          = {info.get("verdict")}')
    if info.get('advice'):
        print(f'  advice          = {info["advice"]}')
    for k in ('error_body', 'first_bytes'):
        if k in info:
            print(f'  {k}:\n    {info[k]}')
    v = info.get('verdict', '')
    if v.startswith('OK'):
        return 0
    if '429' in v or '401' in v or '403' in v:
        return 2
    return 3


if __name__ == '__main__':
    sys.exit(main())
