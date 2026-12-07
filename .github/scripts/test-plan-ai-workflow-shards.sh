#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
python3 -B - "$repo_root" <<'PY'
import ast
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

repo = Path(sys.argv[1])
prefix = '.github/scripts/'
source = repo / prefix / 'plan-ai-workflow-shards.py'
spec = importlib.util.spec_from_file_location('planner', source)
planner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(planner)

actual = sorted(prefix + path.name for path in (repo / prefix).glob('test-*.sh'))

# Historical synthetic inventory, independent of the live fixture set.
historical = sorted(
    [prefix + name for name in (
        'test-product-npm-production-session.sh',
        'test-npm-network-sources.sh',
        'test-product-npm-bootstrap-preparation.sh',
        'test-npm-offline-ci.sh',
        'test-npm-registry-lock.sh',
        'test-plan-ai-workflow-shards.sh',
        'test-validate-codex-usage-identity.sh',
        'test-validate-codex-usage-stream.sh',
        'test-build-codex-usage-evidence.sh',
        'test-systemd-transient-lifecycle.sh',
        'test-select-codex-usage-journal.sh',
        'test-trusted-main-npm-bootstrap.sh',
        'test-collect-codex-usage-evidence.sh',
        'test-extract-codex-rollout-usage.sh',
        'test-prepare-ai-resume-handoff.sh',
        'test-inspect-ai-handoff-ownership.sh',
        'test-consume-ai-resume-handoff.sh',
    )]
    + [prefix + f'test-historical-{i:02d}.sh' for i in range(1, 74)]
)

consumer_checkpoint = [path for path in historical if path != prefix + 'test-consume-ai-resume-handoff.sh']
prepared_checkpoint = [path for path in consumer_checkpoint if path not in (
    prefix + 'test-prepare-ai-resume-handoff.sh',
    prefix + 'test-inspect-ai-handoff-ownership.sh')]
checkpoint_1061 = [path for path in prepared_checkpoint if path != prefix + 'test-extract-codex-rollout-usage.sh']
checkpoint_796 = [path for path in checkpoint_1061 if path != prefix + 'test-collect-codex-usage-evidence.sh']
checkpoint_792 = [path for path in checkpoint_796 if path != prefix + 'test-trusted-main-npm-bootstrap.sh']
checkpoint_789 = [path for path in checkpoint_792 if path != prefix + 'test-select-codex-usage-journal.sh']
checkpoint_783 = [path for path in checkpoint_789 if path != prefix + 'test-systemd-transient-lifecycle.sh']
stream_inventory = [path for path in checkpoint_783 if path != prefix + 'test-build-codex-usage-evidence.sh']
identity_inventory = [path for path in stream_inventory if path != prefix + 'test-validate-codex-usage-stream.sh']
checkpoint = [path for path in identity_inventory if path != prefix + 'test-validate-codex-usage-identity.sh']
previous = [path for path in checkpoint if path != prefix + 'test-plan-ai-workflow-shards.sh']
assert len(previous) == 78 and len(checkpoint) == 79 and len(identity_inventory) == 80
assert len(stream_inventory) == 81 and len(checkpoint_783) == 82 and len(checkpoint_789) == 83 and len(checkpoint_792) == 84
assert len(checkpoint_796) == 85 and len(checkpoint_1061) == 86 and len(prepared_checkpoint) == 87 and len(consumer_checkpoint) == 89 and len(historical) == 90
assert len(set(historical)) == 90
assert len(actual) == 58
assert set(planner.RUNTIME_HINTS) <= set(historical)
assert not set(planner.RUNTIME_HINTS) & set(actual)

def encode(paths):
    return b''.join(path.encode('utf-8') + b'\0' for path in paths)


def coverage(result, paths):
    assert set(result) == {'schema', 'version', 'policy', 'shard_count', 'shards'}
    assert result['schema'] == 'ai-workflow-shard-plan'
    assert type(result['version']) is int and result['version'] == 1
    assert result['policy'] == 'observed-lpt-v1'
    assert type(result['shard_count']) is int and result['shard_count'] == 2
    assert len(result['shards']) == 2
    for index, shard in enumerate(result['shards'], 1):
        assert set(shard) == {'id', 'fixtures'}
        assert type(shard['id']) is int and shard['id'] == index
        assert shard['fixtures'] and shard['fixtures'] == sorted(set(shard['fixtures']))
    a, b = (shard['fixtures'] for shard in result['shards'])
    assert not set(a) & set(b)
    assert set(a) | set(b) == set(paths)
    assert len(a) + len(b) == len(paths)
    return a, b


def rejected(data):
    try:
        planner.plan(data)
    except (ValueError, UnicodeError):
        pass
    else:
        raise AssertionError('invalid input/assignment accepted')

