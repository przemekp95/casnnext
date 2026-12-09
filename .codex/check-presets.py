import argparse
import json
import os
from pathlib import Path
import runpy
import shlex
import subprocess
import sys


BUILT_INS = {"quick", "changed", "plan", "full"}
CHECKS = {"backup", "integration", "playwright"}
CONFIG = Path(".codex/check-presets.json")


def recipes(value, label):
    if not isinstance(value, list) or not all(
        isinstance(command, list) and command
        and all(isinstance(arg, str) and "\0" not in arg for arg in command)
        and command[0]
        for command in value
    ):
        raise ValueError(f"{label} must contain arrays of command arguments")
    return [tuple(command) for command in value]


def read_config():
    config = json.loads(CONFIG.read_text(encoding="utf-8"))
    quick = recipes(config["quick"], "quick")
    checks = config.get("checks", {})
    named = config.get("presets", {})
    covered = config.get("full_covers", [])
    if not isinstance(checks, dict) or set(checks) - CHECKS:
        raise ValueError("checks may only contain backup, integration and playwright")
    if not isinstance(named, dict) or BUILT_INS.intersection(named):
        raise ValueError("presets must use project-specific names")
    if (not isinstance(covered, list)
            or any(not isinstance(check, str) or check not in CHECKS for check in covered)):
        raise ValueError("full_covers may only contain backup, integration and playwright")
    return (quick, {name: recipes(value, name) for name, value in checks.items()},
            {name: recipes(value, name) for name, value in named.items()}, set(covered))


def git_output(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def changed_files(ref):
    try:
        revision = git_output("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")
        base = git_output("merge-base", "HEAD", revision.decode("ascii").strip())
        tracked = git_output("diff", "--name-only", "--no-renames", "-z",
                             base.decode("ascii").strip(), "--")
        untracked = git_output("ls-files", "--others", "--exclude-standard", "-z")
    except subprocess.CalledProcessError:
        return None
    return sorted({os.fsdecode(path) for path in (tracked + untracked).split(b"\0") if path})


def changed_plan(ref, quick, checks, covered):
    impact = runpy.run_path(".github/scripts/ci-impact.py")
    files = changed_files(ref)
    plan = impact["classify"](files, *impact["read_config"]())
    commands = list(quick)
    selected = plan["checks"]
    if plan["scope"] == "full":
        commands = [("./.codex/verify",)]
        selected = [check for check in selected if check not in covered]
    for check in selected:
        commands.extend(checks.get(check, []))
    return {**plan, "base": ref, "files": files, "commands": list(dict.fromkeys(commands))}


def main():
    parser = argparse.ArgumentParser(description="Run project checks from the repository root")
    parser.add_argument("preset", default="quick", nargs="?",
                        help="quick, changed, plan, full or a project-specific preset")
    parser.add_argument("--base", help="comparison ref for changed or plan (default: origin/main)")
    args = parser.parse_args()
    if args.base is not None and args.preset not in {"changed", "plan"}:
        parser.error("--base requires changed or plan")

    try:
        if args.preset == "full":
            commands = [("./.codex/verify",)]
        else:
            quick, checks, named, covered = read_config()
            if args.preset in {"changed", "plan"}:
                plan = changed_plan(args.base or "origin/main", quick, checks, covered)
                if args.preset == "plan":
                    print(json.dumps(plan, indent=2))
                    return 0
                print(f"{plan['scope']}: {plan['reason']}", file=sys.stderr)
                commands = plan["commands"]
            elif args.preset == "quick":
                commands = quick
            elif args.preset in named:
                commands = named[args.preset]
            else:
                parser.error(f"unknown preset: {args.preset!r}")

        for command in commands:
            print(f"+ {shlex.join(command)}", file=sys.stderr)
            subprocess.run(command, check=True)
    except subprocess.CalledProcessError as error:
        return error.returncode if error.returncode > 0 else 128 - error.returncode
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f"check: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
