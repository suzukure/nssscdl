"""Secretless #919 regressions using real gate/classifier and deterministic gh responses."""
import copy
import importlib.util
import json
import os
import re
import shutil
from pathlib import Path
import subprocess
import tempfile
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location("merge_approved", ROOT / ".github/scripts/merge-approved-pr.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
REAL_RUN = subprocess.run
OLD = "b" * 40
SCRIPTS = ROOT / ".github/scripts"


def git(repo, *args, data=None):
    return subprocess.check_output(["git", "-C", str(repo), *args], input=data).decode().strip()


def commit(repo, parent=None):
    git(repo, "add", "-A")
    parents = ["-p", parent] if parent else []
    return git(repo, "commit-tree", git(repo, "write-tree"), *parents, "-m", "fixture")


def files(repo, entries):
    for path, data in entries.items():
        target = repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)


def make_repository(repo, initial):
    repo.mkdir(exist_ok=True)
    git(repo, "init", "-q", "--template=", "--object-format=sha1")
    git(repo, "config", "user.name", "Fixture")
    git(repo, "config", "user.email", "fixture@example.invalid")
    files(repo, initial)
    base = commit(repo)
    (repo / ".git/HEAD").write_text(base + "\n")
    return base


def pull(base, head, head_ref="ai/issue-36"):
    return dict(number=37, base=dict(repo={"full_name": "owner/repo"}, sha=base, ref="main"),
                head=dict(repo={"full_name": "owner/repo"}, sha=head, ref=head_ref))


def install_gh(directory, view, pr, issues, fault="", diff=None):
    adapter = Path(directory) / "gh"
    adapter.write_text("#!/usr/bin/env python3\nimport json, sys\nfrom pathlib import Path\n"
                       f"view={view!r}\npr={pr!r}\nissues={issues!r}\nfault={fault!r}\ndiff={diff!r}\n"
                       "args = sys.argv[1:]\n"
                       "if args[:3] == ['pr', 'view', '37']: result = view\n"
                       "elif args == ['api', 'repos/owner/repo/pulls/37']:\n"
                       "    if fault == 'api': sys.exit(1)\n"
                       "    seen = Path(__file__).with_name('seen')\n"
                       "    if fault == 'drift' and seen.exists(): pr['head']['sha'] = 'b'*40\n"
                       "    seen.touch()\n"
                       "    result = pr\n"
                       "elif args == ['api', 'repos/owner/repo/git/ref/heads/main']:\n"
                       "    result = dict(ref='refs/heads/main', object=dict(sha=pr['base']['sha']))\n"
                       "elif len(args) == 2 and args[0] == 'api' and '/issues/' in args[1]:\n"
                       "    result = issues[int(args[1].rsplit('/',1)[1])]\n"
                       "elif args[:3] == ['pr', 'diff', '37'] and diff is not None:\n"
                       "    sys.stdout.buffer.write(diff); sys.exit(0)\n"
                       "else: sys.exit(2)\nprint(json.dumps(result))\n")
    adapter.chmod(0o755)
    env = {key: value for key, value in os.environ.items() if not key.startswith("BASH_FUNC_gh")}
    return {**env, "PATH": directory + os.pathsep + os.environ["PATH"]}


def view(base, head):
    return dict(number=37, state="OPEN", isDraft=False, headRefOid=head, baseRefOid=base,
                headRefName="ai/issue-36", baseRefName="main", labels=[],
                author={"login": "dev[bot]"}, reviewDecision="APPROVED",
                closingIssuesReferences=[dict(number=36, url="https://github.com/owner/repo/issues/36")])

# Source: #640 required-check identities and #919's explicitly confirmed scope.
WORKFLOWS = {"Linked Issue": ".github/workflows/traceability-check.yml",
             "Product CI": ".github/workflows/product-ci.yml"}
assert module.REQUIRED == WORKFLOWS


