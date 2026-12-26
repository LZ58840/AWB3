# Cached targets for every check, the build and the app. A target does not run again when its inputs did not change.
#   heph run ci //...                      all checks (run this before a push)
#   heph run test //...                    tests only
#   heph run //:test_flows_rest --raw      one target, with the output of the tool
#   heph run //:red_first -- --base origin/main    each new test must fail on the base (never cached)
#   heph run //:playtest -- <subreddit>    typecheck, build, then `devvit playtest` (never cached). It does not rebuild after an
#                                          edit: run `heph run //:build` in a second terminal.
#   heph run //:calibration                the private S9 data, only on the owner's computer
# Run `npm ci` first. For the edit-and-test loop, keep `npm run test:watch`.
#
# Each `ci` target has one part label (ci_flows, ci_props, ci_rest or ci_static), and GitHub runs the parts in parallel jobs
# (.github/workflows/app.yml).
#
# node_modules is not an input. It has 27k files, and a copy into a sandbox takes about 3 s per run.
# Each node target links the installed tree into its sandbox instead. This needs the heph home at
# <repo>/.heph (the default). The target hashes the two lock files below in place of node_modules,
# because npm rewrites node_modules/.package-lock.json at each install. A manual edit inside
# node_modules is not seen.
#
# A target can read only the files that it lists. In the sandbox, a file that is not listed gives
# ENOENT or "Failed to resolve import". Add that file to the target that failed.

# The node binary of the host is not hashed. This probe hashes its version (not cached on purpose).
target(
    name = "toolchain",
    driver = "bash",
    runtime_pass_env = ["PATH"],
    cache = False,
    run = "node --version > $OUT",
    out = "toolchain.txt",
)

LOCKS = [file("package-lock.json"), file("node_modules/.package-lock.json"), ":toolchain"]
CFG = [file("package.json"), file("tsconfig.json"), file("vitest.config.ts")]
LINK = 'R="${WORKSPACE_ROOT%%/.heph/sandbox/*}/node_modules"; mkdir node_modules; ln -s "$R"/* "$R"/.bin node_modules/'
PRIVATE = "test/fixtures/private/**"  # local only, gitignored

SRC = [glob("src/**"), file("devvit.json")]
CORE = [glob("src/core/**")]

# Every test target gets all of test/ but the tests: some tests make one case per file of a folder, so a missing file would drop a test and still pass.
HELPERS = [glob("test/**", exclude = ["test/**/*.test.ts", "**/__pycache__/**", PRIVATE])]

# `node --run` runs a script of package.json, so each command has one definition. `cpu` is what the target reserves; it is not hashed.
def node(name, run, deps, out, labels, cpu = 1, hash_deps = [], **kwargs):
    target(
        name = name,
        driver = "bash",
        labels = labels,
        deps = CFG + deps,
        hash_deps = LOCKS + hash_deps,
        runtime_pass_env = ["PATH"],
        cache = {"enabled": True, "history": 10},  # keep the results of other branches
        resources = {"cpu": cpu},
        run = [LINK] + run,
        out = out,
        **kwargs
    )

# The sandbox has only the test files of the target, so vitest needs no file filter. The JSON report names each test that ran.
# The sandbox has no CI variable. Without CI=1, vitest accepts .only, which skips tests, and writes a snapshot that is missing. Both would pass.
def vitest(name, tests, srcs, part, script = "test", flags = "", cpu = 1, env = {}):
    node(
        name,
        run = ["node --run " + script + " -- --no-allowOnly --maxWorkers=${resource:cpu} --reporter=default --reporter=json --outputFile.json=$OUT " + flags],
        deps = [file(t) for t in tests] + srcs + HELPERS,
        out = name + ".json",
        labels = ["test", "ci", part],
        cpu = cpu,
        env = dict({"NO_COLOR": "1", "CI": "1"}, **env),
    )

# Each test file is in exactly one group. A file that no group names runs in test_misc, so a new file needs no BUILD edit.
TESTS = [t for t in heph.fs.glob("test/**/*.test.ts") if not t.startswith(("test/calibration/", "test/fixtures/private/"))]
CASCADE = ["test/image/cascade.test.ts"]  # 15 s with coverage, 3 s without, and it adds no coverage
FLOWS_REPOST = ["test/flows/repost.test.ts"]
FLOWS_REPOST_PARTS = [t for t in TESTS if t.startswith("test/flows/repost") and t not in FLOWS_REPOST]
FLOWS_REST = [t for t in TESTS if t.startswith("test/flows/") and not t.startswith("test/flows/repost")]
CORE_AND_IMAGE = [t for t in TESTS if t.startswith(("test/core/", "test/image/")) and t not in CASCADE]
REPLAY = [t for t in TESTS if t.startswith("test/replay/")]
PROPS = {"sequences": (20261207, 200), "repost": (20261122, 200)}  # name: (first seed, runs in total)
TOOLS = ["calibrate", "organize-pairs", "legacy-settings"]
RED_FIRST = ["test/tools/red-first.test.ts"]

