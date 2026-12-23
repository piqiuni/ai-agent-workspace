# Gateway P2P Third-Party Notices

This notice applies to the Windows Gateway P2P runtime introduced by issue
`#467`. The runtime is pinned in the root `package.json` and `package-lock.json`.

## node-datachannel 0.33.7

- Package: `node-datachannel@0.33.7`
- License: `MPL-2.0`
- Tarball integrity: `sha512-rIxbsUYCAcLznFnWWSebBQzrqaMfmQk/I3to85bp9IR7hiFRpHctJhovIDWl0gJIc7wQJbpinnMWLJwKle9U9g==`
- Source: <https://github.com/murat-dogan/node-datachannel>
- Pinned release tag: `e572f9232c3b7d9525eff9a981192efd25690a7f`
- Node engine: `>=18.20.0`

`node-datachannel` is distributed under the Mozilla Public License 2.0. The
full license text is included in `MPL-2.0.txt`.

## libdatachannel v0.24.6

- Project: `paullouisageneau/libdatachannel`
- Version: `v0.24.6`
- License: `MPL-2.0`
- Source: <https://github.com/paullouisageneau/libdatachannel/tree/v0.24.6>

The `node-datachannel@0.33.7` build pins `libdatachannel` to `v0.24.6` in its
CMake configuration. The prebuilt Windows addon contains the native library;
the corresponding source is available from the upstream tag above. Any
redistribution must keep the MPL notices and make the covered source available
as required by MPL-2.0 section 3.2.

## Optional Prebuilt Platform Packages

`node-datachannel@0.33.7` declares exact optional packages at version `0.33.7`
for Android, Darwin, Linux, and Windows architectures. Each package declares
`MPL-2.0`; the lockfile records its registry integrity. The Windows x64 package
used for the primary Gateway target is:

- `@node-datachannel/win32-x64-msvc@0.33.7`
- Integrity: `sha512-aGWqdG7tquq5ys+v3Spy8ZVU7YiQlb/dWJu1bfsNUQR7zzt9ApCdCp5DPebbKfNFHFB7c8kHxCApQJ6coqIBoA==`

## detect-libc 2.1.2

- Package: `detect-libc@2.1.2`
- License: `Apache-2.0`
- Tarball integrity: `sha512-Btj2BOOO83o3WyH59e8MgXsxEQVcarkUOpEYrubB0urwnN10yQ364rsiByU11nZlqWYZm05i/of7io4mzihBtQ==`
- Source: <https://github.com/lovell/detect-libc>

## Audit Baseline

The `#461` runtime feasibility evaluation recorded zero direct npm advisories
for `node-datachannel@0.33.7` on 2026-12-23. That snapshot is not a permanent
waiver: release packaging must re-run `npm audit`/OSV checks and review native
security updates before distribution.