class GitHub:
    def __init__(self, case, checkout):
        self.case, self.tick, self.now = case, 0, 0
        self.checkout = checkout
        self.calls, self.merges, self.gates = [], 0, 0
        self.snapshots = 0
        self.samples = 0

    def sleep(self, seconds):
        self.tick += 1
        self.now += seconds

    def gh(self, args):
        self.calls.append(args)
        later = self.tick > 0
        if args[:2] == ["pr", "view"] and "reviewDecision" in args[-1]:
            self.snapshots += 1
        if self.case.startswith("final-"):
            later = self.snapshots > 1
        scenario = self.case.removeprefix("final-")
        if self.case == "api-error" and later:
            raise module.Stop("api_error")
        pr = view(BASE, HEAD)
        if self.case == "closed-extra":
            pr["closingIssuesReferences"].append(dict(number=38, url="https://github.com/owner/repo/issues/38"))
        if later:
            if scenario == "head":
                pr["headRefOid"] = OLD
            if scenario == "base":
                pr["baseRefOid"] = OLD
            if scenario == "closed":
                pr["state"] = "CLOSED"
            if scenario == "draft":
                pr["isDraft"] = True
            if scenario == "pause":
                pr["labels"] = [{"name": "human-review-required"}]
            if self.case == "review":
                pr["reviewDecision"] = "REVIEW_REQUIRED"
            if self.case == "links":
                pr["closingIssuesReferences"].append(dict(number=38, url="https://github.com/owner/repo/issues/38"))
        if args[:2] == ["pr", "view"]:
            return pr
        if args[:2] == ["pr", "merge"]:
            self.merges += 1
            assert args == ["pr", "merge", "37", "--repo", "owner/repo", "--squash", "--match-head-commit", HEAD]
            assert self.gates >= 3
            if self.case in {"policy", "merge-unknown"}:
                raise module.Stop("merge_rejected_or_outcome_unknown")
            return ""
        assert args[0] == "api", args
        path = args[-1]
        if "/actions/runs?" in path:
            self.samples += 1
        if "/issues/" in path:
            issue_number = int(path.rsplit("/", 1)[1])
            return dict(number=issue_number, state="closed" if self.case == "closed-extra" and issue_number == 38 else "open",
                        labels=[{"name": "human-review-required"}]
                        if later and self.case == "issue-pause" else [])
        if "/reviews?" in path:
            review = dict(id=9, user={"login": "reviewer[bot]"}, state="APPROVED", commit_id=HEAD)
            if self.case == "stale-review":
                review["commit_id"] = OLD
            if self.case == "dismissed" and later:
                review["state"] = "DISMISSED"
            if self.case == "new-review" and later:
                review["id"] = 10
            return [[review]]
        pending = (self.case not in {"success", "policy", "merge-unknown", "stale-review", "duplicate",
                                    "wrong-app", "wrong-check-head", "wrong-pr", "bad-response", "race-pending"}
                   and not later and not self.case.startswith("final-")) or self.case == "timeout"
        status, conclusion = ("in_progress", None) if pending else ("completed", "success")
        if self.case == "race-pending" and self.samples >= 2 and not later:
            status, conclusion = "in_progress", None
        if self.case in {"failure", "cancelled", "skipped", "neutral", "timed_out"}:
            status, conclusion = "completed", self.case
        runs, checks, jobs = [], [], {}
        for i, (name, workflow) in enumerate(WORKFLOWS.items(), start=1):
            run = dict(id=i, path=workflow, head_sha=HEAD, event="pull_request", run_attempt=2,
                       head_repository={"full_name": "owner/repo"}, pull_requests=[{"number": 37}],
                       check_suite_id=100 + i, status=status, conclusion=conclusion)
            if self.case == "product-failure" and name == "Product CI":
                run.update(status="completed", conclusion="failure")
            if self.case == "wrong-pr":
                run["pull_requests"] = [{"number": 39}]
            runs.append(run)
            url = f"https://api.github.com/repos/owner/repo/check-runs/{200+i}"
            job = dict(id=300+i, name=name, run_id=i, run_attempt=2, head_sha=HEAD,
                       check_run_url=url, status=status, conclusion=conclusion)
            check = dict(id=200+i, name=name, head_sha=HEAD, url=url, app={"id": 15368},
                         check_suite={"id": 100+i}, status=status, conclusion=conclusion)
            if self.case == "wrong-app":
                check["app"]["id"] = 1
            if self.case == "wrong-check-head":
                check["head_sha"] = OLD
            # Old attempt success must not hide the CURRENT pending job/check.
            stale = copy.deepcopy(check)
            stale.update(id=400+i, url=url + "-old", status="completed", conclusion="success")
            checks += [stale, check]
            jobs[i] = [job, copy.deepcopy(job)] if self.case == "duplicate" else [job]
        if "/check-runs?" in path:
            if self.case == "bad-response":
                return [{"check_runs": "invalid", "total_count": 2}]
            if self.case == "missing" or (self.case == "missing-success" and not later):
                checks = []
            if self.case == "old-only":
                checks = [check for check in checks if check["id"] > 400]
            if self.case == "duplicate-check":
                checks.append(copy.deepcopy(checks[-1]))
            return [dict(total_count=len(checks), check_runs=checks)]
        if "/actions/runs?" in path:
            # Older same-head run success must not hide a newer pending run.
            stale_run = copy.deepcopy(runs[0])
            stale_run.update(id=0, status="completed", conclusion="success")
            # A positive ID below current IDs, without depending on production output.
            if self.case == "old-run":
                runs = [dict(run, id=run["id"]+10) for run in runs]
                runs.append(dict(stale_run, id=1))
            if self.case == "missing-run":
                runs = []
            if self.case == "duplicate-run":
                runs.append(copy.deepcopy(runs[-1]))
            return [dict(total_count=len(runs), workflow_runs=runs)]
        if "/jobs?" in path:
            ident = int(path.split("/actions/runs/")[1].split("/")[0])
            ident = ident - 10 if self.case == "old-run" else ident
            selected = jobs[ident]
            if self.case == "missing-job":
                selected = []
            if self.case == "old-run":
                selected = [dict(job, run_id=job["run_id"]+10) for job in selected]
            return [dict(total_count=len(selected), jobs=selected)]
        if "/actions/runs/" in path:
            ident = int(path.rsplit("/", 1)[1])
            return dict(id=ident, run_attempt=3 if self.case == "attempt" else 2)
        raise AssertionError(args)

    def run(self, args, **kwargs):
        if args[0] == "gh":
            result = self.gh(args[1:])
            return subprocess.CompletedProcess(args, 0, result if isinstance(result, str) else json.dumps(result), "")
        assert args[0] == "bash"
        self.gates += 1
        # Exercise actual trusted gate and its classifier with fixture-only gh exported to Bash.
        # Real Bash subprocess, receiving a finite executable gh adapter via temp directory.
        with tempfile.TemporaryDirectory() as directory:
            metadata = self.gh(["pr", "view"])
            issues = {item["number"]: self.gh(["api", f"repos/owner/repo/issues/{item['number']}"])
                      for item in metadata["closingIssuesReferences"]}
            pr = pull(metadata["baseRefOid"], metadata["headRefOid"])
            if self.case == "final-identity-drift" and self.snapshots > 1:
                fault = "drift"
            else:
                fault = ""
            env = install_gh(directory, metadata, pr, issues, fault)
            return REAL_RUN(args, cwd=self.checkout, env=env, **kwargs)


