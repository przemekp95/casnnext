#!/usr/bin/env bash
set -euo pipefail

install_archive() {
  local package="$1" url="$2" expected_sha="$3"
  shift 3
  local directory archive
  directory="$(mktemp -d "${RUNNER_TEMP:?}/$package.XXXXXX")"
  archive="$directory/$package.tar.gz"

  if curl --proto '=https' --retry 2 --max-time 25 -fsSLo "$archive" "$url"; then
    printf '%s  %s\n' "$expected_sha" "$archive" | sha256sum --check
    tar -xzf "$archive" --directory "$directory" --strip-components=1 "$@"
    printf '%s\n' "$directory" >> "${GITHUB_PATH:?}"
  else
    sudo apt-get update && sudo apt-get install --yes "$package"
  fi
}

for tool in "$@"; do
  case "$tool" in
    age)
      if ! command -v age >/dev/null || ! command -v age-keygen >/dev/null; then
        install_archive age \
          'https://github.com/FiloSottile/age/releases/download/v1.3.1/age-v1.3.1-linux-amd64.tar.gz' \
          'bdc69c09cbdd6cf8b1f333d372a1f58247b3a33146406333e30c0f26e8f51377' age/age age/age-keygen
      fi
      ;;
    rg)
      if ! command -v rg >/dev/null; then
        install_archive ripgrep \
          'https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/ripgrep-15.1.0-x86_64-unknown-linux-musl.tar.gz' \
          '1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599' \
          ripgrep-15.1.0-x86_64-unknown-linux-musl/rg
      fi
      ;;
    *) printf 'Unsupported test tool: %s\n' "$tool" >&2; exit 2 ;;
  esac
done
