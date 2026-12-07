#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
python3 -B - "$repo_root" <<'PY'
import ast
import hashlib
from pathlib import Path
import stat
import subprocess
import sys
from unittest.mock import patch
import yaml

repo = Path(sys.argv[1])
scripts = '.github/scripts/'
workflows = '.github/workflows/'
selector_path = scripts + 'select-ai-workflow-fixtures.py'
selector_fixture = scripts + 'test-select-ai-workflow-fixtures.sh'
product = 'product-npm-orchestrator'
verifier = 'verify_post_workload'
session_runtime = 'product-npm-session-runtime.py'
session_probe = 'product-npm-session-probe.js'
runtime_staging = 'product-runtime-staging.py'
runtime_supply = 'trusted-runtime-supply.py'
supply_proof = 'runtime-supply-proof.py'
model_selector = 'select-codex-issue-model.py'
model_policy = 'codex-issue-model-policy.json'
rollout_usage = 'extract-codex-rollout-usage.py'
exec_usage = 'extract-codex-exec-usage.py'
stream_supervisor = 'supervise-codex-exec-stream.py'
usage_identity = 'validate-codex-usage-identity.py'
usage_stream = 'validate-codex-usage-stream.py'
usage_evidence = 'build-codex-usage-evidence.py'
usage_journal = 'select-codex-usage-journal.py'
usage_collector = 'collect-codex-usage-evidence.py'
trusted_proof = 'trusted-main-runtime-supply-proof.py'
trusted_workflow = workflows + 'trusted-main-runtime-supply-proof.yml'
bootstrap_entry = 'trusted-main-npm-bootstrap.py'
bootstrap_workflow = workflows + 'trusted-main-npm-bootstrap.yml'
# #792: preserve the exact dormant bootstrap helper; workflow wiring is retired.
bootstrap_entry_hash = '03fc093e98065c456279ee163d69135625fb2988951faeb6dea2902836b40b36'
session_symbols = ('production_session', 'workload_session', '_WorkloadSession')
# Compose the packet filename so the preserved legacy packet fixture's exact
# reference scan does not mistake this test's own contract data for a caller.
packet = 'build-' + 'failure-evidence-packet.py'
contracts = ((product, product + '.py', 'product-npm', product),
             (session_runtime, session_runtime, 'product-npm', None),
             (session_probe, session_probe, 'product-npm', None),
             (runtime_staging, runtime_staging, 'product-npm', None),
             (runtime_supply, runtime_supply, 'product-npm', None),
             (trusted_proof, trusted_proof, 'product-npm', None),
             (packet, packet, 'failure-evidence', None),
             (model_selector[:-3], model_selector, 'ai-developer-codex', None),
             (rollout_usage[:-3], rollout_usage, 'ai-developer-codex', None),
             (exec_usage[:-3], exec_usage, 'ai-developer-codex', None),
             (stream_supervisor[:-3], stream_supervisor, 'ai-developer-codex', None),
             (usage_identity[:-3], usage_identity, 'ai-developer-codex', None),
             (usage_stream[:-3], usage_stream, 'ai-developer-codex', None),
             (usage_evidence[:-3], usage_evidence, 'ai-developer-codex', None),
             (usage_journal[:-3], usage_journal, 'ai-developer-codex', None),
             (usage_collector[:-3], usage_collector, 'ai-developer-codex', None),
             (model_policy, model_policy, 'ai-developer-codex', None))


def python_body(text):
    prefix, start, rest = text.partition("<<'PY'\n")
    body, end, suffix = rest.rpartition('\nPY')
    assert start and end, 'missing fixture Python body'
    assert all(needle not in prefix + suffix for needle in (product, packet, verifier,
                                                           session_runtime, session_probe, runtime_staging,
                                                           *session_symbols, model_selector[:-3], model_policy,
                                                           rollout_usage[:-3], exec_usage[:-3], stream_supervisor[:-3], usage_identity[:-3], usage_stream[:-3], usage_evidence[:-3], usage_journal[:-3], usage_collector[:-3]))
    return body


def declaration(tree, name, kind):
    statements = [n for n in tree.body if isinstance(n, ast.Assign)
                  and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name)
                  and n.targets[0].id == name]
    assert len(statements) == 1, ('missing/duplicate declaration', name)
    statement = statements[0]
    # Reject nested/repeated/annotated/augmented writes, not just duplicate rows.
    writes = [n for n in ast.walk(tree) if isinstance(n, ast.Name)
              and n.id == name and isinstance(n.ctx, (ast.Store, ast.Del))]
    assert writes == [statement.targets[0]], ('non-declarative write', name)
    assert isinstance(statement.value, kind), ('non-literal declaration', name)
    return statement.value


def mask_literals(text, nodes):
    lines = text.encode().splitlines(keepends=True)
    for node in sorted(nodes, key=lambda n: (n.lineno, n.col_offset), reverse=True):
        assert node.lineno == node.end_lineno
        line = lines[node.lineno - 1]
        lines[node.lineno - 1] = line[:node.col_offset] + line[node.end_col_offset:]
    return b''.join(lines)


