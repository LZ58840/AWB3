# Python tests and lint. The venv (tools/.venv, gitignored) is not an input. The checks run
# with the interpreter of the venv by its path. This probe hashes the Python version and the installed
# packages in its place (not cached on purpose). It needs the heph home at <repo>/.heph (the default).
target(
    name = "venv",
    driver = "bash",
    runtime_pass_env = ["PATH"],
    cache = False,
    run = [
        'V="${WORKSPACE_ROOT%%/.heph/sandbox/*}/tools/.venv"',
        '[ -f "$V/pyvenv.cfg" ] || { echo "missing $V: python3 -m venv tools/.venv && tools/.venv/bin/pip install -r tools/requirements.txt" >&2; exit 1; }',
        'grep "^version" "$V/pyvenv.cfg" > $OUT',
        "find \"$V/lib\" -maxdepth 3 -name '*.dist-info' | sed 's|.*/||' | sort >> $OUT",
    ],
    out = "venv.txt",
)

CACHE = {"enabled": True, "history": 10}  # keep the results of other branches

# A test that reads a file outside tools/ needs that file listed here (abs = True counts from the repo root).
target(
    name = "pytest",
    driver = "bash",
    labels = ["test", "ci", "ci_static"],
    deps = [
        glob("*.py"),
        glob("tests/**", exclude = ["**/__pycache__/**"]),
    ],
    hash_deps = [":venv"],
    runtime_pass_env = ["PATH"],
    cache = CACHE,
    run = [
        'V="${WORKSPACE_ROOT%%/.heph/sandbox/*}/tools/.venv"',
        '"$V"/bin/python -I -B -m pytest tests -q -p no:cacheprovider | tee pytest.log',
        "grep -oE '[0-9]+ (passed|failed)' pytest.log > $OUT || true",
    ],
    out = "pytest.txt",
)

# All files that a plain `ruff check` in the repo root checks, wherever they are.
# ruff reads .gitignore up to the root of the checkout, and .heph/.gitignore ignores every sandbox. Without --no-respect-gitignore it checks nothing and passes.
target(
    name = "lint_py",
    driver = "bash",
    labels = ["ci", "ci_static"],
    deps = [
        glob("**/*.{py,pyi,ipynb}", exclude = ["node_modules/**", ".*/**", "tools/.venv/**", "dist/**", "coverage/**", "spike-images/**", "test/fixtures/private/**"], abs = True),
        file("ruff.toml", abs = True),
        glob("*/**/{ruff.toml,.ruff.toml,pyproject.toml}", exclude = ["node_modules/**", ".*/**", "tools/.venv/**"], abs = True),
    ],
    hash_deps = [":venv"],
    runtime_pass_env = ["PATH"],
    cache = CACHE,
    run = [
        'cd "$WORKSPACE_ROOT"',
        '"${WORKSPACE_ROOT%%/.heph/sandbox/*}/tools/.venv/bin/ruff" check --no-cache --no-respect-gitignore',
        'echo ok > "$OLDPWD/$OUT"',
    ],
    out = "lint_py.txt",
)