cases = {
    "success": "merged", "pending-success": "merged", "missing-success": "merged",
    "failure": "required_failure_Linked Issue", "cancelled": "required_cancelled_Linked Issue",
    "skipped": "required_skipped_Linked Issue", "neutral": "required_neutral_Linked Issue",
    "timed_out": "required_timed_out_Linked Issue", "missing": "timeout_missing",
    "old-only": "timeout_missing", "timeout": "timeout_pending", "head": "head_changed",
    "closed": "pr_closed", "draft": "pr_draft", "pause": "human_pause",
    "issue-pause": "issue_human_pause", "protected": "protected_paths",
    "api-error": "api_error", "review": "review_invalid", "dismissed": "review_invalid",
    "stale-review": "review_invalid", "new-review": "pr_or_review_changed",
    "links": "pr_or_review_changed", "duplicate": "duplicate_required_Linked Issue",
    "wrong-app": "check_identity_invalid", "wrong-check-head": "check_identity_invalid",
    "wrong-pr": "check_identity_invalid", "attempt": "check_attempt_changed",
    "bad-response": "invalid_api_response", "policy": "merge_rejected_or_outcome_unknown",
    "merge-unknown": "merge_rejected_or_outcome_unknown", "old-run": "merged",
    "final-head": "head_changed", "final-closed": "pr_closed", "final-draft": "pr_draft",
    "final-pause": "human_pause", "final-base": "base_changed",
    "final-identity-drift": "trusted_gate_rejected",
    "product-failure": "required_failure_Product CI",
    "duplicate-check": "duplicate_check_identity", "duplicate-run": "duplicate_run_identity",
    "missing-run": "timeout_missing", "missing-job": "timeout_missing", "race-pending": "merged",
    "closed-extra": "merged",
}
for case, expected in cases.items():
    with tempfile.TemporaryDirectory() as checkout:
        checkout = Path(checkout)
        BASE = make_repository(checkout, {"src/worker.ts": b"original\n"})
        path = ".github/workflows/example.yml" if case == "protected" else "src/worker.ts"
        files(checkout, {path: b"updated\n"})
        HEAD = commit(checkout, BASE)
        github = GitHub(case, checkout)

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(module.time, "monotonic", lambda: github.now), \
                patch.object(module.time, "sleep", github.sleep), \
                patch.object(module.subprocess, "run", github.run), \
                patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(Path(directory) / "summary")):
            with patch.object(module.sys, "argv", ["merge-approved-pr.py", "owner/repo", "37", HEAD, "dev", "reviewer", BASE]):
                result = module.main()
            summary = (Path(directory) / "summary").read_text()
            assert "自動マージ判定: " + expected in summary, (case, summary)
            assert result == (0 if expected == "merged" else 1), case
            assert github.merges == (1 if expected == "merged" or case in {"policy", "merge-unknown"} else 0), case
            assert github.now <= 600, case
            if expected.startswith("timeout_"):
                assert github.now == 600, case
            if case in {"pending-success", "missing-success", "old-run", "race-pending"}:
                assert github.tick == 1, case
print(f"#919: {len(cases)} bounded wait / exact-head / fail-closed fixtures passed")

# Actual CLI exit/timeout handling: API errors and an uncertain merge are never retried.
for merging in (False, True):
    reason = "merge_rejected_or_outcome_unknown" if merging else "api_error"
    for timeout in (False, True):
        completed = subprocess.CompletedProcess(["gh"], 1, "", "sensitive-error-not-for-summary")
        with patch.object(module.subprocess, "run", side_effect=subprocess.TimeoutExpired(["gh"], 1)
                          if timeout else None, return_value=completed) as run:
            try:
                module.Merge("owner/repo", "37", HEAD, "dev", "reviewer", BASE).command(["gh"], reason)
                raise AssertionError("must stop")
            except module.Stop as error:
                assert str(error) == ("api_timeout" if timeout and not merging else reason)
            assert run.call_count == 1

# #527: the expectations come from the Issue's protected-name and R/C/D rules.
# Put each meaningful change in its own pair so one protected path cannot hide another.
content = b"unique source text for copy and rename\n" * 4
path_cases = [
    ({}, {".github/scripts/日本語.sh": content}, [], [".github/scripts/日本語.sh"]),
    ({}, {"src/日本語/AGENTS.md": content}, [], ["src/日本語/AGENTS.md"]),
    ({}, {'.github/a b/"line\n::warning::x##[y" ': content}, [],
     ['.github/a b/"line\n::warning::x##[y" ']),
    ({".github/scripts/old.sh": b"first\n"}, {".github/scripts/old.sh": b"second\n"}, [],
     [".github/scripts/old.sh"]),
    ({"AGENTS.md": content}, {"notes.txt": content}, ["AGENTS.md"], ["AGENTS.md"]),
    ({"notes.txt": content}, {"nested/AGENTS.md": content}, ["notes.txt"], ["nested/AGENTS.md"]),
    ({".github/source.sh": content}, {"copy.txt": content}, [], [".github/source.sh"]),
    ({"source.txt": content}, {"nested/.codex/copy": content}, [], ["nested/.codex/copy"]),
    ({"p/.claude/deleted": content}, {}, ["p/.claude/deleted"], ["p/.claude/deleted"]),
    ({}, {"notes/AGENTS.md ": content, "notes/AGENTS.md.bak": content,
          "notes/.github-extra/test.sh": content}, [], []),
    ({}, {"notes/.github": content}, [], ["notes/.github"]),
    ({}, {"notes/.claude": content}, [], ["notes/.claude"]),
    ({"notes/.codex": content}, {}, ["notes/.codex"], ["notes/.codex"]),
    ({}, {os.fsdecode(b"nested/.codex/invalid-\xff"): content}, [],
     [os.fsdecode(b"nested/.codex/invalid-\xff")]),
]