def assert_selector_dormant(tree):
    # The same closed imports/call surface as the existing selector fixture:
    # reject indirect execution of inventory paths even without filename text.
    imports = [ast.unparse(n) for n in ast.walk(tree)
               if isinstance(n, (ast.Import, ast.ImportFrom))]
    assert sorted(imports) == sorted((
        'import json', 'import os', 'from pathlib import Path', 'import sys'))
    allowed_calls = {
        'BASELINE.items', 'BASELINE_COUNTS.items', 'EXTENSIONS.get', 'INVENTORY.items',
        'Path', 'all', 'any', 'data.endswith', 'data[:-1].decode',
        "data[:-1].decode('utf-8', 'strict').split", 'dict', 'entry.is_file',
        'entry.name.endswith', 'entry.name.startswith', 'fixtures.update', 'frozenset',
        'full', 'isinstance', 'json.dumps', 'len', 'main', 'mappings', 'os.scandir',
        'parse_paths', 'path.encode', 'path.endswith', 'path.split', 'path.startswith',
        'print', 'record', 'select', 'set', 'sorted', 'suites.update', 'sys.exit',
        'sys.stdin.buffer.read', 'tuple', 'valid_path',
        'pattern.startswith', 'pattern.endswith', 'rules.append', 'trigger_rules',
        'trigger_match',
    }
    assert all(ast.unparse(n.func) in allowed_calls for n in ast.walk(tree)
               if isinstance(n, ast.Call)), 'executable selector reference'


def assert_declarative(path, text):
    is_fixture = path == selector_fixture
    body = python_body(text) if is_fixture else text
    assert verifier not in body, ('non-inventory verifier reference', path)
    assert all(symbol not in body for symbol in session_symbols), ('session selector caller', path)
    tree = ast.parse(body)
    rows = declaration(tree, 'cases' if is_fixture else 'PATH_SUITES', ast.Tuple)
    baseline = None
    if not is_fixture:
        assert_selector_dormant(tree)
        baseline = declaration(tree, 'BASELINE', ast.Dict)
        ast.literal_eval(baseline)  # No calls/expressions in the primary inventory.
        extension = declaration(tree, 'EXTENSIONS', ast.Dict)
        ast.literal_eval(extension)
        assert 'product-npm' not in body, 'retired suite reference'
    retired_literals = []
    if is_fixture:
        loops = [
            n for n in tree.body
            if isinstance(n, ast.For)
            and ast.unparse(n.target) == 'name'
            and isinstance(n.iter, ast.Tuple)
            and any(isinstance(v, ast.Constant)
                    and v.value == 'prepare-product-npm.py'
                    for v in n.iter.elts)
        ]
        assert len(loops) == 1, 'missing/duplicate retired path loop'
        loop = loops[0]
        assert not loop.orelse
        expected_body = ast.parse(
            "full(encode([prefix + name]), 'unmapped_path')\n"
            "full(encode([prefix + name, prefix + 'deepinfra-usage-ledger.py']), 'unmapped_path')"
        ).body
        assert ast.dump(ast.Module(body=loop.body, type_ignores=[])) == ast.dump(
            ast.Module(body=expected_body, type_ignores=[]))
        assert all(isinstance(n, ast.Constant) and isinstance(n.value, str)
                   for n in loop.iter.elts)
        retired_literals = loop.iter.elts
        assert len({n.value for n in retired_literals}) == len(retired_literals)

    for needle, filename, suite, baseline_name in contracts:
        if filename != packet:
            allowed = [
                n for n in retired_literals
                if n.value == filename
            ]
            if is_fixture and filename != product + '.py':
                assert len(allowed) == 1, (
                    'missing retired path literal', filename)
            assert filename.rsplit('.', 1)[0].encode() not in mask_literals(body, allowed), (
                'retired selector reference', path, filename)
            continue

        expected = ast.parse(
            f'({filename!r}, {{{suite!r}}})' if is_fixture else
            f'(SCRIPTS + {filename!r}, ({suite!r},))', mode='eval').body
        matches = [row for row in rows.elts if ast.dump(row) == ast.dump(expected)]
        assert len(matches) == 1, (
            'missing/duplicate mapping literal', path, suite)
        allowed = [
            n for n in ast.walk(matches[0])
            if isinstance(n, ast.Constant) and n.value == filename
        ]
        assert needle.encode() not in mask_literals(body, allowed), (
            'non-inventory reference', path, suite)

def is_test_fixture(path):
    # Only direct script test files have fixture status; directories, arbitrary
    # filename substrings, and similarly named production files do not.
    p = Path(path)
    return (p.parent.as_posix() == scripts.rstrip('/')
            and p.name.startswith('test-') and p.suffix in ('.sh', '.py'))