# Preserve the historical synthetic inventory proofs.
for paths in (previous, checkpoint, identity_inventory, stream_inventory, checkpoint_783, checkpoint_789, checkpoint_792, checkpoint_796, checkpoint_1061, prepared_checkpoint, consumer_checkpoint, historical):
    result = planner.plan(encode(paths))
    a, b = coverage(result, paths)
    for reordered in (paths[::-1], paths[::2] + paths[1::2], paths[1:] + paths[:1]):
        assert planner.plan(encode(reordered)) == result
    # The two largest observed poles must be on different shards. Approximate
    # weights are an efficiency assertion only, never an eligibility oracle.
    heavy = prefix + 'test-product-npm-production-session.sh'
    second = prefix + 'test-npm-network-sources.sh'
    assert (heavy in a) != (second in a)
    observed = {
        heavy: 171.7, second: 56.4,
        prefix + 'test-product-npm-bootstrap-preparation.sh': 34.6,
        prefix + 'test-npm-offline-ci.sh': 30.4,
        prefix + 'test-npm-registry-lock.sh': 26.7,
    }
    totals = [sum(observed.get(path, 3.0) for path in shard) for shard in (a, b)]
    assert max(totals) / sum(totals) < 0.55, totals

# Validate the live inventory independently of historical runtime hints.
result = planner.plan(encode(actual))
a, b = coverage(result, actual)
assert len(a) == len(b) == 29
for reordered in (actual[::-1], actual[::2] + actual[1::2], actual[1:] + actual[:1]):
    assert planner.plan(encode(reordered)) == result

small = [prefix + 'test-' + name + '.sh' for name in ('a', 'b', 'c', 'd')]
equal = planner.plan(encode(small))
assert coverage(equal, small) == (small[::2], small[1::2])
coverage(planner.plan(encode(small[:2])), small[:2])
unknown = prefix + 'test-future-unobserved.sh'
coverage(planner.plan(encode(actual + [unknown])), actual + [unknown])
with patch.object(planner, 'RUNTIME_HINTS', {}):
    a, b = coverage(planner.plan(encode(actual + [unknown])), actual + [unknown])
    assert abs(len(a) - len(b)) <= 1
with patch.object(planner, 'RUNTIME_HINTS', {small[0]: 999999}):
    coverage(planner.plan(encode(actual)), actual)  # A stale hint cannot add a fixture.

bad_paths = (
    '/.github/scripts/test-a.sh', './.github/scripts/test-a.sh',
    '.github/../scripts/test-a.sh', '.github//scripts/test-a.sh',
    prefix + '../test-a.sh', prefix + 'test-../a.sh', prefix + 'test-a/../b.sh',
    prefix + 'test-dir/a.sh', prefix + 'test-a.sh/', prefix + 'test-a.sh\\',
    prefix + 'test-a\\b.sh', prefix + 'test-.sh', prefix + 'other.sh',
    prefix + 'test-a.py', 'test-a.sh', '',
)
invalid = [encode([small[0], path]) for path in bad_paths]
invalid += [b'', b'\0', encode(small[:1]), encode(small + small[:1]),
            encode(small)[:-1], encode(small) + b'\0', encode(small) + b'tail',
            b'\xff\0' + encode(small), encode(small) + b'\xc0\x80\0']
for data in invalid + [None, 'text', [], bytearray(encode(small))]:
    rejected(data)
rejected(encode([small[0], prefix + 'test-a\0b.sh']))

# Internal contradictions never reach stdout as a success record.
for broken in ([small[:2], small[1:]], [small[:2], small[3:]],
               [small, []], [small[:1], small[1:3], small[3:]],
               [small[:2], small[2:] + [unknown]],
               [small[:2][::-1], small[2:]], None, [small, 'invalid']):
    with patch.object(planner, 'assign', return_value=broken):
        rejected(encode(small))
        output, error = io.StringIO(), io.StringIO()
        with patch.object(sys, 'argv', [str(source)]), \
             patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(encode(small)))), \
             contextlib.redirect_stdout(output), contextlib.redirect_stderr(error):
            assert planner.main() == 1
        assert not output.getvalue() and error.getvalue()
for hints in (None, {small[0]: 0}, {small[0]: -1}, {small[0]: True},
              {small[0]: float('nan')}, {small[0]: '1'}, {'../bad': 10}):
    with patch.object(planner, 'RUNTIME_HINTS', hints):
        rejected(encode(small))
for fallback in (0, -1, None, True, 1.5):
    with patch.object(planner, 'FALLBACK_WEIGHT', fallback):
        rejected(encode(small))

