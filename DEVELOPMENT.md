# Developing RE:new for Firefox

## Setup

On Windows, start with [PowerShell and GNU Make](#windows-and-vs-code). On Linux and macOS, install GNU Make, Git, Python 3.9+ with pip and Node.js with npm first. Use Node.js 22.13+ on the 22.x line or 24+. Run the following commands from the repository root.

```sh
make install
make format
make check
```

`make install` uses `npm ci` with lifecycle scripts disabled. It uses Python’s pip to install the hash-pinned codespell wheel from `requirements-dev.txt` under `node_modules/.codespell`. It installs the locked development tools, including prek, Playwright and Mozilla web-ext, downloads the matching Firefox binary and sets up the Git hook when run from the Git root. If you started from a ZIP, run `make install` again after initializing Git. It leaves your local `.env` alone. Run it again after the lockfile changes. On a Linux host missing Firefox system libraries, use `make install PLAYWRIGHT_INSTALL_FLAGS=--with-deps` to install those libraries as well.

### Windows & VS Code

Run `make install` in a local PowerShell terminal with GNU Make on PATH. If a required tool is missing or incompatible, setup uses WinGet and automatically accepts source and package agreements. Windows may prompt for administrator approval.

| Check                                                   | WinGet                            |
| ------------------------------------------------------- | --------------------------------- |
| Node.js 22.13+ on 22.x or 24+, with a working `npm.cmd` | `OpenJS.NodeJS.24` (includes npm) |
| Git for Windows 2.36+                                   | `Git.Git`                         |
| Python 3.9+ on the 3.x line                             | `Python.Python.3.13`              |

## Make Commands

| Command              | Behavior                                                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `make help`          | List commands.                                                                                                                                 |
| `make install`       | Check Windows prerequisites and install missing tools via WinGet. Install locked dependencies, Firefox and the Git hook.                       |
| `make install-hook`  | Reinstall the local prek pre-commit hook without downloading dependencies.                                                                     |
| `make install-clean` | Remove `node_modules` and reinstall dependencies, Firefox and the Git hook. Keep `.env`, the lockfile, shared caches and all files in `dist/`. |
| `make format`        | Apply JavaScript layout fixes with ESLint and format other supported files.                                                                    |
| `make static`        | Run ESLint, codespell, TypeScript, extension policy checks and web-ext lint without editing files.                                             |
| `make test`          | Run Node, Python packaging and headless Firefox tests in `tests/`.                                                                             |
| `make check`         | Check formatting without writing files, then run static analysis and tests.                                                                    |
| `make set-version`   | Increment the patch version or supply an exact version with `make set-version 1.1.0`.                                                          |
| `make package`       | Run `check`, request unlisted signing from Mozilla and verify the returned XPI payload.                                                        |
| `make verify-xpi`    | Compare the current version's local XPI with the runtime sources.                                                                              |
| `make export`        | Export the working directory to a source ZIP, applying `.gitignore`.                                                                           |

## Code-Quality Checks

The `prek` configuration runs:

- ESLint formats `.js`, `.mjs` and `.cjs` through `eslint-plugin-prettier`. Only `make format` applies fixes, limited to layout rules.
- `make static` and `make check` run ESLint on extension, tooling and test JavaScript. TypeScript also checks the extension JavaScript with `checkJs` and `noEmit`.
- Both commands run codespell on project text, including code, comments and documentation. They skip generated package locks and ignored files. Correct spelling findings manually.
- `Prettier` formats TypeScript, HTML, CSS, Markdown, YAML, JSON and other recognized source formats.
- `Ruff` formats Python files.
- Shell syntax and formatting checks.

The pre-commit hook runs `make check` on the staged files in a temporary checkout. If formatting fails, run `make format`, review the changes and stage the fixes before committing again.

## CI/CD Pipeline

GitHub Actions runs verification on pushes and pull requests.

The CI workflow tests Node.js 22 and 24 on Ubuntu and Windows. It checks out the repository and runs `make help`, `make install`, `make check` and `make export`. Linux installation includes Firefox system dependencies. Windows also runs `make static` with Node.js missing from the terminal PATH to test tool discovery.

Workflow configuration:

```text
.github/workflows/ci.yml
```

The signing credentials in `.env` are local development secrets and are not required by the verification-only CI workflow.

## Set New Release Version

Run one of these commands from the repository root.

```sh
make set-version        # Increment patch number
make set-version 1.1.0  # Set the exact version to 1.1.0
```

It updates `manifest.json`, `package.json` and both the top-level and root package versions in `package-lock.json`.

## Firefox Development Installation

When developing RE:new from source, it can also be loaded as a temporary extension without creating a signed `.xpi`.

1. Clone or extract the RE:new repository.
2. Open:

```text
about:debugging#/runtime/this-firefox
```

3. Click **Load Temporary Add-on…**
4. Select:

```text
manifest.json
```

5. Open or refresh the Facebook Marketplace **Selling** page.

Temporary add-ons are removed when Firefox exits.

Do not move, rename, or delete the repository directory while Firefox has the temporary extension loaded.

### Reloading During Development

After editing JavaScript, CSS, assets, or the manifest:

1. Save the files.
2. Open:

```text
about:debugging#/runtime/this-firefox
```

3. Find **RE:new**.
4. Click **Reload**.
5. Return to Facebook.
6. Refresh the Marketplace tab.

## Mozilla Signing Credentials

If `.env` is missing, copy `.env.example` to `.env` and enter your Mozilla Add-ons API credentials. You can also set these variables in your shell. Nonempty shell values take precedence.

```dotenv
WEB_EXT_API_KEY=user:12345:67
WEB_EXT_API_SECRET=your-jwt-secret
```

Create the credentials from the Mozilla Add-ons developer API credentials page:

<https://addons.mozilla.org/developers/addon/api/key/>

The `.env` file is ignored by Git and should never be committed, copied into release artifacts, or shared. `.env.example` is the tracked template and contains no credentials.

`web-ext` recognizes these environment variable names directly:

- `WEB_EXT_API_KEY` — Mozilla Add-ons JWT issuer/API key.
- `WEB_EXT_API_SECRET` — Mozilla Add-ons JWT secret.

## Packaging

Create a Mozilla-signed, unlisted Firefox XPI with:

```shell
make package
```

All checks must pass before packaging begins.

The package target:

1. Stages the Firefox runtime files in a temporary directory under `dist/`.
2. Refuses to overwrite an existing XPI for the same version.
3. Runs `web-ext lint` against the staged extension.
4. Runs `web-ext sign --channel=unlisted` with credentials from the environment or `.env`.
5. Verifies the downloaded XPI payload against the staged files before saving it under the versioned filename.
6. Removes the temporary staging and signing directories.

The output is written to:

```text
dist/REnew-firefox-v<version>.xpi
```

For version `1.0.0`, the resulting file is:

```text
dist/REnew-firefox-v1.0.0.xpi
```

The signed runtime package contains only the files required by Firefox:

```text
manifest.json
renew.js
media.js
background.js
contentScript.js
assets/brand-glyph.png
assets/overlay.css
icon16.png
icon48.png
icon128.png
```

Development tooling, Git metadata, `.env`, source-only files, and temporary build output are not included in the XPI.

Mozilla documents `web-ext sign --channel=unlisted` as the signing flow for self-distributed extensions. The command submits the extension to Mozilla for signing and downloads a signed `.xpi` that can be installed in standard Firefox. The `Waiting for approval...` step can take some time.

## Zip Repository

```sh
make export
```

The ZIP contains the current working directory at the archive root, including uncommitted changes. It honors `.gitignore` and excludes Git metadata, dependencies, local environment files and previous ZIPs. Matching release XPIs in `dist/` are included. The output is `dist/REnew-source-v<version>.zip`.

## Automated Tests

`make test` runs `tests/*.test.mjs` without a Facebook login or Mozilla signing credentials. An empty or ignored suite fails the check.

- `renew.test.mjs` checks listing identity, payloads, pagination, recovery, background permissions, helper tabs, video downloads and cross-tab locking.
- `background.test.mjs` checks helper ownership, container selection, video transfer limits and cancellation.
- `containers.test.mjs` installs an instrumented copy in a temporary Firefox profile. It checks helper and toolbar tab creation in the default store and two named containers. It reports results over a one-time loopback URL. The test probe is absent from release files.
- `media.test.mjs` verifies video source selection, ordered upload chunks, transport filtering and failed transfers.
- `firefox.test.mjs` runs the JavaScript groups from the manifest in a disposable Firefox profile. `marketplace.mjs` supplies simulated extension APIs and intercepts page requests. The suite exercises selection in Selling and Needs Attention, theme changes, modal isolation, confirmation, cancellation, batch relisting, retries of skipped listings, session changes, incomplete scans, backup failures and confirmed creation retries after a reload. It builds the replacement from the submitted payload and interrupts video uploads on changes to the page, seller or lock.
- `desktop-hook.test.mjs` runs the generated pre-commit hook directly with Git and verifies that it checks the selected index and preserves unstaged changes.
- `windows-install.test.mjs` runs the Windows recipes with simulated tool discovery and WinGet. It checks stale PATH recovery, missing tools, failing commands and positional version changes. It uses Windows PowerShell on Windows and skips these cases if PowerShell is unavailable on other systems.
- `package.test.mjs` uses temporary Git repositories and a simulated signing CLI to check the commit gate, clean installation, formatting, export exclusions, packaging order, credential checks and rejection of unexpected files. It also runs `test_package.py` for archive checks. The simulated XPI has no valid signature.

To run one suite during development, use `node --test tests/firefox.test.mjs`. The automated suite cannot confirm current Facebook behavior or validate a real Mozilla signature.

## Repository Layout

Key project files and directories are shown below.

```text
.
├── .githooks/
│   └── pre-commit
├── .github/
│   └── workflows/
│       └── ci.yml
├── assets/
│   ├── brand-glyph.png
│   └── overlay.css
├── dist/
├── scripts/
│   ├── format.mjs
│   ├── install-hook.sh
│   ├── lint.mjs
│   ├── package.py
│   └── validate.mjs
├── tests/
│   ├── background.test.mjs
│   ├── containers.test.mjs
│   ├── desktop-hook.test.mjs
│   ├── firefix.test.mjs
│   ├── marketplace.test.mjs
│   ├── media.test.mjs
│   ├── package.test.mjs
│   ├── renew.test.mjs
│   ├── test_package.test.mjs
│   └── windows-install.test.mjs
├── tools/
│   └── domutils/
│       ├── index.mjs
│       └── package.json
├── types/
│   └── webextension-globals.d.ts
├── .env.example
├── .gitattributes
├── .gitignore
├── background.js
├── contentScript.js
├── DEVELOPMENT.md
├── eslint.config.mjs
├── icon16.png
├── icon48.png
├── icon128.png
├── LICENSE
├── Makefile
├── manifest.json
├── media.js
├── package-lock.json
├── package.json
├── permissions.png
├── prek.toml
├── README.md
├── renew.js
├── requirements-dev.txt
├── tsconfig.json
└── UI.png
```

The local `.env` file is intentionally omitted from the repository layout because it is ignored by Git and contains signing credentials.