def assert_unreachable(sources):
    # Parse source text only. Never import selector, builder, collector or npm.
    for path in (selector_path, selector_fixture):
        assert_declarative(path, sources[path])
    for path, text in sources.items():
        assert path != bootstrap_workflow, 'retired bootstrap workflow restored'
        if path == scripts + bootstrap_entry:
            assert hashlib.sha256(text.encode()).hexdigest() == bootstrap_entry_hash
            continue  # Exact dormant bootstrap implementation.
        if not is_test_fixture(path):
            assert bootstrap_entry[:-3] not in text, (
                'retired bootstrap entry connection', path)
        if path.startswith(workflows):
            assert path != trusted_workflow, 'retired proof workflow restored'
            for needle, filename, _, _ in contracts:
                marker = needle if filename == packet else filename.rsplit('.', 1)[0]
                assert marker not in text, (
                    'production workflow connection', path, filename)
            assert 'codex-rollout-usage' not in text, (
                'rollout usage production connection', path)
            assert all(symbol not in text for symbol in (verifier, *session_symbols)), (
                'production workflow symbol connection', path)
            assert supply_proof[:-3] not in text, ('removed proof workflow connection', path)
        elif path.startswith(scripts):
            if path in (selector_path, selector_fixture) or is_test_fixture(path):
                continue
            if path != scripts + rollout_usage:
                assert 'codex-rollout-usage' not in text, ('copied rollout extractor', path)
            if path != scripts + product + '.py':
                assert verifier not in text, ('unknown verifier caller', path)
                for symbol in session_symbols:
                    if path == scripts + session_runtime and symbol == 'production_session':
                        continue  # Only the closed callback API, never raw session access.
                    assert symbol not in text, ('unknown session caller', path)
            for needle, filename, _, _ in contracts:
                if path == scripts + usage_collector and filename in (usage_journal, usage_evidence, usage_identity):
                    # #796 permits only this exact bounded collector and fixed loaders.
                    assert hashlib.sha256(text.encode()).hexdigest() == (
                        'ed49b9dee3378f854b10cec5fb21d35492a1351d5e9a84d5667d14b6fcbdc15b')
                    tree = ast.parse(text)
                    name = {usage_journal: 'SELECTOR_NAME', usage_evidence: 'BUILDER_NAME',
                            usage_identity: 'IDENTITY_NAME'}[filename]
                    identity = declaration(tree, name, ast.Constant)
                    assert identity.value == filename
                    assert needle.encode() not in mask_literals(text, [identity])
                    continue
                if path == scripts + usage_journal and filename == usage_stream:
                    # #789 admits only the exact pure selection source/loader.
                    assert hashlib.sha256(text.encode()).hexdigest() == (
                        '445f1f696fa5d61f0365b9f811f2d319546b7d7f3c3932c486d7282bfeded1ca')
                    tree = ast.parse(text)
                    identity = declaration(tree, 'STREAM_NAME', ast.Constant)
                    assert identity.value == filename
                    assert needle.encode() not in mask_literals(text, [identity])
                    continue
                if path == scripts + usage_evidence and filename in (usage_identity, usage_stream):
                    # #782 admits exactly the two fixed prepared sibling loaders.
                    assert hashlib.sha256(text.encode()).hexdigest() == (
                        '1695acd3e644c11c2c53e5174e9122c669ae9a80b1bb95b202ecde4605b6020c')
                    tree = ast.parse(text)
                    identity = declaration(tree, 'IDENTITY_NAME' if filename == usage_identity
                                           else 'STREAM_NAME', ast.Constant)
                    assert identity.value == filename
                    assert needle.encode() not in mask_literals(text, [identity])
                    continue
                if path == scripts + usage_stream and filename == exec_usage:
                    # #781 permits only this fixed sibling loader and pure API.
                    assert hashlib.sha256(text.encode()).hexdigest() == (
                        'd7b856d4c5a900a4867abe4a0984cd0017e18030372ca2784e51867310cc521a')
                    tree = ast.parse(text)
                    identity = declaration(tree, 'EXTRACTOR_NAME', ast.Constant)
                    assert identity.value == filename
                    assert needle.encode() not in mask_literals(text, [identity])
                    continue
                if path == scripts + stream_supervisor and filename == exec_usage:
                    # Only #761's exact prepared loader/CLI/API source is allowed.
                    # This static exception proves no runtime source provenance.
                    assert hashlib.sha256(text.encode()).hexdigest() == (
                        'b035818833808d9a129f84501dfe4ed8206f78ba74a5de9f14012125897c5f15')
                    tree = ast.parse(text)
                    identity = declaration(tree, 'EXTRACTOR_NAME', ast.Constant)
                    assert identity.value == filename
                    assert needle.encode() not in mask_literals(text, [identity])
                    continue
                if path == scripts + trusted_proof:
                    if filename in (runtime_staging, runtime_supply):
                        # Exactly one closed module load; no caller inventory input.
                        expression = "load('" + filename[:-3] + "')"
                        assert text.count(expression) == 1
                        assert needle not in text.replace(expression, 'PREPARED_API', 1)
                        continue
                    if filename == product + '.py':
                        expression = "load('product-npm-orchestrator').CanonicalRoot"
                        assert text.count(expression) == 1
                        assert needle not in text.replace(expression, 'ROOT_API', 1)
                        continue
                if path == scripts + filename:
                    continue  # Implementation's own source identity is not a caller.
                if path == scripts + product + '.py' and filename in (session_runtime, session_probe):
                    tree = ast.parse(text)
                    inventory = declaration(tree, 'SOURCES', ast.Tuple)
                    names = [n for n in inventory.elts if isinstance(n, ast.Constant) and n.value == filename]
                    assert len(names) == 1, 'missing/duplicate source identity'
                    assert needle.encode() not in mask_literals(text, names), 'executable source identity'
                    continue
                if needle == packet and path == scripts + 'collect-failure-evidence.py':
                    continue  # The single existing production caller (#687).
                if needle == session_probe and path == scripts + session_runtime:
                    continue  # Exact dormant synthetic launcher; workflows remain forbidden.
                assert needle not in text, ('unknown production caller', path, filename)
                if filename != packet:
                    stem = filename.rsplit('.', 1)[0]
                    checked = text.encode()
                    if path == scripts + model_selector and filename == model_policy:
                        schema = declaration(ast.parse(text), 'POLICY_SCHEMA', ast.Constant)
                        assert schema.value == stem, 'unexpected policy schema'
                        checked = mask_literals(text, [schema])
                    assert stem.encode() not in checked, (
                        'retired extensionless caller', path, filename)


