import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";

const windows = process.platform === "win32";
const shell = windows ? "powershell.exe" : "pwsh";

// Run the expanded Make recipe with fake application discovery, version probes,
// WinGet and child Make. Never consult the developer's real tool installations.
// One PowerShell process, with a new function scope and a reset environment
// per scenario. Send recipes through stdin to stay below Windows argv limits.
const driver = String.raw`
$ErrorActionPreference = 'Stop'
function Invoke-Scenario($request) {
  $global:LASTEXITCODE = 0
  $log = [System.Collections.Generic.List[string]]::new()
  $env:RENEW_TEST_CASE = $request.state
  $env:ProgramW6432 = Join-Path $PWD 'Native Program Files'
  $env:PATH = Join-Path $PWD 'existing tools'
  $env:PYTHON = 'python'
  $env:RENEW_MAKE_EXE = 'Invoke-TestMake'
  $nodeDir = Join-Path $env:ProgramW6432 'nodejs'
  $versions = @{}
  if ($env:RENEW_TEST_CASE -in 'installed','command-fails') {
    $versions = @{'node.exe'='v24.22.3'; 'npm.cmd'='11.0.0'; 'git.exe'='git version 2.56.0.windows.3'; 'python.exe'='Python 3.15.2'}
  }
  function Get-Command($Name, $CommandType, $ErrorAction, [switch]$All) {
    if ($Name -eq 'winget.exe') {
      return [pscustomobject]@{Path='Invoke-TestWinget'}
    }
    if ($versions.ContainsKey($Name)) {
      $dir = $PWD
      if ($Name -in 'node.exe','npm.cmd') {
        if ($nodeDir -notin ($env:PATH -split $sep)) { return }
        $dir = $nodeDir
      }
      return [pscustomobject]@{Path=(Join-Path $dir $Name)}
    }
  }
  function Invoke-TestVersion($file) {
    $global:LASTEXITCODE = 0
    return $versions[(Split-Path -Leaf $file)]
  }
  function Invoke-TestWinget {
    $log.Add("installer $args")
    $global:LASTEXITCODE = 0
    switch ($args[2]) {
      'OpenJS.NodeJS.24' {
        $versions['node.exe']='v24.22.3'
        if ($env:RENEW_TEST_CASE -ne 'missing-npm') { $versions['npm.cmd']='11.0.0' }
      }
      'Git.Git' { $versions['git.exe']='git version 2.56.0.windows.3' }
      'Python.Python.3.13' { $versions['python.exe']='Python 3.13.1' }
      default { throw 'Unexpected package' }
    }
    if ($env:RENEW_TEST_CASE -eq 'failed') { $global:LASTEXITCODE = 9 }
  }
  function Invoke-TestMake {
    $log.Add("child $args")
    if ($args[0] -notin 'format','install-hook','set-version' -and $env:PYTHON -ne (Join-Path $PWD 'python.exe')) { throw 'Missing Python' }
    if ($nodeDir -notin ($env:PATH -split $sep)) { throw 'Missing Node' }
    $global:LASTEXITCODE = if ($env:RENEW_TEST_CASE -eq 'command-fails') { 7 } else { 0 }
  }
  $failure = ''
  try {
    $env:RENEW_WINDOWS_SCRIPT = $request.code
    $status = & ([scriptblock]::Create($request.loader)) 6>$null
  } catch {
    $status = 1
    $failure = $_.Exception.Message
  }
  [pscustomobject]@{status=$status; stdout=($log -join [Environment]::NewLine); stderr=$failure}
}
$requests = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$results = @(foreach ($request in $requests) { Invoke-Scenario $request })
[Console]::WriteLine((ConvertTo-Json -Compress -Depth 3 -InputObject $results))
`;

const cases = [];
function scenario(name, state, goal, check) {
  cases.push({ name, state, goal, check });
}

