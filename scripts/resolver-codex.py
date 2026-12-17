#!/usr/bin/env python3
"""Configuration-only Codex entrypoint for the designated local Bug Resolver."""
import json
import os
from pathlib import Path
import re
import sys
import tomllib

POLICY = Path('/Users/ricalei/.codex/decision-system/profiles/global.md')
CODEX = '/Users/ricalei/.local/bin/codex'
NODE_DIR = '/Users/ricalei/.nvm/versions/node/v24.18.0/bin'
SHELL_DIR = Path(__file__).with_name('resolver-shell')
RULE_ID = 'decision-120225ef8c3cc816'


def launch(args, env=None, *, policy_path=POLICY, codex=CODEX, node_dir=NODE_DIR):
    env = dict(os.environ if env is None else env)
    rules = re.findall(r'^- \[' + re.escape(RULE_ID) + r'\] .+$',
                       Path(policy_path).read_text(encoding='utf-8'), flags=re.MULTILINE)
    if len(rules) != 1:
        raise ValueError('Resolver requires exactly one canonical sandbox authorization rule')
    env['PATH'] = node_dir + os.pathsep + env.get('PATH', os.defpath)
    # Only non-secret configuration enters CLI overrides. Tokens remain in the environment.
    policy = ('Rica 的当前测试授权，来源：' + str(policy_path) + '\n' + rules[0] +
              '\n历史任务记录中的限制不覆盖当前授权；先核验测试模式、对象和影响范围，再执行范围内动作。')
    config = {'developer_instructions': policy, 'shell_environment_policy.set.PATH': env['PATH'],
              'shell_environment_policy.set.ZDOTDIR': str(SHELL_DIR),
              'shell_environment_policy.set.MOE_RESOLVER_NODE_BIN': node_dir}
    if env.get('MOE_ACCEPTANCE_ACCOUNT_CATALOG'):
        config['shell_environment_policy.set.MOE_ACCEPTANCE_ACCOUNT_CATALOG'] = env['MOE_ACCEPTANCE_ACCOUNT_CATALOG']
    # Multica's generated CODEX_HOME allowlist also filters explicit `set` values.
    # Preserve its keys; admit only these non-secret startup settings.
    home = Path(env.get('CODEX_HOME', str(Path.home() / '.codex')))
    settings = home / 'config.toml'
    if settings.is_file():
        with settings.open('rb') as file:
            allowed = tomllib.load(file).get('shell_environment_policy', {}).get('include_only')
        if allowed is not None:
            if not isinstance(allowed, list) or not all(isinstance(x, str) for x in allowed):
                raise ValueError('Invalid runtime environment allowlist')
            config['shell_environment_policy.include_only'] = list(dict.fromkeys(
                allowed + ['ZDOTDIR', 'MOE_RESOLVER_NODE_BIN', 'MOE_ACCEPTANCE_ACCOUNT_CATALOG']))
    overrides = [part for key, value in config.items()
                 for part in ('-c', key + '=' + json.dumps(value, ensure_ascii=True))]
    os.execve(codex, [codex, *overrides, *args], env)


if __name__ == '__main__':
    try:
        launch(sys.argv[1:])
    except (OSError, ValueError):
        print('Resolver startup failed: canonical policy or executable unavailable; no credentials logged.', file=sys.stderr)
        raise SystemExit(78)