def snapshot():
    # Index discovery excludes untracked bytecode/runtime artifacts. Inspect
    # working-tree bytes, not index blobs, so proposed source changes are tested.
    listed = subprocess.run(
        ['git', 'ls-files', '--stage', '-z', '--', scripts, workflows, ':!' + scripts + supply_proof],
        cwd=repo, capture_output=True, check=True).stdout
    assert listed and listed.endswith(b'\0'), 'invalid tracked inventory framing'
    result = {}
    for entry in listed[:-1].split(b'\0'):
        metadata, name = entry.split(b'\t', 1)
        mode, identity, stage = metadata.split(b' ')
        assert mode in (b'100644', b'100755') and stage == b'0', 'invalid tracked file'
        assert len(identity) in (40, 64) and all(c in b'0123456789abcdef' for c in identity)
        name = name.decode('utf-8', 'strict')
        assert name.startswith((scripts, workflows)) and name not in result
        assert '\\' not in name and all(p not in ('', '.', '..') for p in name.split('/'))
        path = repo
        parts = name.split('/')
        for index, part in enumerate(parts):
            path = path / part
            info = path.lstat()  # Missing, unreadable, symlink or special type must fail.
            expected = stat.S_ISREG if index == len(parts) - 1 else stat.S_ISDIR
            assert expected(info.st_mode), ('invalid tracked source type', name)
        data = path.read_bytes()
        data.decode('utf-8', 'strict')  # Invalid tracked source cannot be silently skipped.
        result[name] = data
    assert {selector_path, selector_fixture, scripts + product + '.py',
            scripts + packet, scripts + 'collect-failure-evidence.py'} <= result.keys()
    assert any(name.startswith(workflows) for name in result), 'missing tracked workflows'
    return result


# The removed proof is never admitted as an untracked or indexed executable.
assert not (repo / scripts / supply_proof).exists()
assert not (repo / scripts / supply_proof).is_symlink()
before = snapshot()
sources = {p: data.decode('utf-8') for p, data in before.items()}
# Include the proposed new dormant sources before workflow orchestration stages
# them. After merge they are covered by the tracked snapshot as well.
for name in (session_runtime, session_probe, runtime_staging, runtime_supply, trusted_proof,
             model_selector, model_policy, rollout_usage, exec_usage, stream_supervisor, usage_identity, usage_stream, usage_evidence, usage_journal, usage_collector):
    path = repo / scripts / name
    assert stat.S_ISREG(path.lstat().st_mode), 'invalid dormant source type'
    sources[scripts + name] = path.read_bytes().decode('utf-8', 'strict')
for path in (trusted_workflow, bootstrap_workflow):
    assert path not in sources, ('retired workflow tracked', path)
    assert not (repo / path).exists(), ('retired workflow restored', path)
    assert not (repo / path).is_symlink(), ('retired workflow symlink', path)

path = scripts + bootstrap_entry
assert stat.S_ISREG((repo / path).lstat().st_mode), 'invalid bootstrap source type'
sources[path] = (repo / path).read_text()
assert_unreachable(sources)
print('production unreachable: current repository / exact selector literals passed')


def accepted(path, text):
    assert_unreachable({**sources, path: text})


def rejected(path, text):
    try:
        accepted(path, text)
    except (AssertionError, ValueError, SyntaxError, yaml.YAMLError):
        return
    raise AssertionError(('unsafe reference accepted', path))


