# Repository discovery

Run `node dist/apps/cli/src/main.js discover [path]` (the path defaults to the
current directory). Discovery reports relative manifest paths, technology and
package manager evidence, workspace markers, test command suggestions, CI files
and unknowns. It reads files only and never imports project modules, invokes a
shell, installs dependencies or runs tests.

The initial detectors cover Node manifests and lockfiles, popular JavaScript
frameworks and test tooling, Python requirements/project files, .NET project
files, and common Go, Rust, JVM, Ruby and PHP manifests. Node test scripts are
reported by name rather than exposing their contents. Python pytest and .NET test
SDK markers suggest conventional commands, not verified runnable tests. Ambiguous
Node package managers are reported rather than choosing one arbitrarily. A package
without a declared or ancestor manager uses npm as the conventional fallback.

Discovery walks nested source directories, skips hidden directories (except
.github), common generated/dependency directories, and symlinks. It does not
evaluate workspace glob membership, parse every language's manifest format, or
guarantee that listed tools are installed. The report is evidence for planning,
not authorization to run code.
