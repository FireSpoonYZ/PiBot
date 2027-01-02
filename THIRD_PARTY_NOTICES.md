# Third-party source notices

## uqr (QR code generation)

The embedded and standalone Center interfaces use [uqr 0.1.3](https://github.com/unjs/uqr),
by Anthony Fu, based on the [QR Code generator by Project Nayuki](https://github.com/nayuki/QR-Code-generator).
Its [MIT license and copyright notices](assets/licenses/uqr-0.1.3-MIT.txt) ship as
`licenses/uqr-0.1.3-MIT.txt` in the Android, desktop and standalone Center web assets.

## Croner (schedule expressions)

The Host and shared schedule editor use [Croner 11.2.0](https://github.com/Hexagon/croner),
Copyright (c) 2015–2026 Hexagon. The [MIT license](assets/licenses/croner-11.2.0-MIT.txt)
ships in the Android, desktop and standalone Center web assets.

## Bitwarden Password Manager CLI

The center image bundles the unmodified official npm OSS build of
`@bitwarden/cli` **2026.10.1** in `/opt/bitwarden-cli`, as a separate process
for the optional Vaultwarden integration. It is not bundled into desktop or
Android clients. Upstream source and build instructions:
https://github.com/bitwarden/clients/tree/cli-v2026.10.1 .

The upstream license notice is retained verbatim at
[`licenses/bitwarden-cli-2026.10.1-LICENSE.txt`](licenses/bitwarden-cli-2026.10.1-LICENSE.txt).
The OSS source uses GPL-3.0; its full terms are retained in
[`licenses/GPL-3.0.txt`](licenses/GPL-3.0.txt). Installed npm dependency license
files remain alongside their packages in the center image. Bitwarden's
trademarks remain owned by their respective holders.

## Historical Ogesture derivation

Earlier Launcher Probe versions incorporated modified source from **Ogesture**, by the Ogesture contributors / team Olauncher:

- Repository: https://github.com/tanujnotes/Ogesture
- Exact revision: `404fb0a27a5e3122b153a4a97a150f31c3c04804`
- License: GNU Affero General Public License version 3, copied verbatim from upstream into [`LICENSE`](LICENSE).
- Original modification date: 2026-09-09. This application remains distributed under AGPL-3.0; it is not an official Ogesture release.

The standalone-assistant migration removes the derived `SwipeDetector.java` and `GestureService.java`, including the fixed navigation zones, accessibility overlays and touch replay. The former mappings were `gesture/SwipeDetector.kt` / `data/Models.kt` to `SwipeDetector.java`, and `service/EdgeOverlayService.kt` / `service/EdgeGestureAccessibilityService.kt` to `GestureService.java`. These are historical attributions, not a statement that the current APK includes that gesture implementation.

The project-added `NavigationSession.java` and accessibility configuration are also removed. `LegacySystemCleanup` is project migration code: only a retained pending-restore marker permits writing and verifying the old stop value (`force_fsg_nav_bar=0`). It neither recreates navigation gestures nor enables accessibility services. The project license and historical attribution are retained; no license file is deleted by this migration.

## Operit Shower

The application incorporates and modifies **Operit Shower**, by the Operit contributors:

- Repository: https://github.com/AAswordman/Operit
- Exact revision: `b2c76100e5960a82ec154b62f201d89db099fadc`
- Upstream paths: `showerclient/` and `tools/shower/app/src/main/`
- License: GNU Lesser General Public License version 3; a verbatim copy is retained at [`licenses/Operit-LGPL-3.0.txt`](licenses/Operit-LGPL-3.0.txt). The incorporated GPLv3 terms are retained at [`licenses/GPL-3.0.txt`](licenses/GPL-3.0.txt), copied from https://www.gnu.org/licenses/gpl-3.0.txt.

The required corresponding source is kept in this repository rather than represented only by a prebuilt upstream artifact:

| Upstream source | Local source | Changes |
| --- | --- | --- |
| `showerclient/.../ShowerController.kt`, `ShowerBinderRegistry.kt` | `app/src/main/java/com/example/launcherprobe/ShowerController.java`, `ShowerManager.java` | Java host integration using the existing Shizuku permission channel and one controller-owned virtual display. Adds authenticated Binder handoff, strict coordinates, real error propagation and explicit release. |
| `showerclient/.../ShowerServerManager.kt` | `OwnPermissionService.java`, `ShowerManager.java` | Replaces `/sdcard/Download/Operit`, broad `pkill`, Kotlin coroutines and a separate permission framework. The existing UID-checked UserService copies the generated asset directly to an app-owned `/data/local/tmp/e-launcher-shower-<uid>` directory, tracks and stops only its validated PID, and waits asynchronously for Binder handoff. |
| `showerclient/.../IShowerService.java`, `ShowerBinderContainer.java` | `app/src/main/aidl/com/ai/assistance/shower/IShowerService.aidl`, `app/src/main/java/com/ai/assistance/shower/ShowerBinderContainer.java` | Equivalent Binder contract converted to AIDL and narrowed to used functions. Screenshots use `ParcelFileDescriptor` instead of Binder byte arrays. The parcelable container and broadcast action/key stay protocol-compatible. |
| `tools/shower/app/src/main/java/com/ai/assistance/shower/` | `shower-server/src/main/` | Binder-only server with no Compose/video UI dependencies. Keeps Operit's virtual-display, capture, hidden-API workaround and display-scoped input implementation; enforces the host UID, forbids display 0, scopes each display to its owner, delivers bounded H.264 packets and a display-specific app picker capability, scales captures before PNG encoding, returns screenshot pipes, reports launch/input failures, sends swipe events at their actual timestamps, checks per-call Binder cancellation between gesture events, and exits only when no display is active. |
| `showerclient/src/main/assets/shower-server.jar` | `shower-server/build.gradle`, `app/build.gradle` | The 1.08 MiB upstream prebuilt artifact is not copied. Gradle reproducibly builds the modified, source-present server APK and packages it under the expected `shower-server.jar` asset name. |

The application uses the source-present Binder-only Shower server and a native `TextureView` overlay; no Operit video UI or scrcpy code is bundled.

Network requests use [OkHttp 3.14.9](https://github.com/square/okhttp/tree/parent-3.14.9), Copyright 2019 Square, Inc., under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).

The selected upstream source files contain no individual copyright headers. Attribution for retained derived sources is kept here and at their Java file headers; historical removed-source mappings are documented above; the Free Software Foundation copyright in the license text refers to that document, not authorship of Ogesture's code. No upstream license notice has been removed.

## RustDesk 1.5.5 — Shower video and input

Copyright © 2026 Purslane Tech Pte. Ltd. and the RustDesk contributors.
[Upstream source](https://github.com/rustdesk/rustdesk/tree/c8fcee54fa301850cbe22190e0c2dc38ba4f67bf),
revision `c8fcee54fa301850cbe22190e0c2dc38ba4f67bf`. Licensed under the GNU
Affero General Public License, version 3 ([full text](LICENSE)). PiBot changes
dated 2026-12-20 are distributed under the same license, without warranty.

- `host-core/third-party/rustdesk/message.proto` is the complete, unchanged
  `libs/base/protos/message.proto`. PiBot adds its own display, gesture and JPEG
  metadata at runtime in `host-core/shower-rustdesk.js`, not in the upstream file.
- `host-core/third-party/rustdesk/video_qos.rs` derives from `src/server/video_qos.rs`.
  PiBot supplies imports and a monotonic clock, enables ABR, selects the Linux
  first-reply behavior at runtime, and omits the RustDesk UI setting and trace
  hooks. The seven files under `video_qos/tests/` are unchanged upstream tests.
- `codec.rs` extracts quality presets, `Quality` and `base_bitrate` from
  `libs/scrap/src/common/codec.rs` and the Android/H.264 branches of
  `HwRamEncoder::calc_bitrate` from `libs/scrap/src/common/hwcodec.rs`. The
  adapter uses actual encoded dimensions and the Host platform rather than
  RustDesk's capture scaling or compile-time platform. PiBot's `lib.rs` and
  `host-core/build-shower-qos.js` build this code as `rustdesk-qos.wasm`.
- Adaptations, not verbatim copies: `src/server/{connection,video_service}.rs`
  (delay probes, encoder sharing and pacing), `src/common.rs` and `src/client.rs`
  (mouse masks, input and decode-rate sampling), `src/client/io_loop.rs`
  (queue recovery and FPS feedback), and
  `flutter/android/app/src/main/kotlin/com/carriez/flutter_hbb/{InputService,MainService}.kt`
  (mouse gestures and ImageReader fallback). PiBot retains its own authenticated
  transport, virtual-display capture, display-specific input and user interfaces.

The corresponding source and build scripts are included in this repository.
`protobufjs` is used to parse the schema; its license is included in the
generated npm dependency notices. RustDesk's standalone application, public
infrastructure and desktop-sharing service are not bundled.

## China mainland holiday arrangements

The APK and bundled Host include a transformed, manually verified **2026–2027**
snapshot from [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn),
pinned to commit `a91748e8d6dd21ede3728a2f5bbb16e3a30daf6e` (2026-11-05).
Copyright (c) 2019 NateScarlet; MIT license retained verbatim in
[`app/src/main/assets/cn-holidays-LICENSE.txt`](app/src/main/assets/cn-holidays-LICENSE.txt).
The snapshot retains the source commit, annual coverage, actual dates (including
adjacent-year entries), and the State Council notices:
- 2026: https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
- 2027: https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm

Only the verified annual coverage is treated as official; empty future-year
placeholders are rejected. Unlisted dates use ordinary weekdays/weekends, while
listed holiday and makeup-work dates override them. This is scheduling of all
days off, not a wage-multiplier or statutory festival-day calculation.

The Host reads the bundled verified snapshot and reports fallback for uncovered years.

## Bundled npm

The APK includes the official npm 11.6.2 distribution, installed from the pinned
`host-core/package-lock.json` and copied into the Host assets. npm uses the
Artistic License 2.0; its license and bundled dependency notices accompany the
distribution. Source: https://github.com/npm/cli/tree/v11.6.2.

## Distribution

When conveying this APK, satisfy AGPLv3's corresponding-source requirements, including these modifications and the material needed to build them. A link to the unmodified upstream repository alone is not corresponding source for this APK. Preserve this notice and the complete license; consult `LICENSE` for the applicable source-delivery options and the network-interaction provisions if functionality later changes. This project makes no warranty of compatibility with a particular ROM.

## acp-kernel

The managed Billion Context Host plugin uses **acp-kernel 0.0.101**, by ranxianglei,
for in-context compression. New Host and Android Host runtime bundles do not embed
the plugin or acp-kernel; the separately distributed plugin README carries the full
license and attribution, and the managed installation supplies its dependency.

- Repository: https://github.com/ranxianglei/acp-kernel
- License: MIT, with the upstream "Attribution on Product Surfaces" additional
  term; the full text is retained verbatim at
  [`licenses/acp-kernel-MIT.txt`](licenses/acp-kernel-MIT.txt).

That additional term requires visible attribution on at least one of the
product's home page, documentation, or About/Credits/Acknowledgements page,
stating the product uses acp-kernel and linking to
https://github.com/ranxianglei/acp-kernel. For server-side or embedded uses
without a user-facing surface, carrying these notices in the shipped
documentation satisfies the term.

## ripgrep and fd (search tools)

The host-core installs pinned **ripgrep 15.1.0** (<https://github.com/BurntSushi/ripgrep>) and
**fd 10.3.0** (<https://github.com/sharkdp/fd>) into the host dataRoot to back the grep/find
tools. Both projects offer their software under the MIT License (ripgrep additionally offers the
Unlicense); host-core selects and preserves each project's MIT license. The upstream license texts
are not copied into this repository: `host-core/prepare-tools.js` extracts each official release
archive's `LICENSE-MIT` entry at install time and saves it beside the installed binary at
`<dataRoot>/tools/<platform>-<arch>/<name>-<version>/LICENSE-MIT`, so the exact upstream notice
accompanies the downloaded artifact. Binaries are fetched from the projects' official GitHub release
assets at pinned tags (`15.1.0`, `v10.3.0`), checked against PE/ELF headers, and installed with
atomic rename; installation results report sha256 fingerprints. Only Windows x64 has been exercised
so far.

For the Android Host, the same pinned source versions are built from their locked Cargo
crates (ripgrep 15.1.0 from crates.io sha256
`f388c4955f85477c28a8667355819844a06614b083c23517f0e86bd1d6d82b73`; fd-find 10.3.0
from crates.io sha256
`2fbf004b5bbdefab92e76237e2022c77842cdef5d3213fe09fd804e0474785db`) for the Android
NDK targets `aarch64-linux-android` (arm64-v8a) and `x86_64-linux-android` (x86_64), with
API 29 and 16KiB ELF page alignment, and packaged into the APK as jniLibs
`libhost_rg.so`/`libhost_fd.so` (ELF executables renamed for Android packaging/extraction, generated
by `host-core/prepare-android-tools.js`). fd is built with `--no-default-features` to avoid
jemalloc and shell-completion extras. Linux-musl release binaries are not used on Android
because they fail under the real app UID (exit 159). The upstream MIT notices of rg and fd are
copied from the verified source crates into `bot-host/third-party-licenses.txt`.

## Current pinned Pi / Host runtime bundle

The APK and desktop Host runtimes bundle the official npm Pi packages
at version **1.5.2**, from release commit
<https://github.com/earendil-works/pi/tree/b4afdddf44e059c67ccf5097e5317d913521b470>,
together with the transitive dependencies actually included
in the bundle. Each included package's name, version and license text are emitted
at build time into the shipped `bot-host/third-party-licenses.txt` by
`host-core/build-android.js`; exact versions are pinned in
`host-core/package-lock.json`. Building the bundle uses the root Vite installation's esbuild; esbuild itself is not shipped. The host runtime is built from
the repository's own `host-core` sources, not from a third-party binary kit.

For packages omitting a root LICENSE, Android and desktop packagers use
[`licenses/pi-1.5.2-MIT.txt`](licenses/pi-1.5.2-MIT.txt), copied verbatim from
[the v1.5.2 LICENSE](https://raw.githubusercontent.com/earendil-works/pi/v1.5.2/LICENSE)
(Copyright (c) 2025 Mario Zechner). The fallback matches the exact installed
version; an unrecognized bundled package without a license file fails the build.

## Center platform dependencies and Pi Skill adaptation

The center's independent npm installation roots are `center-server` and
`center-web`; the existing relay uses `host-core`. Their exact installed
versions and transitive dependency metadata are recorded in their respective
lockfiles. The image retains those installed packages and their accompanying
license/notice files under each root's `node_modules`; it also includes this
notice, `LICENSE`, and `licenses/`. Build-only center-web dependencies are
retained to preserve their notices. Runtime managed packages installed by a
user are separate artifacts and retain their own license obligations.
`center-server` continues to pin its own Pi packages (`@earendil-works/pi-mcp`,
`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`) at **1.5.0**
independently of `host-core`; the matching upstream MIT copy is retained at
[`licenses/pi-1.5.0-MIT.txt`](licenses/pi-1.5.0-MIT.txt) from
[the v1.5.0 LICENSE](https://raw.githubusercontent.com/earendil-works/pi/v1.5.0/LICENSE).

The center uses Fastify and its official plugins (MIT), Ajv (MIT), deepmerge
4.3.1 (MIT), pacote (ISC), semver (ISC), and npm 11.6.2 (Artistic License 2.0).
React and the existing frontend libraries remain subject to their own included
notices. Package versions and transitive licenses must be reviewed against the
generated lockfiles and installed distributions before release; candidate
versions are not proof of compatibility or of the completeness of those notices.

`host-core/third-party/pi-skills.js` adapts
`dist/core/skills.js` and `dist/utils/frontmatter.js` from the published
`@earendil-works/pi-coding-agent` 1.3.0 archive, corresponding to tag
`v1.3.0` (https://github.com/earendil-works/pi/tree/v1.3.0). The archive SHA-256 is
`ae2785e870b81a8c8e1d44510a57b5ee0bfc9e974679ac2faaada4aabee3d3c0`.
The adaptation is restricted to managed directories rather than Pi's
HOME/project scanning. Pi is Copyright (c) 2025 Mario Zechner, MIT;
the full upstream text is retained in
[`licenses/pi-v1.3.0-MIT.txt`](licenses/pi-v1.3.0-MIT.txt).
The v1.3.0 text remains for this adapted source. Current Host pinned package
fallbacks use the separately verified v1.5.2 copy above, while `center-server`
retains the separately verified v1.5.0 copy. These
attributions do not alter this project's AGPL-3.0 license.

The desktop bundle contains separate client-broker and Host runtimes,
a pinned Node executable, and npm 11.6.2 for managed packages. Its
Artistic-2.0 license and bundled dependency notices accompany the distribution.
Android reuses the versioned npm asset described above. An independent Node
Host uses the same locked npm dependency.
The Host's `tar` 7.5.22 is by Isaac Z. Schlueter and contributors,
under the Blue Oak Model License 1.0.0; its full text is retained in
[`licenses/tar-7.5.22-BlueOak-1.0.0.md`](licenses/tar-7.5.22-BlueOak-1.0.0.md).
Bundled Host dependency notices are collected from the actual esbuild inputs.

## ICU data for Android

Android bundles the official ICU **78.3** little-endian data archive to supply
Node Mobile's missing full internationalization data, including word segmentation.
Source: https://github.com/unicode-org/icu/releases/tag/release-78.3
(`icu4c-78.3-data-bin-l.zip`, SHA-256
`982619632b78887f1895b063e96e8c3cc7f99283337c8abbd05aa71635de613c`).
Its complete Unicode License V3 and third-party notices are retained in
[`licenses/icu-78.3-LICENSE.txt`](licenses/icu-78.3-LICENSE.txt) and included in
the Android Host's generated `third-party-licenses.txt`.

## ws (WebSocket)

The host-core depends on **ws 8.22.0**, the WebSocket client/server implementation for Node.js, under the MIT License:

- Copyright (c) 2011 Einar Otto Stangvik <einaros@gmail.com>
- Copyright (c) 2013 Arnout Kazemier and contributors
- Copyright (c) 2016 Luigi Pinca and contributors

The full verbatim license is retained at [`licenses/ws-MIT.txt`](licenses/ws-MIT.txt). Source: https://github.com/websockets/ws

## Hindsight client SDK

The separately distributed [Hindsight plugin](plugins/hindsight/package.json) pins **@vectorize-io/hindsight-client 0.9.2** (npm `gitHead` `ebad478240d3171bb88201ececda5e8d9883d22d`) and uses its [vendored SDK](plugins/hindsight/client/hindsight-sdk.js). The SDK is not an Android or desktop Host dependency. The Hindsight service itself is not part of this repository or the APK.

The SDK's [upstream MIT license](licenses/hindsight-client-0.9.2-MIT.txt) is reproduced here for distributions that include the plugin:

```text
MIT License
Copyright (c) 2025 Vectorize AI, Inc.
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Tauri Android UI (`:tauri_ui`, module 18)

The APK now also ships a second UI process built from this repository's own frontend
plus the pinned Tauri Android stack:

- **Rust**: `tauri` **2.13.1** and `wry` **0.58.2** (both Apache-2.0 OR MIT) with
  `tauri-build` **2.8.1** as build dependency, pinned in
  [`mobile/src-tauri/Cargo.toml`](mobile/src-tauri/Cargo.toml). The cdylib
  `libe_launcher_mobile.so` (crate `e-launcher-mobile`) and the wry/tauri Kotlin that
  their build scripts generate at compile time (`Rust.kt`, `WryActivity.kt`,
  `TauriActivity.kt`, ...) are compiled into app id `com.example.launcherprobe`. Their
  license texts come from whatever license files the crate archives contain, plus the
  explicit exact-version fallbacks listed below.
- **Kotlin runtime**: shipped through the Kotlin Gradle plugin 2.3.20
  (`kotlin-stdlib`, Apache-2.0).
- **AndroidX/JVM libraries added for the UI process**: `androidx.startup:startup-runtime`
  **1.2.0**, `androidx.lifecycle:lifecycle-process` **2.10.0**,
  `androidx.webkit:webkit` **1.12.0**, `androidx.exifinterface:exifinterface` **1.4.2** and
  `com.fasterxml.jackson.core:jackson-databind` **2.15.3** (Apache-2.0).
- **QR scanning (pairing-code scan, no Google services)**:
  `com.journeyapps:zxing-android-embedded` **4.3.0** (Apache-2.0) and its dependency
  `com.google.zxing:core` **3.4.1** (Apache-2.0). Neither archive ships a license
  file, so the
  verbatim upstream texts are retained at
  [`licenses/zxing-android-embedded-4.3.0-Apache-2.0.txt`](licenses/zxing-android-embedded-4.3.0-Apache-2.0.txt)
  (`COPYING` at tag `v4.3.0`) and
  [`licenses/zxing-core-3.4.1-LICENSE.txt`](licenses/zxing-core-3.4.1-LICENSE.txt)
  (`LICENSE` at tag `zxing-3.4.1`; its trailing jai-imageio terms belong to the ZXing
  `javase` module, which is not part of this build). `host-core/build-mobile.js` appends
  both texts to the APK asset `THIRD_PARTY_NOTICES.txt`.

Legal texts shipped inside dependency jars are handled by AGP's standard packaging
merge: `app/build.gradle` removes only the eight default-excluded paths
`/META-INF/LICENSE`, `/META-INF/LICENSE.txt`, `/META-INF/NOTICE`,
`/META-INF/NOTICE.txt`, `/LICENSE`, `/LICENSE.txt`, `/NOTICE`, `/NOTICE.txt` from
`android.packaging.resources.excludes` and adds the same paths to
`resources.merges`, so same-named files are concatenated instead of dropped. The
signature/MANIFEST default exclusions and `jniLibs.useLegacyPackaging` are untouched;
there is no `pickFirst` and no hand-written replacement text.

Scoped verification of that wiring: after deleting the generated SDK include, a full
dual-ABI `assembleDebug` + `assembleDebugAndroidTest` finished with exit 0 and the
include was regenerated byte-identically. The resulting APK adds only
`META-INF/LICENSE`, `META-INF/LICENSE.txt` and `META-INF/NOTICE`; every other entry of
the previously accepted APK (DEX, native libraries, all assets and resources) is
SHA-256 identical in a single-pass extraction in the same ZIP order. All eight
`META-INF/LICENSE`/`NOTICE` files from the four Jackson 2.15.3 dependencies are
present as full texts inside the merged entries, and zipalign `-P16` plus the original
signing pass. Remote GitHub Actions has still not been run, and this verification does
not cover it.

`host-core/build-mobile.js` writes the Rust dependency notices for the ABI cargo graph
actually built into the Gradle assets source root
`app/build/generated/assets/tauri/THIRD_PARTY_NOTICES.txt`; inside the APK that file is
the asset `THIRD_PARTY_NOTICES.txt` (there is no `tauri/` asset directory). It reuses
the exact-version fallbacks of `host-core/build-desktop.js`, including mappings that
already existed for the desktop graph (`alloc-stdlib@0.3.0`, `selectors@0.41.0`). Four
published crate archives in the Android graph omit a license file, so their declared
license texts are vendored verbatim in this repository:

| crate | declared license | vendored texts | provenance |
| --- | --- | --- | --- |
| `jni-sys-macros` 0.4.1 | MIT OR Apache-2.0 | `licenses/android/jni-sys-macros-0.4.1-MIT.txt`, `licenses/android/jni-sys-macros-0.4.1-Apache-2.0.txt` | `jni-rs/jni-sys` commit `64d77b7a5f119d7b55b4e2c169a4668067ff59e6`, crate `jni-sys-macros`; version and declaration proven by the published crate's `Cargo.toml` and `.cargo_vcs_info` |
| `ndk-context` 0.1.1 | MIT OR Apache-2.0 | `licenses/android/ndk-context-0.1.1-MIT.txt`, `licenses/android/ndk-context-0.1.1-Apache-2.0.txt` | `rust-windowing/android-ndk-rs` commit `10f2ba388fca20f7349996ebae26ccda7a6fda5c`, path `ndk-context`; version and declaration taken from the published crate's `Cargo.toml.orig` and `.cargo_vcs_info` (the remote manifest fetch failed, so no remote manifest was used) |
| `ndk` 0.9.0 | MIT OR Apache-2.0 | `licenses/android/ndk-49bbbba16c58-MIT.txt`, `licenses/android/ndk-49bbbba16c58-Apache-2.0.txt` | `rust-mobile/ndk` commit `49bbbba16c58ff63cb8a0ad0eca5a9fb7ecaec25`, path `ndk`; repository root `LICENSE-MIT`/`LICENSE-APACHE` at that commit |
| `ndk-sys` 0.6.0+11769913 | MIT OR Apache-2.0 | the same two `ndk-49bbbba16c58-*` files through an explicit mapping | `rust-mobile/ndk` commit `49bbbba16c58ff63cb8a0ad0eca5a9fb7ecaec25`, path `ndk-sys`; the workspace inherits the repository root declaration, so the entry maps explicitly to the same verified root texts (not a sibling or version-range fallback) |

The `jni-sys-macros` MIT text starts with `Copyright (c) 2015 The rust-jni-sys
Developers`. The MIT texts taken for `ndk`/`ndk-sys`/`ndk-context` from the repository
root contain no copyright line, and none was invented for them. The Apache text keeps
terms 1-9 and the APPENDIX. A bundled crate whose archive has no license file and that
has no exact fallback mapping still fails the build instead of falling back to package
metadata.

## Bot learning modules

The Center includes learning modules adapted from code by Nous Research.

- Source organization: https://github.com/NousResearch
- Exact revision: `71736c9f32597bbca9d89cede5aa136e55946b2f`
- License: MIT. A verbatim copy travels with the vendored sources at
  `center-server/learning-engine/vendor/LICENSE`.
- The adapted sources include `agent/background_review.py`, `agent/learn_prompt.py`,
  `agent/curator.py` and their helpers. The vendor manifest records both
  upstream Git blob IDs and local checksums. The Node.js transport, skill
  bridge and Host execution adapters are PiBot code.

```text
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Antigravity ACP bridge

The Center's optional Antigravity ACP provider adapter incorporates protocol
mappings adapted from **@estebanforge/pi-antigravity-bridge** **1.10.6**, by
EstebanForge:

- Repository: https://github.com/EstebanForge/pi-extensions/tree/d3ca5cc66947a3299e2ef18b8986c7dc86e9373b/packages/pi-antigravity-bridge
- License: MIT (`Copyright (c) 2026 EstebanForge`). A verbatim copy travels with
  the vendored sources at
  [`center-server/antigravity/vendor/LICENSE`](center-server/antigravity/vendor/LICENSE).

Center container images (published and self-built) do not bundle the external
Google Antigravity CLI (`agy`) binary; operators who enable the optional
Antigravity provider install a verified Linux `agy` binary on the host and
bind-mount it read-only at `/usr/local/bin/agy`.

## Orca-derived Google account and browser modules

The Center's Google Workspace OAuth client configuration, token handling,
and account lifecycle are adapted from **Orca** **v1.4.265**, by Lovecast Inc.:

- Repository: https://github.com/stablyai/orca
- Exact revision: `e64e561738d8d465ab459e7e3f9e46d08b6396ea` (tag `v1.4.265`)
- Local sources: [`client-config.js`](center-server/google-workspace/client-config.js),
  [`token-client.js`](center-server/google-workspace/token-client.js), and
  [`accounts.js`](center-server/google-workspace/accounts.js).
- License: MIT (`Copyright (c) 2026 Lovecast Inc.`). A verbatim copy is retained at
  [`licenses/orca-v1.4.265-MIT.txt`](licenses/orca-v1.4.265-MIT.txt).

The Host uses Orca's Chromium startup and screencast helpers under the same MIT
license. Revisions and source digests are recorded in the
[browser source notes](host-core/bot-browser/vendor/orca/README.md).
The [desktop WebView2 reconnect delay](desktop/web/src/vendor/orca/browserHostReconnectDelay.ts)
uses [browser-host-lease-reconnect-delay.ts](https://github.com/stablyai/orca/blob/1e8546eadfcd69ae3438c0e3c0a3693cf771067a/src/main/browser/client-hosts/leases/browser-host-lease-reconnect-delay.ts#L42-L61)
from Orca under the same license.

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## RTK (`rtk-oss`)

The built-in `e-launcher.rtk` Pi Durable plugin bundles unmodified official OSS
release binaries of **rtk-oss v1.3.0** (<https://github.com/rtk-ai/rtk/releases/tag/v1.3.0>)
for Windows (`x86_64-pc-windows-msvc`) and Linux (`x86_64-unknown-linux-musl`,
`aarch64-unknown-linux-musl`) at plugin archive build time via
`scripts/prepare-builtin-plugins.mjs` with pinned SHA-256 verification. Android
APKs do not bundle Linux binaries.

- Repository: https://github.com/rtk-ai/rtk
- Release tag: `v1.3.0` (`rtk-oss-*` assets)
- License: Apache License 2.0; the full upstream license text is retained at
  [`licenses/rtk-1.3.0-Apache-2.0.txt`](licenses/rtk-1.3.0-Apache-2.0.txt) and
  bundled inside `rtk.tgz` as `LICENSE-RTK-APACHE-2.0.txt`.

## Mi Home (`miot-mcp`, `mijiaAPI`, and Python `mcp`)

The Center's Mi Home connector invokes a separate local Python stdio MCP
process whose pinned direct dependencies are listed in
[`center-server/mijia/requirements.txt`](center-server/mijia/requirements.txt).
PiBot does not vendor or embed the source code of these Python packages:

- **Public distributions** (official GitHub Releases `pibot-center` `.deb`
  packages and published GHCR `pibot-center` container images built with
  `INSTALL_MIJIA=false`): do **not** bundle or redistribute `miot-mcp`,
  `mijiaAPI`, or Python `mcp`. They include only PiBot's pinned requirement
  list and `scripts/install-mijia.mjs` so each operator's deployment can fetch
  prebuilt wheels directly from PyPI into an isolated virtualenv on first start
  (opt out with `PIBOT_MIJIA_INSTALL=false`).
- **Self-built local images** (`Dockerfile` default `INSTALL_MIJIA=true`):
  pre-install the pinned wheels into `/opt/pibot-mijia` at build time for the
  builder's own use. Anyone who redistributes a container image built with
  `INSTALL_MIJIA=true` must satisfy all applicable upstream license obligations
  (including GPL-3.0-or-later corresponding source requirements for `mijiaAPI`
  and license notices for installed transitive wheels).

Pinned direct packages:

- **miot-mcp 2.1.0** (<https://github.com/javen-yan/miot-mcp>, commit
  `4ba9dcc51bd6f0e09fd8849b06a3aa2deab71fd9`,
  <https://pypi.org/project/miot-mcp/2.1.0/>): MIT License
  (`Copyright (c) 2025 ealine`).
- **mijiaAPI 5.0.0** (<https://github.com/Do1e/mijia-api>,
  <https://pypi.org/project/mijiaAPI/5.0.0/>): Package metadata declares
  `GPL-3.0-or-later` and ships the verbatim GPL-3.0 license text (retained in
  this repository at [`licenses/GPL-3.0.txt`](licenses/GPL-3.0.txt)). GPL-3.0
  itself does not prohibit commercial use; however, the upstream repository
  README separately includes a study-only / non-commercial notice
  ("仅供学习交流使用，不得用于商业用途"), creating an unresolved upstream
  licensing ambiguity that operators should review before commercial use or
  redistribution.
- **mcp 1.30.0** (Model Context Protocol Python SDK,
  <https://github.com/modelcontextprotocol/python-sdk>,
  <https://pypi.org/project/mcp/1.30.0/>): MIT License
  (`Copyright (c) 2024 Anthropic, PBC`).

Transitive wheels installed from PyPI carry their upstream license files inside
each package's `.dist-info` metadata directory (permissive licenses such as
MIT, BSD, Apache-2.0, PSF-2.0, MIT-CMU, and MIT-0, plus `certifi` under
MPL-2.0).