def run_risk(repo, base, head, mode, env, script=SCRIPTS / "classify-claude-review-risk.sh"):
    return REAL_RUN(["bash", str(script), "owner/repo", "37", base, head, "main",
                     "ai/issue-36", mode], cwd=repo, env=env, capture_output=True, timeout=25)


def run_gate(repo, base, head, env):
    return REAL_RUN(["bash", str(SCRIPTS / "verify-pr-gates.sh"), "--fixed-objects",
                     "owner/repo", "37", "dev", base, head], cwd=repo, env=env,
                    capture_output=True, timeout=25)


issues = {36: dict(number=36, state="open", labels=[])}
for initial, updates, deleted, expected in path_cases:
    with tempfile.TemporaryDirectory() as directory:
        repo = Path(directory) / "work"
        base = make_repository(repo, initial)
        for path in deleted:
            (repo / path).unlink()
        files(repo, updates)
        head = commit(repo, base)
        env = install_gh(directory, view(base, head), pull(base, head), issues)
        classifier = run_risk(repo, base, head, "risk", env)
        assert classifier.returncode == 0 and classifier.stdout == (
            b"high\n" if expected else b"standard\n"), (updates, classifier)
        diagnostic = run_risk(repo, base, head, "list", env)
        assert diagnostic.returncode == 0, diagnostic
        names = json.loads(diagnostic.stdout) if expected else []
        assert [name.encode("latin-1") for name in names] == [os.fsencode(name) for name in expected]
        assert b"::" not in diagnostic.stdout and b"##[" not in diagnostic.stdout
        gate = run_gate(repo, base, head, env)
        assert gate.returncode == bool(expected), (updates, gate)
        if expected:
            assert b"Code Owner" in gate.stderr and diagnostic.stdout in gate.stderr
        else:
            assert gate.stdout == b"fixed-objects-verified\n"


def assert_rejected(repo, base, head, env, reason):
    result = run_risk(repo, base, head, "risk", env)
    assert result.returncode == 1 and not result.stdout and reason in result.stderr, result
    result = run_gate(repo, base, head, env)
    assert result.returncode == 1 and not result.stdout and reason in result.stderr, result


with tempfile.TemporaryDirectory() as directory:
    repo = Path(directory) / "work"
    base = make_repository(repo, {"AGENTS.md": content})
    (repo / "AGENTS.md").rename(repo / "renamed.txt")
    head = commit(repo, base)
    for fault, reason in [("api", b"pr_metadata_failed"), ("drift", b"pr_identity_mismatch")]:
        # Each invocation must see the transition between its own two reads.
        env = install_gh(directory, view(base, head), pull(base, head), issues, fault)
        result = run_risk(repo, base, head, "risk", env)
        assert result.returncode == 1 and not result.stdout and reason in result.stderr, result
        (Path(directory) / "seen").unlink(missing_ok=True)
        result = run_gate(repo, base, head, env)
        assert result.returncode == 1 and not result.stdout and reason in result.stderr, result
    unrelated = commit(repo)
    # A criss-cross history has two equally valid merge bases.
    tree = git(repo, "write-tree")
    left = git(repo, "commit-tree", tree, "-p", base, "-m", "left")
    right = git(repo, "commit-tree", tree, "-p", base, "-m", "right")
    cross_base = git(repo, "commit-tree", tree, "-p", left, "-p", right, "-m", "cross-base")
    cross_head = git(repo, "commit-tree", tree, "-p", right, "-p", left, "-m", "cross-head")
    for invalid_base, invalid_head, reason in [
        (base, "b" * 40, b"git_failed"), (base, unrelated, b"git_failed"),
        (cross_base, cross_head, b"non_unique_merge_base"), (base, base, b"empty_or_incomplete_diff"),
    ]:
        (repo / ".git/HEAD").write_text(invalid_base + "\n")
        env = install_gh(directory, view(invalid_base, invalid_head),
                         pull(invalid_base, invalid_head), issues)
        assert_rejected(repo, invalid_base, invalid_head, env, reason)
    (repo / ".git/HEAD").write_text(base + "\n")

    # Git stays real on the successful paths. Inject failures at the name-status
    # boundary, including a well-framed partial inventory that hides the rename.
    env = install_gh(directory, view(base, head), pull(base, head), issues)
    git_adapter = Path(directory) / "git"
    real_git = shutil.which("git")
    git_adapter.write_text("#!/usr/bin/env python3\nimport os, sys, time\n"
                           f"real_git={real_git!r}\n"
                           "if '--find-copies-harder' not in sys.argv:\n"
                           "    os.execv(real_git, [real_git, *sys.argv[1:]])\n"
                           "fault = os.environ['TEST_FAULT']\n"
                           "if fault == 'exit': sys.exit(1)\n"
                           "if fault == 'warning': print('warning', file=sys.stderr)\n"
                           "if fault == 'oversized': sys.stdout.buffer.write(b'x' * (9 << 20)); sys.exit()\n"
                           "if fault == 'timeout': time.sleep(60)\n"
                           "payloads = {'missing-old': b'A\\0renamed.txt\\0',"
                           " 'missing-new': b'D\\0AGENTS.md\\0',"
                           " 'bad-status': b'X\\0AGENTS.md\\0',"
                           " 'bad-score': b'R999\\0AGENTS.md\\0renamed.txt\\0',"
                           " 'truncated': b'R100\\0AGENTS.md\\0renamed.txt',"
                           " 'duplicate': b'R100\\0AGENTS.md\\0renamed.txt\\0D\\0AGENTS.md\\0'}\n"
                           "if fault in payloads: sys.stdout.buffer.write(payloads[fault])\n"
                           "else: os.execv(real_git, [real_git, *sys.argv[1:]])\n")
    git_adapter.chmod(0o755)
    for fault, reason in [
        ("exit", b"git_failed"), ("warning", b"git_failed"), ("oversized", b"output_limit"),
        ("missing-old", b"diff_inventory_mismatch"), ("missing-new", b"diff_inventory_mismatch"),
        ("bad-status", b"invalid_diff_status"), ("bad-score", b"invalid_diff_status"),
        ("truncated", b"empty_or_incomplete_diff"), ("duplicate", b"duplicate_diff_path"),
    ]:
        assert_rejected(repo, base, head, {**env, "TEST_FAULT": fault}, reason)
    result = run_risk(repo, base, head, "risk", {**env, "TEST_FAULT": "timeout"})
    assert result.returncode == 1 and not result.stdout and b"classification_timeout" in result.stderr