path = scripts + bootstrap_entry
rejected(path, sources[path] + '\n# caller drift\n')
rejected(path.replace('trusted-main-', 'copy-'), sources[path])

# Retired workflows must never be restored, even without helper calls.
for path in (trusted_workflow, bootstrap_workflow):
    assert path not in sources
    rejected(path, 'name: Retired workflow\n')

# Renaming the workflow or using an intermediate script is not an exception.
for helper in (bootstrap_entry, trusted_proof):
    for path in (workflows + 'ai-developer.yml',
                 workflows + 'claude-review.yml',
                 workflows + 'unknown-proof.yml',
                 scripts + 'unknown-caller.py'):
        rejected(path, sources.get(path, '') + '\n' + helper + '\n')



# Mutate only in-memory snapshots; the actual repository is never written.
# Retired model, stream and usage helpers have no production workflow caller.
for helper in (
    model_selector,
    rollout_usage,
    exec_usage,
    stream_supervisor,
    usage_identity,
    usage_stream,
    usage_evidence,
    usage_journal,
    usage_collector,
):
    for marker in (helper, helper[:-3]):
        for path in (workflows + 'ai-developer.yml',
                     workflows + 'claude-review.yml',
                     workflows + 'unknown-caller.yml'):
            rejected(path, sources.get(path, '') + '\n# unauthorized ' + marker + '\n')

for marker in (model_policy, 'codex-rollout-usage'):
    for path in (workflows + 'ai-developer.yml',
                 workflows + 'claude-review.yml',
                 workflows + 'unknown-caller.yml'):
        rejected(path, sources.get(path, '') + '\n# unauthorized ' + marker + '\n')
rejected(workflows + 'ai-workflow-regression.yml',
         sources[workflows + 'ai-workflow-regression.yml'] + '\nrun: sudo python3 ' + scripts + supply_proof)
for needle, filename, suite, baseline_name in contracts:
    call = f'run({filename!r})\n'
    for path in (scripts + 'unknown-caller.py', scripts + 'deepinfra-investigator.py',
                 scripts + 'claude-helper.sh', scripts + 'nested/caller.js',
                 scripts + 'caller-test-helper.py', scripts + 'nested/test-caller.sh',
                 scripts + 'test-caller-production.js'):
        rejected(path, call)
    for path in (workflows + 'caller.yml', workflows + 'caller.yaml',
                 workflows + 'nested/caller.yml'):
        rejected(path, 'run: python3 ' + scripts + filename + '\n')
    if filename != packet:
        stem = filename.rsplit('.', 1)[0]
        for path in (scripts + 'unknown-caller.py',
                     scripts + 'claude-helper.sh',
                     scripts + 'nested/caller.js'):
            rejected(path, f"load({stem!r})\n")
        for path in (workflows + 'caller.yml',
                     workflows + 'caller.yaml',
                     workflows + 'nested/caller.yml'):
            rejected(path, f"run: load({stem!r})\n")
    # Test-only references and exact implementation identity remain distinct.
    accepted(scripts + 'test-synthetic-caller.sh', call)
    accepted(scripts + filename, sources[scripts + filename])
    rejected(scripts + 'copy-' + filename, sources[scripts + filename] + call)
    if filename in (session_runtime, session_probe):
        rejected(scripts + product + '.py', sources[scripts + product + '.py'] + call)
    if needle == packet:
        accepted(scripts + 'collect-failure-evidence.py', call)
        rejected(scripts + 'copy-collect-failure-evidence.py', call)
    else:
        rejected(scripts + 'collect-failure-evidence.py', call)

    original = sources[selector_path]
    literal = '"' + filename + '"'
    rejected(selector_path, original + '\n' + call)
    rejected(selector_path, original + f'\n# unknown reference: {needle}\n')

    if filename != packet:
        assert literal not in original
        packet_row = f'(SCRIPTS + "{packet}", ("failure-evidence",))'
        assert original.count(packet_row) == 1
        retired_row = f'(SCRIPTS + {literal}, ("common",))'
        changed = original.replace(packet_row, retired_row + ',\n    ' + packet_row, 1)
        assert changed != original
        rejected(selector_path, changed)
        rejected(selector_path, original + '\n# ' + filename.rsplit('.', 1)[0] + '\n')
        continue

    assert original.count(literal) == 1
    rejected(selector_path, original.replace(literal, f'run({filename!r})'))
    rejected(selector_path, original.replace(literal, f'({filename!r} + "")'))
    row = f'(SCRIPTS + {literal}, ("{suite}",))'
    assert row in original
    rejected(selector_path, original.replace(row, row + ',\n    ' + row))
    rejected(selector_path, original.replace(row, '("other.py", ("common",))'))
    # Offsets are UTF-8 byte offsets, including non-ASCII preceding a literal.
    accepted(selector_path, original.replace(row + ',', row + ',  # 日本語'))

