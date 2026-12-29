"""Resolver startup must load current local policy/config without changing other runtimes."""
import importlib.util
import json
import os
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / 'scripts/resolver-codex.py'


class ResolverRuntimeTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('resolver_codex', SOURCE)
        self.runtime = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.runtime)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.policy = Path(self.tmp.name) / 'global.md'
        self.policy.write_text('- [decision-120225ef8c3cc816] 测试支付授权甲。\n- [other] 不相关规则。\n')
        self.env = {'PATH': '/usr/local/bin:/usr/bin', 'MOE_ACCEPTANCE_ACCOUNT_CATALOG': '/private/catalog.md',
                    'MOE_MIS_SSO_PASSWORD': 'never-put-in-argv', 'CODEX_HOME': '/existing/codex'}

    def launch(self, args):
        with patch.object(self.runtime.os, 'execve') as call:
            self.runtime.launch(args, self.env, policy_path=self.policy, codex='/existing/codex-bin',
                                node_dir='/verified/node/bin')
        return call.call_args.args

    def overrides(self, args):
        return dict(x.split('=', 1) for i, x in enumerate(args) if i and args[i - 1] == '-c')

    def test_existing_protocol_model_and_auth_environment_survive(self):
        binary, argv, env = self.launch(['app-server', '--stdio', '-m', 'gpt-6-luna'])
        self.assertEqual(binary, '/existing/codex-bin')
        self.assertEqual(argv[-4:], ['app-server', '--stdio', '-m', 'gpt-6-luna'])
        self.assertEqual(env['CODEX_HOME'], '/existing/codex')
        self.assertTrue(env['PATH'].startswith('/verified/node/bin:'))
        config = self.overrides(argv)
        self.assertEqual(json.loads(config['shell_environment_policy.set.PATH']), env['PATH'])
        self.assertEqual(json.loads(config['shell_environment_policy.set.ZDOTDIR']), str(SOURCE.with_name('resolver-shell')))
        self.assertEqual(json.loads(config['shell_environment_policy.set.MOE_RESOLVER_NODE_BIN']), '/verified/node/bin')
        self.assertEqual(json.loads(config['shell_environment_policy.set.MOE_ACCEPTANCE_ACCOUNT_CATALOG']), '/private/catalog.md')
        self.assertNotIn('never-put-in-argv', ' '.join(argv))
        self.assertNotIn('other', config['developer_instructions'])

    def test_multica_environment_allowlist_preserves_only_required_additions(self):
        home = Path(self.tmp.name) / 'codex-home'
        home.mkdir()
        (home / 'config.toml').write_text('[shell_environment_policy]\ninherit="all"\ninclude_only=["PATH", "HOME", "MULTICA_TOKEN"]\n')
        self.env['CODEX_HOME'] = str(home)
        _, args, _ = self.launch(['app-server'])
        allowed = json.loads(self.overrides(args)['shell_environment_policy.include_only'])
        self.assertEqual(set(allowed), {'PATH', 'HOME', 'MULTICA_TOKEN', 'ZDOTDIR',
                                       'MOE_RESOLVER_NODE_BIN', 'MOE_ACCEPTANCE_ACCOUNT_CATALOG'})
        self.assertNotIn('MOE_MIS_SSO_PASSWORD', allowed)
        self.assertNotIn('SLACK_BOT_TOKEN', allowed)

    def test_policy_is_read_again_for_each_launch(self):
        _, a, _ = self.launch(['--version'])
        self.policy.write_text('- [decision-120225ef8c3cc816] 测试支付授权乙。\n')
        _, b, _ = self.launch(['--version'])
        self.assertIn('授权甲', json.loads(self.overrides(a)['developer_instructions']))
        self.assertIn('授权乙', json.loads(self.overrides(b)['developer_instructions']))

    def test_missing_or_duplicate_authority_does_not_start_codex(self):
        for body in ['', '- [decision-120225ef8c3cc816] A\n- [decision-120225ef8c3cc816] B\n']:
            self.policy.write_text(body)
            with patch.object(self.runtime.os, 'execve') as call, self.assertRaises(ValueError):
                self.runtime.launch([], self.env, policy_path=self.policy)
            call.assert_not_called()

    def test_login_shell_keeps_node_after_changing_into_project(self):
        shell_dir = SOURCE.with_name('resolver-shell')
        env = {**os.environ, 'PATH': '/usr/local/bin:/usr/bin:/bin',
               'ZDOTDIR': str(shell_dir),
               'MOE_RESOLVER_NODE_BIN': '/Users/ricalei/.nvm/versions/node/v24.18.0/bin'}
        result = subprocess.run(['/bin/zsh', '-lc', 'cd /Users/ricalei/project/slack-multica-relay-next && node --version'],
                                env=env, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip().splitlines()[-1], 'v24.18.0')

    def test_no_catalog_is_not_replaced_by_an_invented_default(self):
        self.env.pop('MOE_ACCEPTANCE_ACCOUNT_CATALOG')
        _, args, _ = self.launch(['--version'])
        self.assertNotIn('shell_environment_policy.set.MOE_ACCEPTANCE_ACCOUNT_CATALOG', self.overrides(args))


if __name__ == '__main__':
    unittest.main()