print(f"#527: {len(path_cases)} real Git path cases and fail-closed classifier/gate fixtures passed")

# Execute the real auto-rereview workflow blocks with the trusted base blobs.
# The entry identity and GitHub facts are fixtures. The production context/risk
# boundary is exercised without entering the paid review or merge write steps.

workflow = yaml.safe_load((ROOT / ".github/workflows/claude-auto-rereview.yml").read_text())
context_step = next(step for step in workflow["jobs"]["review"]["steps"] if step.get("id") == "context")
merge_steps = {step["name"]: step for step in workflow["jobs"]["merge"]["steps"]}
assert merge_steps["Check out trusted merge gates"]["with"] == {
    "ref": "${{ needs.review.outputs.base_sha }}", "fetch-depth": 0, "persist-credentials": False,
}
merge_step = merge_steps["Verify merge gates"]
assert merge_step["env"]["HEAD_SHA"] == "${{ needs.review.outputs.head_sha }}"
assert merge_step["env"]["BASE_SHA"] == "${{ needs.review.outputs.base_sha }}"
assert context_step["env"]["HEAD_SHA"] == "${{ steps.entry.outputs.head_sha }}"
assert context_step["env"]["BASE_SHA"] == "${{ steps.entry.outputs.base_sha }}"

with tempfile.TemporaryDirectory() as directory:
    scratch = Path(directory)
    repo = scratch / "work"
    ctx = (SCRIPTS / "build-review-context.sh").read_bytes()
    risk = (SCRIPTS / "classify-claude-review-risk.sh").read_bytes()
    initial = {".github/scripts/" + name: b"unused fixture script\n" for name in [
        "validate-claude-review-output.sh", "classify-claude-review-execution.sh",
        "submit-claude-review.sh", "prepare-claude-auto-rereview-consumer.sh",
        "evaluate-claude-auto-rereview-entry-gate.sh",
    ]}
    initial.update({
        ".github/scripts/build-review-context.sh": ctx,
        ".github/scripts/classify-claude-review-risk.sh": risk,
        ".github/scripts/verify-pr-gates.sh": (SCRIPTS / "verify-pr-gates.sh").read_bytes(),
        ".github/workflows/claude-review.yml":
            b'# review-json-schema: {"type":"object","additionalProperties":false}\n',
        "CLAUDE.md": b"trusted fixture\n", "AGENTS.md": b"trusted fixture\n",
    })
    base = make_repository(repo, initial)
    files(repo, {"ordinary.txt": b"ordinary\n"})
    head = commit(repo, base)
    runtime = scratch / "runner"
    runtime.mkdir()
    identity_path = runtime / "auto-identity.json"
    identity = dict(validated_sha=head, trusted_base_sha=base, base_ref="main", head_ref="ai/issue-36")
    identity_path.write_text(json.dumps(identity))
    metadata = view(base, head)
    metadata.update(files=[dict(path="ordinary.txt", additions=1, deletions=0)],
                    changedFiles=1, url="https://github.com/owner/repo/pull/37",
                    title="Fixture", body="Closes #36", comments=[], reviews=[], commits=[])
    context_issues = {36: {**issues[36], "title": "Issue", "body": "Fixture"}}
    diff = subprocess.check_output(["git", "-C", str(repo), "diff", base, head])
    env = install_gh(directory, metadata, pull(base, head), context_issues, diff=diff)
    output = scratch / "outputs"
    env.update(BASE_SHA=base, HEAD_SHA=head, GITHUB_REPOSITORY="owner/repo", PR_NUMBER="37",
               RUNNER_TEMP=str(runtime), GITHUB_OUTPUT=str(output), HIGH_RISK_MODEL="high-model",
               STANDARD_MODEL="standard-model", TRUSTED_LOGINS="dev", REVIEWER_LOGINS="reviewer",
               DEV_APP_SLUG="dev")

    def step(code, overrides=None):
        return REAL_RUN(["bash", "-c", code], cwd=repo, env={**env, **(overrides or {})},
                        capture_output=True, timeout=25)

    # Supply an untrusted working-tree copy after recording the head object.
    poison = b'#!/usr/bin/env bash\nprintf "%s\\n" high\n'
    files(repo, {".github/scripts/classify-claude-review-risk.sh": poison})
    (repo / ".git/HEAD").write_text(head + "\n")
    result = step(context_step["run"])
    assert result.returncode == 0, result
    assert "model=standard-model\n" in output.read_text()
    assert (runtime / "classify-claude-review-risk.sh").read_bytes() == risk
    output.unlink()
    result = step(context_step["run"], {"BASE_SHA": "b" * 40})
    assert result.returncode != 0 and not output.exists(), result
    broken = context_step["run"].replace('"$BASE_SHA" "$HEAD_SHA" "$base_ref"',
                                         '"$BASE_SHA" "$BASE_SHA" "$base_ref"')
    result = step(broken)
    assert result.returncode != 0 and "model=" not in output.read_text(), result

    (repo / ".git/HEAD").write_text(base + "\n")
    files(repo, {".github/scripts/classify-claude-review-risk.sh": risk})
    result = step(merge_step["run"])
    assert result.returncode == 0, result
    result = step(merge_step["run"], {"HEAD_SHA": base})
    assert result.returncode != 0, result
    files(repo, {".github/scripts/verify-pr-gates.sh": b"#!/usr/bin/env bash\nexit 0\n"})
    result = step(merge_step["run"])
    assert result.returncode != 0, result