for name in ('BASELINE', 'PATH_SUITES'):
    original = sources[selector_path]
    tree = ast.parse(original)
    value = declaration(tree, name, ast.Dict if name == 'BASELINE' else ast.Tuple)
    rejected(selector_path, original + '\n' + name + ' = ' + ast.unparse(value) + '\n')
    for assignment in (f'{name} = ()', f'{name}: tuple = ()', f'{name} += ()',
                       f'def extra():\n    {name} = ()'):
        rejected(selector_path, original + '\n' + assignment + '\n')

# Retired fixture extensions must not be registered again.
original = sources[selector_path]
extension = declaration(ast.parse(original), 'EXTENSIONS', ast.Dict)
existing = next(v for v in extension.values
                if isinstance(v, ast.Tuple) and v.elts)
existing_text = ast.get_source_segment(original, existing)
assert existing_text.startswith('(')
assert original.count(existing_text) == 1

for filename in (model_selector, rollout_usage, exec_usage,
                 stream_supervisor, usage_identity, usage_stream,
                 usage_evidence, usage_journal, usage_collector,
                 bootstrap_entry):
    literal = '"' + filename[:-3] + '"'
    assert literal not in original
    replacement = '(' + literal + ', ' + existing_text[1:]
    changed = original.replace(existing_text, replacement, 1)
    assert changed != original
    rejected(selector_path, changed)
for assignment in ('EXTENSIONS = {}', 'EXTENSIONS += {}',
                   'def extra():\n    EXTENSIONS = {}'):
    rejected(selector_path, original + '\n' + assignment + '\n')

# The model policy schema is data, not a retired policy caller.
model_path = scripts + model_selector
model_source = sources[model_path]
schema_stem = model_policy.rsplit('.', 1)[0]
schema_node = declaration(ast.parse(model_source), 'POLICY_SCHEMA', ast.Constant)
schema_literal = ast.get_source_segment(model_source, schema_node)

accepted(model_path, model_source)
for mutation in (
        model_source + f'\nload({schema_stem!r})\n',
        model_source + f'\nload({model_policy!r})\n',
        model_source + f'\nPOLICY_SCHEMA = {schema_stem!r}\n',
        model_source.replace(schema_literal, "'unknown-schema'", 1)):
    assert mutation != model_source
    rejected(model_path, mutation)

rejected(scripts + 'unknown-policy-caller.py',
         f'load({schema_stem!r})\n')
# #1061 permits no production caller, additional loader or source copy.
rollout_source = sources[scripts + rollout_usage]
for path in (scripts + 'unknown-loader.py', scripts + 'copy-' + rollout_usage,
             scripts + usage_evidence, workflows + 'caller.yml'):
    rejected(path, rollout_source)
    rejected(path, "load('extract-codex-rollout-usage.py')\n")
    rejected(path, "load('extract-codex-rollout-usage.py')\n" * 2)

# The only new prepared caller exception is exact source, never a filename-wide
# permission. Copies, extra loads, changed source/API and workflow callers fail.
prepared_source = sources[scripts + stream_supervisor]
accepted(scripts + stream_supervisor, prepared_source)
for mutation in (prepared_source + '\nload_extractor(EXTRACTOR_NAME)\n',
                 prepared_source.replace('spec.loader.exec_module(module)',
                                         'spec.loader.exec_module(module)\n    spec.loader.exec_module(module)'),
                 prepared_source.replace('"prepared_exec_usage", source_path',
                                         '"prepared_exec_usage", EXTRACTOR_NAME'),
                 prepared_source.replace('shell=False', 'shell=True'),
                 prepared_source.replace('return module', 'return load_extractor(source_path)')):
    assert mutation != prepared_source
    rejected(scripts + stream_supervisor, mutation)
rejected(scripts + 'copy-' + stream_supervisor, prepared_source)
rejected(scripts + 'unknown-loader.py', prepared_source)

# #781 source exception must reject copies, API drift and every extra load.
stream_source = sources[scripts + usage_stream]
accepted(scripts + usage_stream, stream_source)
for mutation in (stream_source + '\nload_validator()\n',
                 stream_source.replace('spec.loader.get_source(spec.name)',
                                       'spec.loader.get_source(spec.name) + spec.loader.get_source(spec.name)'),
                 stream_source.replace('Path(__file__).with_name(EXTRACTOR_NAME)',
                                       'Path("/candidate").with_name(EXTRACTOR_NAME)'),
                 stream_source.replace('validator(canonical(result["usage_result"]))',
                                       'validator(b"{}")')):
    assert mutation != stream_source
    rejected(scripts + usage_stream, mutation)
rejected(scripts + 'copy-' + usage_stream, stream_source)
rejected(scripts + 'unknown-loader.py', stream_source)
for path in (scripts + stream_supervisor, scripts + 'unknown-loader.py',
             scripts + 'copy-' + usage_stream, workflows + 'ai-developer.yml'):
    for call in (f'load({usage_stream!r})', f'load({usage_stream[:-3]!r})'):
        rejected(path, sources.get(path, '') + '\n' + call + '\n')