function runBatch() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(MAKE|GNUMAKEFLAGS|MFLAGS|RENEW_|GIT_|WEB_EXT_|PREK_|PRE_COMMIT|NODE_TEST_CONTEXT)/i.test(
          key,
        ),
    ),
  );
  const options = {
    cwd: new URL("../", import.meta.url),
    env,
    encoding: "utf8",
    timeout: 30000,
  };
  const recipes = new Map();
  const input = cases.map(({ state, goal }) => {
    if (!recipes.has(goal)) {
      // Execute Make through its actual shell. A dry run misses expansion by sh.
      const capture =
        'WIN_PS=node -e "console.log(JSON.stringify([process.argv.slice(1),process.env.RENEW_WINDOWS_SCRIPT]))" --';
      const output = execFileSync(
        "make",
        [
          "-s",
          "--no-print-directory",
          ...goal.split(" "),
          "OS=Windows_NT",
          capture,
        ],
        options,
      );
      const [args, code] = JSON.parse(output);
      assert.deepEqual(args.slice(0, 4), [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
      ]);
      assert.equal(args.length, 5);
      const loader = args[4];
      assert.match(loader, /RENEW_WINDOWS_SCRIPT/);
      assert.doesNotMatch(loader, /\$/);
      assert.ok(code.includes("$paths = @($env:PATH,"));
      assert.ok(code.includes("${env:ProgramFiles(x86)}"));
      assert.match(code, /& \$File --version/);
      assert.match(code, /; exit \$LASTEXITCODE$/);
      const [target, version] = goal.split(" ");
      const forwarded = version
        ? "'" + target + "' '" + version + "'"
        : "'" + target + "'";
      assert.ok(
        code.includes(
          "& $env:RENEW_MAKE_EXE " +
            forwarded +
            " 'RENEW_DEPENDENCIES_READY=1'",
        ),
      );
      if (["install", "install-clean"].includes(target)) {
        assert.match(code, /winget\.exe/);
        assert.match(code, /--exact --source winget/);
      } else assert.doesNotMatch(code, /winget\.exe|Install-Tool/);
      recipes.set(goal, {
        loader,
        code: code
          .replace("& $File --version", "Invoke-TestVersion $File")
          .replace(/; exit \$LASTEXITCODE$/, "; return $LASTEXITCODE"),
      });
    }
    return { state, ...recipes.get(goal) };
  });
  test("Windows Make passes PowerShell variables and arguments intact through the recipe shell", () => {
    assert.ok(recipes.has("check") && recipes.has("format"));
  });
  const result = spawnSync(
    shell,
    ["-NoProfile", "-NonInteractive", "-Command", driver],
    { ...options, input: JSON.stringify(input) },
  );
  if (!windows && result.error?.code === "ENOENT") return;
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const results = JSON.parse(result.stdout);
  assert.equal(results.length, cases.length);
  return results;
}

scenario(
  "Windows reuses Node and npm under ProgramW6432 with a stale PATH",
  "installed",
  "install",
  (result) => {
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /installer /);
    assert.match(result.stdout, /child install RENEW_DEPENDENCIES_READY=1/);
  },
);

scenario(
  "Windows installs and rechecks missing tools before install-clean",
  "missing",
  "install-clean",
  (result) => {
    assert.equal(result.status, 0, result.stderr);
    const packages = result.stdout.matchAll(
      /installer install --id (\S+) --exact --source winget/g,
    );
    assert.deepEqual(
      Array.from(packages, ([, id]) => id),
      ["OpenJS.NodeJS.24", "Git.Git", "Python.Python.3.13"],
    );
    assert.match(
      result.stdout,
      /child install-clean RENEW_DEPENDENCIES_READY=1/,
    );
  },
);

for (const [state, reason, expected] of [
  ["failed", "WinGet fails", /WinGet failed.*exit 9/],
  ["missing-npm", "npm.cmd remains unavailable", /npm\.cmd.*unavailable/],
]) {
  scenario(
    `Windows stops before install-clean if ${reason}`,
    state,
    "install-clean",
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expected);
      assert.match(result.stdout, /installer install --id OpenJS\.NodeJS\.24/);
      assert.doesNotMatch(result.stdout, /child |--id Git\.Git/);
    },
  );
}

for (const goal of [
  "format",
  "check",
  "test",
  "static",
  "install-hook",
  "set-version 1.1.0",
]) {
  scenario(
    `Windows refreshes a stale PATH for make ${goal} without installing anything`,
    "installed",
    goal,
    (result) => {
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /installer /);
      assert.ok(
        result.stdout.includes(`child ${goal} RENEW_DEPENDENCIES_READY=1`),
      );
    },
  );
}

scenario(
  "Windows checks stop with install guidance when Node is unavailable",
  "missing",
  "check",
  (result) => {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /make install/);
    assert.doesNotMatch(result.stdout, /child |installer /);
  },
);

scenario(
  "Windows returns the failing check's exit status",
  "command-fails",
  "check",
  (result) => {
    assert.equal(result.status, 7, result.stderr);
    assert.match(result.stdout, /child check/);
  },
);

const results = runBatch();
for (const [index, { name, state, goal, check }] of cases.entries()) {
  test(name, (t) => {
    if (!results) return t.skip("PowerShell is unavailable");
    const result = results[index];
    try {
      check(result);
    } catch (error) {
      t.diagnostic(JSON.stringify({ state, goal, ...result }));
      throw error;
    }
  });
}