print("#527: auto-rereview trusted bootstrap and exact-pair merge wiring passed")

# A1 uses the pinned production blobs and the new ordinary workflow run blocks.
# The synthetic detached head and its changed paths are real Git objects.
intro_base = "90124edc08de61a0a82e51f3eca21b1cf94c94ec"
intro_repo = "suzukure/nssscdl"
intro_branch = "submission/issue-527-risk-classifier"
normal_workflow = ROOT / ".github/workflows/claude-review.yml"
normal_steps = {step.get("id"): step for step in yaml.safe_load(
    normal_workflow.read_text())["jobs"]["review"]["steps"]}
build_step = normal_steps["build-review-context"]
model_step = normal_steps["review-model"]
assert model_step["if"] == "steps.review-entry.outputs.continue == 'true'"
assert model_step["env"]["RISK_CONTRACT"] == "${{ steps.build-review-context.outputs.risk_contract }}"

# Regression workers may have depth 1. Reconstruct the pinned blobs without a
# history fetch and refuse test execution if their bytes ever diverge.
legacy_risk_source = r"""#!/usr/bin/env bash
set -euo pipefail

repo="${1:?repository is required}"
pr_number="${2:?pull request number is required}"
mode="${3:-risk}"

changed_paths="$(gh pr diff "$pr_number" --repo "$repo" --name-only)"
protected_paths="$(
  grep -E '(^|/)(AGENTS\.md|AGENTS\.override\.md|CLAUDE\.md|CLAUDE\.local\.md|CODEOWNERS|\.mcp\.json)$|(^|/)\.(claude|codex|github)(/|$)' \
    <<< "$changed_paths" \
    || true
)"

case "$mode" in
  risk)
    if [ -n "$protected_paths" ]; then
      echo high
    else
      echo standard
    fi
    ;;
  list)
    printf '%s\n' "$protected_paths"
    ;;
  *)
    echo "未対応の分類モードです: ${mode}" >&2
    exit 1
    ;;
esac
"""
legacy_builder_source, removed = re.subn(
    r'\nif \[ -n "\$\{RISK_BASE_SHA:-\}\$\{RISK_HEAD_SHA:-\}" \]; then\n.*?\nfi\n',
    "", (SCRIPTS / "build-review-context.sh").read_text(), count=1, flags=re.DOTALL,
)
assert removed == 1
legacy_builder_source = legacy_builder_source.replace("# fixed-object-risk-context: v1\n", "", 1)