# #782 is the sole prepared identity caller; all other callers stay prohibited.
for path in (scripts + stream_supervisor, scripts + 'unknown-loader.py',
             scripts + 'copy-' + usage_identity, workflows + 'ai-developer.yml'):
    for call in (f'load({usage_identity!r})', f'load({usage_identity[:-3]!r})'):
        rejected(path, sources.get(path, '') + '\n' + call + '\n')

evidence_source = sources[scripts + usage_evidence]
accepted(scripts + usage_evidence, evidence_source)
for mutation in (
        evidence_source + '\nload_identity_validator()\n',
        evidence_source + '\nload_stream_validator()\n',
        evidence_source.replace('spec.loader.get_source(spec.name)',
                                'spec.loader.get_source(spec.name) + spec.loader.get_source(spec.name)', 1),
        evidence_source.replace('Path(__file__).with_name(IDENTITY_NAME)',
                                'Path("/candidate").with_name(IDENTITY_NAME)'),
        evidence_source.replace('Path(__file__).with_name(STREAM_NAME)',
                                'Path("/candidate").with_name(STREAM_NAME)'),
        evidence_source.replace('identity_validator(identity_bytes)',
                                'identity_validator(b"{}")'),
        evidence_source.replace('load_stream_validator()(stream_bytes)',
                                'load_stream_validator()(b"{}")')):
    assert mutation != evidence_source
    rejected(scripts + usage_evidence, mutation)
rejected(scripts + 'copy-' + usage_evidence, evidence_source)
rejected(scripts + 'unknown-loader.py', evidence_source)

# #789 permits no copy, extra loader, source drift or downstream consumer.
journal_source = sources[scripts + usage_journal]
accepted(scripts + usage_journal, journal_source)
for mutation in (
        journal_source + '\nload_stream_validator()\n',
        journal_source.replace('spec.loader.get_source(spec.name)',
                               'spec.loader.get_source(spec.name) + spec.loader.get_source(spec.name)'),
        journal_source.replace('Path(__file__).with_name(STREAM_NAME)',
                               'Path("/candidate").with_name(STREAM_NAME)'),
        journal_source.replace('validator(candidate)', 'validator(b"{}")')):
    assert mutation != journal_source
    rejected(scripts + usage_journal, mutation)
rejected(scripts + 'copy-' + usage_journal, journal_source)
rejected(scripts + 'unknown-loader.py', journal_source)
for path in (scripts + usage_evidence, scripts + stream_supervisor,
             scripts + 'unknown-loader.py', workflows + 'ai-developer.yml'):
    for call in (f'load({usage_journal!r})', f'load({usage_journal[:-3]!r})'):
        rejected(path, sources.get(path, '') + '\n' + call + '\n')

# #796 acquisition is prepared-only: exact loaders/source, no downstream wiring.
collector_source = sources[scripts + usage_collector]
accepted(scripts + usage_collector, collector_source)
for mutation in (
        collector_source + '\nload_sibling(SELECTOR_NAME)\n',
        collector_source.replace('Path(__file__).with_name(name)', 'Path("/candidate").with_name(name)'),
        collector_source.replace('shell=False', 'shell=True'),
        collector_source.replace('limit + 1 - len(data)', 'limit - len(data)'),
        collector_source.replace('selector.select_stream(journal)', 'selector.select_stream(b"")')):
    assert mutation != collector_source
    rejected(scripts + usage_collector, mutation)
rejected(scripts + 'copy-' + usage_collector, collector_source)
rejected(scripts + 'unknown-loader.py', collector_source)
for path in (scripts + usage_evidence, scripts + stream_supervisor,
             scripts + 'unknown-loader.py', workflows + 'ai-developer.yml'):
    for call in (f'load({usage_collector!r})', f'load({usage_collector[:-3]!r})'):
        rejected(path, sources.get(path, '') + '\n' + call + '\n')

for symbol in session_symbols:
    for path in (scripts + 'unknown.py', scripts + 'copy-' + session_runtime,
                 scripts + 'nested/test-caller.sh', selector_path, selector_fixture,
                 workflows + 'ai-developer.yml', workflows + 'caller.yaml'):
        rejected(path, sources.get(path, '') + f'\n{symbol}(handoff, consumer)\n')
    if symbol != 'production_session':
        rejected(scripts + session_runtime, sources[scripts + session_runtime] + f'\n{symbol}(handoff)\n')

for executable in ('os.system(PATH_SUITES[0][0])', 'eval(INVENTORY["product-npm"][0])',
                   '__import__("subprocess").run([PATH_SUITES[0][0]])'):
    rejected(selector_path, sources[selector_path] + '\n' + executable + '\n')

