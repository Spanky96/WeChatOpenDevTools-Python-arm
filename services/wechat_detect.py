"""Classify a running build without falling back to a different runtime."""
import re
import subprocess

from services.version_config import load_versions

_CLIENT = re.compile(r'(?:^|\s)--client_version=([^\s]*)')
_UNIFIED = re.compile(r'UnifiedPCMacWechat\(0x([a-fA-F0-9]{1,8})\)')
_CLASSIC = re.compile(r'MacWechat/[\d.]+\(0x([a-fA-F0-9]{1,8})\)')


def _ps_output():
    try:
        return subprocess.run(['ps', 'ax', '-o', 'pid=,command='], check=True,
                              capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None


def _processes(ps_text):
    text = ps_text if ps_text is not None else _ps_output()
    for line in (text or '').splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) == 2 and parts[0].isdigit():
            yield int(parts[0]), parts[1]


def find_wechatappex(ps_text=None):
    for pid, cmd in _processes(ps_text):
        if (re.search(r'/MacOS/WeChatAppEx(?:\s|$)', cmd) and
                '--type=' not in cmd and 'crashpad' not in cmd):
            return pid, cmd
    return None, None


def find_wechat_main(ps_text=None):
    """Return the desktop WeChat process when its AppEx child is idle."""
    for pid, cmd in _processes(ps_text):
        if cmd.split(None, 1)[0] == '/Applications/WeChat.app/Contents/MacOS/WeChat':
            return pid, cmd
    return None, None


def command_for_pid(pid):
    if not pid:
        return ''
    try:
        return subprocess.run(['ps', '-p', str(pid), '-o', 'command='], check=True,
                              capture_output=True, text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return ''


def version_signals(cmd):
    """Reject malformed or conflicting identity rather than guessing a build."""
    text = cmd or ''
    values = _CLIENT.findall(text)
    if '--client_version' in text and (len(values) != 1 or not re.fullmatch(
            r'[1-9][0-9]{0,9}', values[0]) or int(values[0]) > 0xffffffff):
        return None, None
    client = format(int(values[0]), 'x') if values else None
    if 'UnifiedPCMacWechat' in text:
        tokens = _UNIFIED.findall(text)
        if len(tokens) != 1 or (client and client != tokens[0].lower()):
            return None, None
        return client, tokens[0].lower()
    classic = _CLASSIC.search(text)
    return client, classic.group(1).lower() if classic else None


def extract_version_id(cmd, known_ids=frozenset()):
    """The MacWechat/3.x string in modern command lines is a frozen UA."""
    client, ua = version_signals(cmd)
    if not client and not ua:
        return None
    if 'UnifiedPCMacWechat' in cmd:
        return ua if ua.startswith('f') else None
    if client and client.startswith('f') and len(client) == 8:
        return client
    if ua and not ua.startswith('13'):
        return None
    return ua if ua in known_ids else client or ua


def all_known_ids(configs_dir=None):
    return set(load_versions(configs_dir))


def legacy_version_ids(configs_dir=None):
    return {version for version, profile in load_versions(configs_dir).items()
            if profile.get('flow') == 'legacy'}


def detect_flow(ps_text=None, configs_dir=None):
    """A missing or unrecognized build must never start native helpers."""
    if ps_text is None:
        ps_text = _ps_output()
        if ps_text is None:
            ps_text = _ps_output() or ''
    pid, cmd = find_wechatappex(ps_text)
    if pid is None:
        return {'flow': 'waiting', 'version': None, 'pid': None}
    versions = load_versions(configs_dir)
    version = extract_version_id(cmd, versions)
    flow = versions.get(version, {}).get('flow')
    if flow not in ('legacy', 'new'):
        flow = 'unsupported'
    return {'flow': flow, 'version': version, 'pid': pid}
