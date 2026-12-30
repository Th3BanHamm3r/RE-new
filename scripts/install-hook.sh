#!/bin/sh
set -eu

if ! git rev-parse --show-toplevel > /dev/null 2>&1 || [ -n "$(git rev-parse --show-prefix)" ]; then
    echo "No Git repository at this root. Run make install again after git init."
    exit 0
fi

chmod +x .githooks/pre-commit
configured=$(git config --get core.hooksPath || true)
case "$configured" in
    .githooks | .githooks/ | "$PWD/.githooks") ;;
    "")
        # Do not disable unrelated local hooks by switching directories.
        hooks=$(git rev-parse --git-path hooks)
        for file in "$hooks"/*; do
            case "$file" in *.sample) continue ;; esac
            if [ -f "$file" ] && [ -x "$file" ]; then
                echo "Keeping existing Git hooks. Have your pre-commit hook run .githooks/pre-commit." >&2
                exit 1
            fi
        done
        git config --local core.hooksPath .githooks
        ;;
    *)
        echo "Keeping custom core.hooksPath. Have your pre-commit hook run .githooks/pre-commit." >&2
        exit 1
        ;;
esac
echo "Git pre-commit hook enabled (make check)."
