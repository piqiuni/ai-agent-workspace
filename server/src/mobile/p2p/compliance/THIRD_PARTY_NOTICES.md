# Gateway P2P Third-Party Notices

This notice applies to the Windows Gateway P2P runtime introduced by issue
`#467`. The runtime is pinned in the root `package.json` and `package-lock.json`.
This notice and the accompanying SBOM cover only the shipped Windows x64
distribution and its `@node-datachannel/win32-x64-msvc` native addon.

## node-datachannel 0.33.7

- Package: `node-datachannel@0.33.7`
- License: `MPL-2.0`
- Tarball integrity: `sha512-rIxbsUYCAcLznFnWWSebBQzrqaMfmQk/I3to85bp9IR7hiFRpHctJhovIDWl0gJIc7wQJbpinnMWLJwKle9U9g==`
- Source: <https://github.com/murat-dogan/node-datachannel>
- Release tag `v0.33.7`: commit `e572f9232c3b7d9525eff9a981192efd25690a7f`
- npm publish `gitHead`: `ebaa2ac6d42ac6054022902ce07b3e6323fd808c`
- Node engine: `>=18.20.0`

`node-datachannel` is distributed under the Mozilla Public License 2.0. The
full license text is included in `MPL-2.0.txt`.

## libdatachannel v0.24.6

- Project: `paullouisageneau/libdatachannel`
- Version: `v0.24.6`
- License: `MPL-2.0`
- Release tag object: `d9617a53201615ef729e99dc39ad6736982d0346`
- Release tag commit: `6b1e2e620f1e37f0eafeee702eaea0043cb305fd`
- Source: <https://github.com/paullouisageneau/libdatachannel/tree/6b1e2e620f1e37f0eafeee702eaea0043cb305fd>

The `node-datachannel@0.33.7` build pins `libdatachannel` to `v0.24.6` in its
CMake configuration. The prebuilt Windows addon statically includes
`libdatachannel` plus its pinned native submodules:

| Native component | Commit | License | Source |
| --- | --- | --- | --- |
| `libjuice` | `b89c792e3612faf2f12cf35bcc56857313a06be3` | MPL-2.0 | <https://github.com/paullouisageneau/libjuice/tree/b89c792e3612faf2f12cf35bcc56857313a06be3> |
| `usrsctp` | `fec583d54493f879d2ae44a743423bf8a04371ab` | BSD-3-Clause | <https://github.com/paullouisageneau/usrsctp/tree/fec583d54493f879d2ae44a743423bf8a04371ab> |
| `libsrtp` | `24b3bf8f19b6f5ab4cd2bcceb4f4064efca86fd5` | BSD-3-Clause | <https://github.com/cisco/libsrtp/tree/24b3bf8f19b6f5ab4cd2bcceb4f4064efca86fd5> |
| `plog` | `94899e0b926ac1b0f4750bfbd495167b4a6ae9ef` | MIT | <https://github.com/SergiusTheBest/plog/tree/94899e0b926ac1b0f4750bfbd495167b4a6ae9ef> |
| `nlohmann/json` | `55f93686c01528224f448c19128836e7df245f72` | MIT | <https://github.com/nlohmann/json/tree/55f93686c01528224f448c19128836e7df245f72> |
| `OpenSSL` | `c8bd5a57108599ac650bbae77fcabe3109dab2e8` | Apache-2.0 | <https://github.com/openssl/openssl/tree/c8bd5a57108599ac650bbae77fcabe3109dab2e8> |

Any redistribution must keep the MPL notices and make the covered source
available as required by MPL-2.0 section 3.2. See
`SOURCE-DISCLOSURE.md`. `MIT.txt`, `BSD-3-Clause.txt`, and `Apache-2.0.txt`
provide the full texts for the other licenses referenced by the native graph.

## OpenSSL 3.6.5

- Project: `openssl/openssl`
- Version: `3.6.5`
- Embedded version string: `OpenSSL 3.6.5 29 Sep 2026`
- License: `Apache-2.0`
- Release tag: `openssl-3.6.5`
- Release tag object: `f93be98fe7c796e92fc999dd1a21a5212d4e4f8e`
- Release tag commit: `c8bd5a57108599ac650bbae77fcabe3109dab2e8`
- Source: <https://github.com/openssl/openssl/tree/c8bd5a57108599ac650bbae77fcabe3109dab2e8>
- Source archive: <https://github.com/openssl/openssl/archive/refs/tags/openssl-3.6.5.tar.gz>

The Windows x64 `node-datachannel` addon statically includes OpenSSL 3.6.5.
The full Apache License 2.0 text is included in `Apache-2.0.txt`.

## Windows x64 Prebuilt Addon

The Gateway ships `@node-datachannel/win32-x64-msvc@0.33.7`, which declares
`MPL-2.0` and has the same npm `gitHead` as the wrapper. Its registry integrity
is recorded in `package-lock.json` and the CycloneDX SBOM:

- `@node-datachannel/win32-x64-msvc@0.33.7`
- Integrity: `sha512-aGWqdG7tquq5ys+v3Spy8ZVU7YiQlb/dWJu1bfsNUQR7zzt9ApCdCp5DPebbKfNFHFB7c8kHxCApQJ6coqIBoA==`

The SBOM connects this Windows x64 addon to the statically embedded
`libdatachannel`, native submodules, and OpenSSL 3.6.5 components.

Upstream `node-datachannel@0.33.7` also declares optional packages for Android,
Darwin, Linux, and Windows ARM64. Those non-Windows-x64 packages are not
shipped by this Gateway and are outside the scope of this notice and SBOM; they
must not inherit this OpenSSL 3.6.5 attribution and require separate
native-dependency review if distributed.

## detect-libc 2.1.2

- Package: `detect-libc@2.1.2`
- License: `Apache-2.0`
- Tarball integrity: `sha512-Btj2BOOO83o3WyH59e8MgXsxEQVcarkUOpEYrubB0urwnN10yQ364rsiByU11nZlqWYZm05i/of7io4mzihBtQ==`
- npm publish `gitHead`: `98928b7d26bd5c50dee12af0e433b47825d84df0`
- Source: <https://github.com/lovell/detect-libc>

## Audit Baseline

The `#461` runtime feasibility evaluation recorded zero direct npm advisories
for `node-datachannel@0.33.7` on 2026-12-23. That snapshot is not a permanent
waiver: release packaging must re-run `npm audit`/OSV checks and review native
security updates before distribution.