# The verifier symbol has no inventory exception or collector exception.
for path in (scripts + 'unknown.py', scripts + 'deepinfra-investigator.py',
             scripts + 'collect-failure-evidence.py', scripts + 'nested/test-caller.sh',
             scripts + 'test-caller-production.js', selector_path, selector_fixture,
             workflows + 'caller.yml', workflows + 'caller.yaml'):
    rejected(path, sources.get(path, '') + f'\n{verifier}(handoff)\n')
accepted(scripts + 'test-synthetic-verifier.sh', f'{verifier}(handoff)\n')
accepted(scripts + 'test-synthetic-verifier.py', f'{verifier}(handoff)\n')
accepted(scripts + product + '.py', sources[scripts + product + '.py'])

fixture_text = sources[selector_fixture]
fixture_row = f"({packet!r}, {{'failure-evidence'}})"
assert fixture_row in fixture_text
for mutation in (
        fixture_text.replace(fixture_row, fixture_row + ',\n    ' + fixture_row),
        fixture_text.replace(fixture_row, f"(run({packet!r}), {{'failure-evidence'}})"),
        fixture_text.replace('\nPY', f'\nrun({packet!r})\nPY'),
        fixture_text + f'\nrun {packet}\n',
        fixture_text.replace('\nPY', '\ncases += ()\nPY'),
        fixture_text.replace('\nPY', '\ncases = cases\nPY')):
    rejected(selector_fixture, mutation)
rejected(selector_fixture, fixture_text.replace('\nPY', f'\nrun({product!r})\nPY'))

# Retired path literals are permitted only in the exact fallback test loop.
retired_literal = repr(model_selector)
assert fixture_text.count(retired_literal) == 1
for mutation in (
        fixture_text.replace(retired_literal, "'unknown.py'", 1),
        fixture_text.replace(retired_literal, retired_literal + ', ' + retired_literal, 1),
        fixture_text.replace('\nPY', '\nrun(' + retired_literal + ')\nPY', 1),
        fixture_text.replace(
            "full(encode([prefix + name]), 'unmapped_path')",
            "run(name)", 1)):
    assert mutation != fixture_text
    rejected(selector_fixture, mutation)

rejected(scripts + 'selector-copy.py', sources[selector_path])


def snapshot_rejected():
    try:
        snapshot()
    except (AssertionError, ValueError, OSError, subprocess.CalledProcessError):
        return
    raise AssertionError('invalid tracked snapshot accepted')


# In-memory index/filesystem mocks: no git index or repository writes.
listing = subprocess.run(['git', 'ls-files', '--stage', '-z', '--', scripts, workflows, ':!' + scripts + supply_proof],
                         cwd=repo, capture_output=True, check=True).stdout
for invalid in (b'', listing[:-1], listing + listing.split(b'\0')[0] + b'\0',
                listing.replace(b'100644 ', b'120000 ', 1),
                listing.replace(b' 0\t', b' 1\t', 1),
                b'100644 ' + b'0' * 40 + b' 0\t.github/scripts/../escape.py\0',
                b'100644 ' + b'0' * 40 + b' 0\t.github/scripts/\xff.py\0'):
    with patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, invalid)):
        snapshot_rejected()
with patch.object(subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'git')):
    snapshot_rejected()
for failure in (FileNotFoundError, PermissionError):
    with patch.object(Path, 'lstat', side_effect=failure):
        snapshot_rejected()
    with patch.object(Path, 'read_bytes', side_effect=failure):
        snapshot_rejected()
for mode in (stat.S_IFLNK, stat.S_IFIFO, stat.S_IFDIR):
    original_lstat = Path.lstat
    def bad_type(path):
        if path == repo / selector_path:
            return type('Info', (), {'st_mode': mode})()
        return original_lstat(path)
    with patch.object(Path, 'lstat', bad_type):
        snapshot_rejected()
with patch.object(Path, 'rglob', side_effect=AssertionError('untracked discovery')):
    assert snapshot() == before  # Never traverses __pycache__ or other untracked files.

# NUL framing preserves tabs/newlines in tracked names; binary tracked data fails.
extra_name = scripts + 'synthetic\tline\nbreak.py'
extra_path = repo / extra_name
extra_entry = b'100644 ' + b'0' * 40 + b' 0\t' + extra_name.encode() + b'\0'
original_read = Path.read_bytes
original_lstat = Path.lstat
for payload in (b'# synthetic source\n', b'\xff\x00'):
    with patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess(
            [], 0, listing + extra_entry)), \
         patch.object(Path, 'lstat', lambda path: type('Info', (), {'st_mode': stat.S_IFREG})()
                      if path == extra_path else original_lstat(path)), \
         patch.object(Path, 'read_bytes', lambda path: payload
                      if path == extra_path else original_read(path)):
        if payload.startswith(b'#'):
            assert snapshot() == {**before, extra_name: payload}
        else:
            snapshot_rejected()
assert snapshot() == before, 'guard changed repository content'
print('production unreachable: cross-suite callers / verifier / workflows / AST mutations / tracked read-only snapshot passed')
PY