vitest(
    "coverage",
    CORE_AND_IMAGE,
    CORE,
    "ci_rest",
    flags = "--coverage.enabled --coverage.reporter=text " + " ".join(["--coverage.thresholds.%s=90" % m for m in ["lines", "functions", "branches", "statements"]]),
    cpu = 2,
)
vitest("test_cascade", CASCADE, CORE, "ci_rest")

FLOWS_SRC = SRC + [file("tools/rgb.ts")]
vitest("test_flows_repost", FLOWS_REPOST, FLOWS_SRC, "ci_flows")
vitest("test_flows_repost_parts", FLOWS_REPOST_PARTS, FLOWS_SRC, "ci_flows", cpu = 2)
vitest("test_flows_rest", FLOWS_REST, FLOWS_SRC, "ci_flows", cpu = 2)

# The seeds are fixed, because a cached pass never tries a new one. By hand: AWB_PROPS_SEED=<n> npx vitest run test/props
[
    vitest(
        "test_props_%s_%d" % (name, i),
        ["test/props/%s.test.ts" % name],
        FLOWS_SRC,
        "ci_props",
        env = {"AWB_PROPS_SEED": str(seed + i), "AWB_PROPS_RUNS": str(runs // 4)},
    )
    for name, (seed, runs) in PROPS.items()
    for i in range(4)
]

vitest("test_replay", REPLAY, SRC, "ci_rest")
[vitest("test_" + t.replace("-", "_"), ["test/tools/%s.test.ts" % t], CORE + [glob("tools/*.ts"), file("devvit.json")], "ci_rest") for t in TOOLS]
vitest("test_red_first", RED_FIRST, [glob("tools/red-first.*")], "ci_rest", cpu = 2)

NAMED = CORE_AND_IMAGE + CASCADE + FLOWS_REPOST + FLOWS_REPOST_PARTS + FLOWS_REST + REPLAY + RED_FIRST + \
        ["test/props/%s.test.ts" % name for name in PROPS] + ["test/tools/%s.test.ts" % t for t in TOOLS]
vitest("test_misc", [t for t in TESTS if t not in NAMED], SRC + [file("README.md"), file("PRIVACY.md")], "ci_rest", cpu = 2)

vitest("release_replay", [], SRC, "ci_static", script = "test:release")

# All files that a plain `oxlint` checks, wherever they are, and the JSON files that they import (the type rules need them).
CODE = [
    glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", exclude = ["node_modules/**", ".*/**", "tools/.venv/**", "dist/**", "coverage/**", "spike-images/**", PRIVATE]),
    glob("test/**/*.json", exclude = [PRIVATE]),
    file("devvit.json"),
]
node("typecheck", ["node --run typecheck", "echo ok > $OUT"], CODE, "typecheck.txt", ["ci", "ci_static"])

# oxlint reads .gitignore up to the root of the checkout, and .heph/.gitignore ignores every sandbox. Without --no-ignore=vcs it checks nothing and passes.
node("lint_ts", ["node_modules/.bin/oxlint --no-ignore=vcs --ignore-pattern node_modules", "echo ok > $OUT"], CODE + [file(".oxlintrc.json"), glob("*/**/.oxlintrc.json", exclude = ["node_modules/**", ".*/**"])], "lint_ts.txt", ["ci", "ci_static"])

# --preserve-symlinks: node_modules holds links here, and without the flag the bundle gets the path of this checkout.
node("build", ["node --run build -- --preserve-symlinks"], SRC, ["dist/server/index.cjs", "dist/server/index.cjs.map"], ["ci", "ci_static"], codegen = "copy")

# Never cached: the result depends on the base commit, and a run that the label skipped must not count as a pass.
target(name = "red_first", driver = "bash", entrypoint = True, args = True, workdir = "tree_root", run = 'bash tools/red-first.sh "$@"')

# `devvit playtest` uploads what is in dist/ and does not build it.
target(
    name = "playtest",
    driver = "bash",
    entrypoint = True,
    args = True,
    workdir = "tree_root",
    deps = [":build", ":typecheck"],
    run = 'node_modules/.bin/devvit playtest "$@"',
)

# A failed run keeps its log in .heph/failures, and the log can name private files: never upload or share .heph from this computer.
# The private data has 1.3 GB, so the target links it, as it does node_modules. This probe hashes it, and its output shows no file name.
PRIVATE_DIR = '"${WORKSPACE_ROOT%%/.heph/sandbox/*}/test/fixtures/private"'
target(
    name = "private_data",
    driver = "bash",
    cache = False,
    runtime_pass_env = ["PATH"],
    run = "cd " + PRIVATE_DIR + "/ && find -L . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum > \"$OLDPWD/$OUT\"",
    out = "private_data.txt",
)
node(
    "calibration",
    ["ln -s " + PRIVATE_DIR + " test/fixtures/private", "node --run test:calibration -- --no-allowOnly", "echo ok > $OUT"],
    CORE + HELPERS + [glob("test/calibration/**"), glob("tools/*.ts"), file("devvit.json")],
    "calibration.txt",
    [],
    cpu = 4,
    hash_deps = [":private_data"],
    pass_env = ["CALIBRATE_ALLOW_SHORTFALL"],
)
