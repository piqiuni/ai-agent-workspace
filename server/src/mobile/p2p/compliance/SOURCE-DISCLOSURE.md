# MPL-2.0 Source Disclosure

For the shipped Windows x64 Gateway distribution, the P2P runtime uses
`node-datachannel@0.33.7` (MPL-2.0) with the
`@node-datachannel/win32-x64-msvc@0.33.7` prebuilt addon. That addon statically
includes `libdatachannel v0.24.6` (MPL-2.0), `libjuice` (MPL-2.0), and OpenSSL
3.6.5 (Apache-2.0). No modifications were made to those components by this
repository.

Corresponding source locations for the exact Windows x64 build inputs:

- `node-datachannel@0.33.7`
  - npm package `gitHead`: `ebaa2ac6d42ac6054022902ce07b3e6323fd808c`
  - tag `v0.33.7` commit: `e572f9232c3b7d9525eff9a981192efd25690a7f`
  - npm tarball: <https://registry.npmjs.org/node-datachannel/-/node-datachannel-0.33.7.tgz>
  - repository: <https://github.com/murat-dogan/node-datachannel>
- `@node-datachannel/win32-x64-msvc@0.33.7`
  - npm tarball: <https://registry.npmjs.org/@node-datachannel/win32-x64-msvc/-/win32-x64-msvc-0.33.7.tgz>
- `libdatachannel v0.24.6`
  - tag object: `d9617a53201615ef729e99dc39ad6736982d0346`
  - tag commit: `6b1e2e620f1e37f0eafeee702eaea0043cb305fd`
  - repository: <https://github.com/paullouisageneau/libdatachannel>
- `libjuice` (submodule pinned by `libdatachannel v0.24.6`)
  - commit: `b89c792e3612faf2f12cf35bcc56857313a06be3`
  - repository: <https://github.com/paullouisageneau/libjuice>
- `OpenSSL 3.6.5` (statically embedded in `@node-datachannel/win32-x64-msvc@0.33.7`)
  - embedded version: `OpenSSL 3.6.5 29 Sep 2026`
  - tag `openssl-3.6.5` object: `f93be98fe7c796e92fc999dd1a21a5212d4e4f8e`
  - tag commit: `c8bd5a57108599ac650bbae77fcabe3109dab2e8`
  - source archive: <https://github.com/openssl/openssl/archive/refs/tags/openssl-3.6.5.tar.gz>
  - repository: <https://github.com/openssl/openssl>

For an executable-form distribution of the Windows addon, release packaging
must accompany these notices and either ship the corresponding source archives
or provide the written source-availability offer required by MPL-2.0 section
3.2. The source archives must correspond to the commits above (and the exact
submodule commits pinned by `libdatachannel v0.24.6`).

The full MPL-2.0 text is in `MPL-2.0.txt`. The remaining native licenses are
listed in `THIRD_PARTY_NOTICES.md` and recorded in
`node-datachannel.sbom.cdx.json`.

Non-Windows optional platform addons declared by upstream are not shipped by
this Gateway and are intentionally outside this disclosure; distributing them
requires a separate source and native-dependency review.
