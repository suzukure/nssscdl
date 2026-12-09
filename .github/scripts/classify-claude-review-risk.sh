#!/usr/bin/env bash
set -euo pipefail
# fixed-object-risk: v1

# The mode is last so the former three-argument classifier rejects this call.
exec python3 -IB - "$@" <<'PYTHON'
import json
import os
from pathlib import Path
import re
import resource
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

LIMIT = 8 * 1024 * 1024
deadline = time.monotonic() + 20
SHA = rb"[0-9a-f]{40}"
FILES = {b"AGENTS.md", b"AGENTS.override.md", b"CLAUDE.md", b"CLAUDE.local.md",
         b"CODEOWNERS", b".mcp.json"}
PROTECTED_ELEMENTS = {b".claude", b".codex", b".github"}
git_env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
git_env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null",
               GIT_ATTR_NOSYSTEM="1", GIT_NO_REPLACE_OBJECTS="1", LC_ALL="C")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def cap_output():
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT + 1, LIMIT + 1))


def command(args, reason, **kwargs):
    remaining = deadline - time.monotonic()
    require(remaining > 0, "classification_timeout")
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        try:
            result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=output, stderr=errors,
                                    timeout=remaining, preexec_fn=cap_output, **kwargs)
        except subprocess.TimeoutExpired:
            raise ValueError("classification_timeout") from None
        require(output.tell() <= LIMIT and errors.tell() <= LIMIT, "output_limit")
        require(result.returncode == 0 and errors.tell() == 0, reason)
        output.seek(0)
        return output.read()


def git(*args, cwd=None):
    return command(["git", "--no-replace-objects", *args], "git_failed", cwd=cwd, env=git_env)


def identity(repo, number, base, head, base_ref, head_ref):
    raw = command(["gh", "api", f"repos/{repo}/pulls/{number}"], "pr_metadata_failed")
    try:
        pr = json.loads(raw)
        require(type(pr["number"]) is int and pr["number"] == int(number), "pr_identity_mismatch")
        require(pr["base"]["repo"]["full_name"] == pr["head"]["repo"]["full_name"] == repo
                and pr["base"]["sha"] == base and pr["head"]["sha"] == head
                and pr["base"]["ref"] == base_ref
                and pr["head"]["ref"] == head_ref, "pr_identity_mismatch")
        ref = json.loads(command(["gh", "api", f"repos/{repo}/git/ref/heads/{quote(base_ref)}"],
                                 "base_ref_failed"))
        require(ref["ref"] == f"refs/heads/{base_ref}" and ref["object"]["sha"] == base,
                "base_ref_mismatch")
    except (KeyError, TypeError, json.JSONDecodeError):
        raise ValueError("pr_identity_mismatch") from None


def inventory(raw, detect_copies):
    require(raw.endswith(b"\0"), "empty_or_incomplete_diff")
    fields = iter(raw[:-1].split(b"\0"))
    changed, paths, sources = {}, set(), set()

    def path():
        value = next(fields, b"")
        require(all(part not in {b"", b".", b".."} for part in value.split(b"/")),
                "invalid_diff_path")
        return value

    def change(name, status):
        require(name not in changed, "duplicate_diff_path")
        changed[name] = status

    for status in fields:
        first = path()
        if status in {b"A", b"D", b"M", b"T"}:
            change(first, status)
            paths.add(first)
            continue
        require(detect_copies and re.fullmatch(rb"[RC](?:0[0-9]{2}|100)", status),
                "invalid_diff_status")
        second = path()
        require(first != second, "invalid_diff_pair")
        paths.update((first, second))
        change(second, b"A")
        if status.startswith(b"R"):
            change(first, b"D")
        else:
            sources.add(first)
    require(all(changed.get(source) != b"A" for source in sources), "invalid_copy_source")
    return changed, paths


def main():
    require(len(sys.argv) == 8, "invalid_arguments")
    repo, number, base, head, base_ref, head_ref, mode = sys.argv[1:]
    require(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo)
            and re.fullmatch(r"[1-9][0-9]*", number)
            and all(re.fullmatch(SHA, sha.encode("ascii")) for sha in (base, head))
            and base_ref and head_ref and mode in {"risk", "list"}, "invalid_arguments")
    identity(repo, number, base, head, base_ref, head_ref)
    require(git("rev-parse", "--is-shallow-repository") == b"false\n", "shallow_repository")
    objects = git("rev-parse", "--path-format=absolute", "--git-path", "objects")
    require(objects.endswith(b"\n") and b"\n" not in objects[:-1], "invalid_object_directory")
    object_dir = Path(os.fsdecode(objects[:-1]))
    require(object_dir.is_absolute() and object_dir.is_dir(), "invalid_object_directory")

    # Read only objects from the checkout. Ignore its refs, config, attributes,
    # grafts, replace refs, and any promisor remote in the isolated bare repo.
    with tempfile.TemporaryDirectory() as scratch:
        git("init", "--quiet", "--bare", "--template=", "--object-format=sha1", cwd=scratch)
        (Path(scratch) / "objects/info/alternates").write_bytes(objects)
        for sha in (base, head):
            require(git("cat-file", "-t", sha, cwd=scratch) == b"commit\n", "invalid_commit")
        ancestor = git("merge-base", "--all", base, head, cwd=scratch)
        require(re.fullmatch(SHA + rb"\n", ancestor), "non_unique_merge_base")
        revisions = [ancestor[:-1].decode("ascii"), head, "--"]
        options = ["diff", "--name-status", "-z", "--no-ext-diff", "--no-textconv",
                   "--ignore-submodules=none", "--no-relative"]
        plain, _ = inventory(git(*options, "--no-renames", *revisions, cwd=scratch), False)
        classified, paths = inventory(git(*options, "-M", "-C", "--find-copies-harder", "-l0",
                                          *revisions, cwd=scratch), True)
        require(classified == plain, "diff_inventory_mismatch")
    identity(repo, number, base, head, base_ref, head_ref)

    protected = []
    for name in sorted(paths):
        elements = name.split(b"/")
        if elements[-1] in FILES or PROTECTED_ELEMENTS.intersection(elements):
            protected.append(name)
    if mode == "risk":
        print("high" if protected else "standard")
    elif protected:
        # Latin-1 gives a reversible byte mapping, including non-UTF-8 names.
        print(json.dumps([name.decode("latin-1") for name in protected], ensure_ascii=True)
              .replace("\x7f", r"\u007f").replace(":", r"\u003a").replace("#", r"\u0023"))


try:
    main()
except (ValueError, OSError, subprocess.SubprocessError) as error:
    reason = error.args[0] if type(error) is ValueError else "classification_failed"
    print(f"保護パスの分類を停止しました ({reason})。", file=sys.stderr)
    sys.exit(1)
PYTHON