with tempfile.TemporaryDirectory() as directory:
    scratch = Path(directory)
    checkout = scratch / "work"
    script_path = ".github/scripts/classify-claude-review-risk.sh"
    workflow_path = ".github/workflows/claude-review.yml"
    builder_path = ".github/scripts/build-review-context.sh"
    synthetic_base = make_repository(checkout, {
        script_path: legacy_risk_source.encode(),
        builder_path: legacy_builder_source.encode(),
        workflow_path: b"name: Claude Review\n",
        ".github/scripts/validate-claude-review-output.sh": b"unused\n",
        ".github/scripts/summarize-claude-usage.sh": b"unused\n",
        ".github/scripts/evaluate-claude-review-entry-gate.sh": b"unused\n",
        ".github/scripts/classify-claude-review-execution.sh": b"unused\n",
        "CLAUDE.md": b"trusted fixture\n", "AGENTS.md": b"trusted fixture\n",
    })
    assert git(checkout, "rev-parse", f"{synthetic_base}:{script_path}") == (
        "4b0d83407317dba70adcf5a269e8f593c98f6f06")
    assert git(checkout, "rev-parse", f"{synthetic_base}:{builder_path}") == (
        "0f99c4b2d995182e15336c15f3368a79f6f5efbe")
    poison = b"#!/usr/bin/env bash\ntouch ran-untrusted-head\nexit 42\n"
    files(checkout, {script_path: poison, workflow_path: normal_workflow.read_bytes(),
                     builder_path: poison})
    intro_head = commit(checkout, synthetic_base)
    (checkout / ".git/HEAD").write_text(intro_head + "\n")
    patch_bytes = subprocess.check_output(["git", "-C", str(checkout), "diff", synthetic_base, intro_head])
    changed = []
    for line in git(checkout, "diff", "--numstat", synthetic_base, intro_head).splitlines():
        additions, deletions, path = line.split("\t")
        changed.append(dict(path=path, additions=int(additions), deletions=int(deletions)))
    assert {entry["path"] for entry in changed} == {script_path, workflow_path, builder_path}

    runtime = scratch / "runner"
    runtime.mkdir()
    bin_path = scratch / "bin"
    bin_path.mkdir()
    # Only translate the pinned base object name at the Git boundary. All
    # contents, object types, ancestry, diff and hash operations use real Git.
    local_git = shutil.which("git")
    git_shim = bin_path / "git"
    git_shim.write_text("#!/usr/bin/env python3\nimport os, sys\n"
                        f"real={local_git!r}\nfixed={intro_base!r}\nsynthetic={synthetic_base!r}\n"
                        "if os.environ.get('FIXTURE_FAIL_LOOKUP') and sys.argv[1:2]==['show'] and "
                        "sys.argv[2].endswith(':.github/scripts/classify-claude-review-risk.sh'):\n"
                        "    sys.exit(1)\n"
                        "args=[synthetic + a[len(fixed):] if a==fixed or a.startswith(fixed+':') else a\n"
                        "      for a in sys.argv[1:]]\n"
                        "os.execv(real, [real, *args])\n")
    git_shim.chmod(0o755)
    output = scratch / "outputs"
    summary = scratch / "summary"
    scenario = scratch / "scenario.json"
    adapter = bin_path / "gh"
    adapter.write_text("""#!/usr/bin/env python3
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1]
case = json.loads((root / "scenario.json").read_text())
args = sys.argv[1:]
repo = "suzukure/nssscdl"
base, head, branch = (case[key] for key in ("base", "head", "branch"))
labels = [{"name": name} for name in case.get("labels", [])]
pr = {"number": 37, "state": "open", "draft": case.get("draft", False), "labels": labels,
      "base": {"repo": {"full_name": repo, "id": 8}, "sha": base, "ref": "main"},
      "head": {"repo": {"full_name": case.get("head_repo", repo), "id": 8}, "sha": head, "ref": branch},
      "user": {"login": "nssscdl-chatgpt-dev[bot]", "id": case.get("author_id", 323046280),
               "type": case.get("author_type", "Bot")}}
closing = case.get("closing", [527])
if args[:2] == ["api", "graphql"]:
    assert args[2:5] == ["-F", "pr=37", "-f"]
    result = {"data": {"repository": {"nameWithOwner": repo, "pullRequest":
        {"number": 37, "state": "OPEN", "isDraft": False, "headRefOid": head, "baseRefOid": base,
         "closingIssuesReferences": {"pageInfo": {"hasNextPage": case.get("more_issues", False)},
            "nodes": [{"number": n, "repository": {"nameWithOwner": repo}} for n in closing]}}}}}
elif args == ["api", f"repos/{repo}/pulls/37"]:
    if case.get("api_failure"): sys.exit(1)
    result = pr
elif args[:2] == ["api", f"repos/{repo}/git/ref/heads/main"]:
    result = {"ref": "refs/heads/main", "object": {"sha": case.get("tip", base)}}
    if args[2:] == ["--jq", ".object.sha"]:
        print(result["object"]["sha"])
        sys.exit(0)
elif args == ["api", f"repos/{repo}/issues/527"]:
    result = {"number": 527, "state": "open", "title": "Fixture", "body": "Fixture",
              "labels": [{"name": name} for name in case.get("issue_labels", [])]}
elif args[:3] == ["api", "--paginate", "--slurp"] and args[3].startswith(f"repos/{repo}/actions/runs?"):
    result = [{"total_count": 0, "workflow_runs": []}]
elif args[:3] == ["pr", "view", "37"]:
    result = {"number": 37, "state": "OPEN", "isDraft": pr["draft"], "title": "Fixture",
              "body": "Closes #527", "url": f"https://github.com/{repo}/pull/37", "author": pr["user"],
              "baseRefName": "main", "headRefName": branch, "baseRefOid": base, "headRefOid": head,
              "changedFiles": len(case["files"]), "files": case["files"], "labels": labels,
              "commits": [], "comments": [], "reviews": [],
              "closingIssuesReferences": [{"number": n, "url": f"https://github.com/{repo}/issues/{n}"} for n in closing]}
elif args[:3] == ["pr", "diff", "37"]:
    if "--name-only" in args:
        (root / "legacy-called").touch()
        if case.get("classifier_failure"): sys.exit(1)
        print(case.get("legacy_path", ".github/scripts/classify-claude-review-risk.sh"))
    else:
        sys.stdout.buffer.write((root / "raw.diff").read_bytes())
    sys.exit(0)
else:
    sys.exit(2)
print(json.dumps(result))
""")
    adapter.chmod(0o755)
    (scratch / "raw.diff").write_bytes(patch_bytes)
    env = {key: value for key, value in os.environ.items() if not key.startswith("BASH_FUNC_")}
    env.update(PATH=str(bin_path) + os.pathsep + os.environ["PATH"], GITHUB_REPOSITORY=intro_repo,
               PR_NUMBER="37", BASE_REF="main", HEAD_REF=intro_branch, SOURCE_BASE_SHA=intro_base,
               REVIEWED_HEAD_SHA=intro_head, BASE_SHA=intro_base, HEAD_SHA=intro_head,
               RUNNER_TEMP=str(runtime), GITHUB_OUTPUT=str(output), GITHUB_STEP_SUMMARY=str(summary),
               TRUSTED_LOGINS="nssscdl-chatgpt-dev[bot]", REVIEWER_LOGINS="reviewer",
               STANDARD_MODEL="standard-model", HIGH_RISK_MODEL="high-model",
               RISK_BASE_SHA="invalid-for-new-builder", RISK_HEAD_SHA="invalid-for-new-builder")
    defaults = dict(base=intro_base, head=intro_head, branch=intro_branch, files=changed)

    def run_intro(step, facts=None, **overrides):
        output.unlink(missing_ok=True)
        (scratch / "legacy-called").unlink(missing_ok=True)
        scenario.write_text(json.dumps({**defaults, **(facts or {})}))
        result = REAL_RUN(["bash", "-c", step["run"]], cwd=checkout, env={**env, **overrides},
                          capture_output=True, timeout=45)
        assert not (checkout / "ran-untrusted-head").exists()
        return result

    result = run_intro(build_step)
    assert result.returncode == 0, result
    assert "risk_contract=issue-527-introduction\n" in output.read_text()
    assert "旧 context builder" in summary.read_text()
    assert git(checkout, "hash-object", str(runtime / "classify-claude-review-risk.sh")) == (
        "4b0d83407317dba70adcf5a269e8f593c98f6f06")
    assert git(checkout, "hash-object", str(runtime / "build-review-context.sh")) == (
        "0f99c4b2d995182e15336c15f3368a79f6f5efbe")
    result = run_intro(model_step, RISK_CONTRACT="issue-527-introduction")
    assert result.returncode == 0, result
    assert output.read_text().splitlines() == [
        "model=high-model", "risk=high", "budget_arg=--max-budget-usd 2.10", "effort_arg=--effort high"]
    assert (scratch / "legacy-called").exists()

    for facts in [
        {"closing": [526]}, {"closing": [527, 528]}, {"more_issues": True},
        {"branch": "ai/issue-527"}, {"author_id": 7}, {"author_type": "User"},
        {"labels": ["human-review-required"]}, {"labels": ["ai-followup-in-progress"]},
        {"issue_labels": ["human-review-required"]}, {"draft": True}, {"head_repo": "other/fork"},
        {"base": "a" * 40}, {"head": "a" * 40}, {"tip": "a" * 40}, {"api_failure": True},
    ]:
        result = run_intro(model_step, facts, RISK_CONTRACT="issue-527-introduction")
        assert result.returncode != 0 and not output.exists(), (facts, result)
        assert not (scratch / "legacy-called").exists()
    result = run_intro(build_step, {"closing": [526]})
    assert result.returncode != 0 and "risk_contract=" not in output.read_text(), result

    for facts in [{"legacy_path": "ordinary.txt"}, {"classifier_failure": True}]:
        result = run_intro(model_step, facts, RISK_CONTRACT="issue-527-introduction")
        assert result.returncode != 0 and not output.exists(), (facts, result)
        assert (scratch / "legacy-called").exists()

    # A compatible blob can only be selected through the checked introduction.
    result = run_intro(model_step, RISK_CONTRACT="fixed-objects")
    assert result.returncode != 0 and not (scratch / "legacy-called").exists(), result
    legacy_at_runtime = runtime / "classify-claude-review-risk.sh"
    trusted_risk = legacy_at_runtime.read_bytes()
    legacy_at_runtime.write_bytes(b"#!/usr/bin/env bash\ntouch ran-untrusted-head\necho high\n")
    result = run_intro(model_step, RISK_CONTRACT="issue-527-introduction")
    assert result.returncode != 0 and not output.exists(), result
    legacy_at_runtime.write_bytes(trusted_risk)

    result = run_intro(build_step, FIXTURE_FAIL_LOOKUP="1")
    assert result.returncode != 0 and "risk_contract=" not in output.read_text(), result
    assert run_intro(build_step).returncode == 0

    timeout_shim = bin_path / "timeout"
    real_timeout = shutil.which("timeout")
    timeout_shim.write_text("#!/usr/bin/env python3\nimport os, sys\n"
                            f"timeout={real_timeout!r}\n"
                            "if sys.argv[1:3] == ['20s', 'bash'] and "
                            "sys.argv[3].endswith('/classify-claude-review-risk.sh'):\n"
                            "    print('unknown')\n    sys.exit(0)\n"
                            "os.execv(timeout, [timeout, *sys.argv[1:]])\n")
    timeout_shim.chmod(0o755)
    result = run_intro(model_step, RISK_CONTRACT="issue-527-introduction")
    assert result.returncode != 0 and not output.exists(), result
    timeout_shim.unlink()

    # The old classifier cannot satisfy a fixed-object caller, and the current
    # classifier still rejects the old three-argument protocol.
    result = REAL_RUN(["bash", str(legacy_at_runtime), intro_repo, "37", intro_base,
                       intro_head, "main", intro_branch, "risk"],
                      cwd=checkout, env=env, capture_output=True, timeout=10)
    assert result.returncode != 0 and not result.stdout, result
    result = REAL_RUN(["bash", str(SCRIPTS / "classify-claude-review-risk.sh"), intro_repo, "37", "risk"],
                      cwd=checkout, env=env, capture_output=True, timeout=10)
    assert result.returncode != 0 and b"invalid_arguments" in result.stderr, result
    result = run_intro(model_step, RISK_CONTRACT="unknown")
    assert result.returncode != 0 and not output.exists(), result

print("#527 A1: pinned old builder/classifier with ordinary review run blocks passed")
