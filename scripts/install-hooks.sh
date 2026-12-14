#!/bin/sh
# Install the repository's own gate as the shared Git hooks.
#
# `scripts/pre-commit` is the single authoritative version, so the hooks are
# links to it, never copies: a copy drifts silently the first time someone edits
# the original.
#
# A link has one failure mode a copy does not. Git keeps one hooks directory per
# repository (`git rev-parse --git-common-dir`), shared by every worktree, so a
# link that points into a worktree dies with that worktree — and Git skips a hook
# it cannot execute *silently*, which leaves the gate off without anyone
# noticing. This project parks agent worktrees under the system temporary
# directory, so the source is chosen to outlive them (see `choose_source`) and
# the link is relative, so moving the repository does not break it either.
#
# `pnpm install` runs this through `prepare` on every install. It is quiet when
# the hooks are already right, and it never fails the install: an image that
# ships the source without `.git` has nothing to install.

set -u

# Report what changed. Nothing is printed when there was nothing to do.
note() {
  printf 'hooks: %s\n' "$*"
}

# Bail out with an explanation. Always succeeds: `prepare` must not fail install.
skip() {
  printf 'hooks: %s; skipped\n' "$*" >&2
  exit 0
}

# Directories that disappear with the worktree that owns them. `/var` and
# `/tmp` are symlinks to `/private/...` on macOS, and git reports the resolved
# form while `$TMPDIR` may keep the unresolved one, so both spellings are
# compared.
is_disposable() {
  disposable_path=$1
  case $disposable_path in
    /private/*) disposable_path=${disposable_path#/private} ;;
  esac
  case $disposable_path in
    /tmp/*|/var/tmp/*) return 0 ;;
  esac
  if [ -n "${TMPDIR:-}" ]; then
    disposable_tmp=${TMPDIR%/}
    case $disposable_tmp in
      /private/*) disposable_tmp=${disposable_tmp#/private} ;;
    esac
    case $disposable_path in
      "$disposable_tmp"/*) return 0 ;;
    esac
  fi
  return 1
}

# Pick the checkout whose `scripts/pre-commit` the hooks should point at.
#
# The choice must not depend on where the install happens to run: every worktree
# shares one hooks directory, so "last install wins" would move the gate around
# and could leave it pointing at a directory that is about to be deleted. It is
# derived from the repository topology instead.
#
# 1. The checkout next to `$common`, which is where `.git` lives in a plain
#    clone. This is the normal case and the canonical shape `../../scripts/...`.
# 2. The first worktree that survives. Needed because this repository's main
#    checkout is marked `bare`, so there is no working copy next to `.git` at
#    all and every real checkout is a linked worktree. Agent worktrees under the
#    temporary directory are skipped: a link into one dies with it and silently
#    switches the gate off.
choose_source() {
  primary=$(dirname "$common")
  if [ -f "$primary/scripts/pre-commit" ]; then
    printf '%s\n' "$primary/scripts/pre-commit"
    return 0
  fi

  git worktree list --porcelain 2>/dev/null | while IFS= read -r line; do
    case $line in
      'worktree '*) ;;
      *) continue ;;
    esac
    candidate=${line#worktree }
    is_disposable "$candidate" && continue
    [ -f "$candidate/scripts/pre-commit" ] || continue
    printf '%s\n' "$candidate/scripts/pre-commit"
    break
  done
}

# Relative path from directory $2 to file $1, both absolute.
relative_to() {
  target=$1
  start=$2
  up=
  while [ "$start" != / ]; do
    case $target in
      "$start"/*) printf '%s\n' "$up${target#"$start"/}"; return 0 ;;
    esac
    start=$(dirname "$start")
    up=../$up
  done
  printf '%s\n' "$up${target#/}"
}

command -v git >/dev/null 2>&1 || skip 'git not found'

common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) \
  || common=$(git rev-parse --git-common-dir 2>/dev/null) \
  || skip 'not a Git work tree'
[ -n "$common" ] || skip 'not a Git work tree'
common=$(cd "$common" 2>/dev/null && pwd -P) || skip 'cannot resolve the Git directory'

hooks_dir=$common/hooks
[ -d "$hooks_dir" ] || skip "no hooks directory at $hooks_dir"

source=$(choose_source)
[ -n "$source" ] || skip 'no checkout with scripts/pre-commit to link to'
source=$(cd "$(dirname "$source")" && pwd -P)/pre-commit \
  || skip 'cannot resolve scripts/pre-commit'
[ -x "$source" ] || skip "$source is not executable"

target=$(relative_to "$source" "$hooks_dir")
[ -n "$target" ] || skip 'cannot build a relative hook path'

linked=
for name in pre-commit pre-merge-commit; do
  destination=$hooks_dir/$name
  if [ -L "$destination" ] && [ "$(readlink "$destination")" = "$target" ]; then
    continue
  fi
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    rm -f "$destination" || skip "cannot replace $destination"
  fi
  ln -s "$target" "$destination" || skip "cannot link $destination"
  linked=${linked:+$linked }$name
done

[ -z "$linked" ] || note "linked $linked -> $target"
