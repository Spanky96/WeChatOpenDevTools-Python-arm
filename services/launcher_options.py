"""Validate launch options before any service is started."""
import argparse

DEFAULT_DASHBOARD = 8777
DEFAULT_CHII = 8780
RESERVED_PORTS = frozenset((8778, 8779, 9333, 9421, 9422))


def parse_options(argv, description):
    parser = argparse.ArgumentParser(description=description, allow_abbrev=False)
    parser.add_argument('--web-port', type=int, default=DEFAULT_CHII, help='Chii 服务端口')
    parser.add_argument('--mode', choices=('direct', 'bridge'), help='4.x 的调试通道，默认 direct')
    parser.add_argument('-p', '--pid', type=int, help='仅限旧版 3.8.x 进程')
    parser.add_argument('--version', help='核对 -p 指定进程的旧版配置标识，不能覆盖版本')
    parser.add_argument('--dashboard-port', type=int, default=DEFAULT_DASHBOARD,
                        help='后台端口（默认 8777）')
    options = parser.parse_args(argv)
    ports = (options.web_port, options.dashboard_port)
    if any(not 1024 <= p <= 65535 or p in RESERVED_PORTS for p in ports) or ports[0] == ports[1]:
        parser.error('请指定不重复、未占用的服务端口（1024..65535）')
    if options.pid is not None and options.pid <= 0:
        parser.error('PID 必须为正整数')
    if options.version is not None and options.pid is None:
        parser.error('--version 必须与 -p 一起使用')
    return parser, options