# Real CLI emits exactly one canonical JSON line; cwd, locale and env are not
# policy inputs. Nonexistent fixture paths are data, not filesystem requests.
command = [sys.executable, '-B', str(source)]
with tempfile.TemporaryDirectory() as temporary:
    literal = [prefix + 'test-$(touch EXECUTED).sh', prefix + 'test-space name.sh',
               prefix + 'test-line\nbreak.sh', prefix + 'test-;echo literal.sh',
               prefix + 'test-*.sh', prefix + 'test-日本語.sh']
    expected = json.dumps(planner.plan(encode(actual)), sort_keys=True,
                          ensure_ascii=True, separators=(',', ':')).encode() + b'\n'
    for order, overrides in ((actual, {}), (actual[::-1], {
            'LC_ALL': 'C', 'SHARD_COUNT': '99', 'RUNTIME_HINTS': '{}',
            'GITHUB_WORKSPACE': '/absent', 'PLANNER_POLICY': 'untrusted'})):
        run = subprocess.run(command, input=encode(order), cwd=temporary,
                             env={**os.environ, **overrides}, capture_output=True, check=True)
        assert run.stdout == expected and not run.stderr
    run = subprocess.run(command, input=encode(literal), cwd=temporary,
                         capture_output=True, check=True)
    coverage(json.loads(run.stdout), literal)
    assert not list(Path(temporary).iterdir()), 'planner executed or wrote input paths'
    for data in invalid:
        run = subprocess.run(command, input=data, cwd=temporary, capture_output=True)
        assert run.returncode == 1 and not run.stdout
        assert run.stderr == 'AI workflow shard planを確定できませんでした。\n'.encode()
    run = subprocess.run(command + ['private argument'], input=encode(small), capture_output=True)
    assert run.returncode == 2 and not run.stdout and b'private argument' not in run.stderr

# Closed module surface forbids filesystem, env, shell, API and dynamic execution.
tree = ast.parse(source.read_text())
assert sorted(ast.unparse(node) for node in ast.walk(tree)
              if isinstance(node, (ast.Import, ast.ImportFrom))) == ['import json', 'import sys']
allowed_calls = {
    'all', 'assign', 'dict', 'enumerate', 'fixture_path', 'isinstance', 'json.dumps',
    'len', 'main', 'min', 'parse_paths', 'plan', 'print', 'range', 'set', 'sorted',
    'sys.exit', 'sys.stdin.buffer.read', 'type', 'path.encode', 'path.startswith',
    'path.endswith', 'data.endswith', 'data[:-1].decode',
    "data[:-1].decode('utf-8', 'strict').split", 'RUNTIME_HINTS.items',
    'RUNTIME_HINTS.get', 'shards[index].append',
}
assert all(ast.unparse(node.func) in allowed_calls for node in ast.walk(tree)
           if isinstance(node, ast.Call)), 'planner is no longer pure'

# Only the validation-only Regression caller and selector data are allowed.
def caller_boundary(path, text):
    if path == '.github/workflows/ai-workflow-regression.yml':
        extraction = "planner.write_bytes(git('show', base + ':' + prefix + 'plan-ai-workflow-shards.py'))"
        assert text.count(extraction) == 1
        text = text.replace(extraction, '')
    if path == prefix + 'select-ai-workflow-fixtures.py':
        mapping = '(SCRIPTS + "plan-ai-workflow-shards.py", ("common",))'
        assert text.count(mapping) == 1
        text = text.replace(mapping, '').replace('"plan-ai-workflow-shards"', '', 1)
    assert 'plan-ai-workflow-shards' not in text, ('production caller', path)


for workflow in (repo / '.github/workflows').glob('*.yml'):
    caller_boundary(workflow.relative_to(repo).as_posix(), workflow.read_text())
for script in (repo / prefix).iterdir():
    if (script.is_file() and script.suffix in ('.py', '.sh', '.js')
            and script != source and not script.name.startswith('test-')):
        caller_boundary(script.relative_to(repo).as_posix(), script.read_text())
for path, text in (('.github/workflows/ai-workflow-regression.yml', 'python3 ' + source.name),
                   (prefix + 'consumer.py', 'import plan-ai-workflow-shards'),
                   (prefix + 'select-ai-workflow-fixtures.py',
                    (repo / prefix / 'select-ai-workflow-fixtures.py').read_text()
                    + '\nrun("plan-ai-workflow-shards.py")\n')):
    try:
        caller_boundary(path, text)
    except AssertionError:
        pass
    else:
        raise AssertionError('production planner caller accepted')
print('AI workflow shard planner: historical synthetic 78/79/80/81/82/83/84/85/86/87/89/90 and actual 58 inventory, hints, exact coverage, balance, canonical, fail-closed, caller boundary PASS')
PY
