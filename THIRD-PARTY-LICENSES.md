# Lizenzen fremder Bestandteile

NeoBinz selbst steht unter der [MIT-Lizenz](LICENSE). Die folgenden Teile stammen von anderen und behalten ihre eigene Lizenz.

## Mitgelieferte Programme

Eigenständige Programme, die NeoBinz als getrennte Prozesse startet:

| Programm | Enthalten in | Lizenz | Quelltext |
|---|---|---|---|
| par2cmdline-turbo 1.1.1 (`tools/par2/par2.exe`) | Repo, Windows-Setups | GPL-2.0-or-later, Text: [tools/par2/COPYING](tools/par2/COPYING) | <https://github.com/animetosho/par2cmdline-turbo> |
| 7-Zip (`7z.exe`, `7z.dll`) | Windows-Setups | LGPL-2.1-or-later, Teile BSD-2-Clause/BSD-3-Clause und mit unRAR-Einschränkung; Text im Setup: `tools\7zip\License.txt` | <https://www.7-zip.org> |

Die Linux-Pakete enthalten par2 und 7-Zip nicht; sie kommen dort aus der Paketverwaltung bzw. vom Hersteller.

Einschränkung aus der unRAR-Lizenz: Der unRAR-Quelltext darf nicht benutzt werden, um ein RAR-kompatibles Packprogramm zu entwickeln.

## Übertragener Quelltext

Die Suche zu `nzblnk:`-Links (`rust/crates/nb-nzblnk`) ist eine Übertragung nach Rust aus
[nzb-monkey-go](https://github.com/Tensai75/nzb-monkey-go), [nntpDirectSearch](https://github.com/Tensai75/nntpDirectSearch),
[nzbparser](https://github.com/Tensai75/nzbparser) und [subjectparser](https://github.com/Tensai75/subjectparser):
MIT, © 2023 Tensai, © 2026 Tensai75, Text: [rust/licenses/nzb-monkey-go.txt](rust/licenses/nzb-monkey-go.txt).

## Rust-Bibliotheken

In NeoBinz einkompiliert (Windows und Linux zusammen). Die genauen Versionen stehen in
[rust/Cargo.lock](rust/Cargo.lock), die vollständigen Lizenztexte in
[rust/licenses/](rust/licenses/). Fertige Pakete enthalten sie im Ordner `licenses`. Bei „OR“ gilt eine der genannten Lizenzen nach Wahl.

<!-- crates:anfang -->
| Crate | Lizenz |
|---|---|
| [adler2](https://github.com/oyvindln/adler2) | 0BSD OR MIT OR Apache-2.0 |
| [aho-corasick](https://github.com/BurntSushi/aho-corasick) | Unlicense OR MIT |
| [atomic-waker](https://github.com/smol-rs/atomic-waker) | Apache-2.0 OR MIT |
| [axum](https://github.com/tokio-rs/axum) | MIT |
| [axum-core](https://github.com/tokio-rs/axum) | MIT |
| [base64](https://github.com/marshallpierce/rust-base64) | MIT OR Apache-2.0 |
| [bitflags](https://github.com/bitflags/bitflags) | MIT OR Apache-2.0 |
| [block-buffer](https://github.com/RustCrypto/utils) | MIT OR Apache-2.0 |
| [bytes](https://github.com/tokio-rs/bytes) | MIT |
| [cfg-if](https://github.com/rust-lang/cfg-if) | MIT OR Apache-2.0 |
| [chrono](https://github.com/chronotope/chrono) | MIT OR Apache-2.0 |
| [crc32fast](https://github.com/srijs/rust-crc32fast) | MIT OR Apache-2.0 |
| [crypto-common](https://github.com/RustCrypto/traits) | MIT OR Apache-2.0 |
| [digest](https://github.com/RustCrypto/traits) | MIT OR Apache-2.0 |
| [displaydoc](https://github.com/yaahc/displaydoc) | MIT OR Apache-2.0 |
| [equivalent](https://github.com/indexmap-rs/equivalent) | Apache-2.0 OR MIT |
| [errno](https://github.com/lambda-fairy/rust-errno) | MIT OR Apache-2.0 |
| [filetime](https://github.com/alexcrichton/filetime) | MIT OR Apache-2.0 |
| [flate2](https://github.com/rust-lang/flate2-rs) | MIT OR Apache-2.0 |
| [fnv](https://github.com/servo/rust-fnv) | Apache-2.0 OR MIT |
| [form_urlencoded](https://github.com/servo/rust-url) | MIT OR Apache-2.0 |
| [futures-channel](https://github.com/rust-lang/futures-rs) | MIT OR Apache-2.0 |
| [futures-core](https://github.com/rust-lang/futures-rs) | MIT OR Apache-2.0 |
| [futures-sink](https://github.com/rust-lang/futures-rs) | MIT OR Apache-2.0 |
| [futures-task](https://github.com/rust-lang/futures-rs) | MIT OR Apache-2.0 |
| [futures-util](https://github.com/rust-lang/futures-rs) | MIT OR Apache-2.0 |
| [generic-array](https://github.com/fizyk20/generic-array) | MIT |
| [getrandom](https://github.com/rust-random/getrandom) | MIT OR Apache-2.0 |
| [h2](https://github.com/hyperium/h2) | MIT |
| [hashbrown](https://github.com/rust-lang/hashbrown) | MIT OR Apache-2.0 |
| [hex](https://github.com/KokaKiwi/rust-hex) | MIT OR Apache-2.0 |
| [http](https://github.com/hyperium/http) | MIT OR Apache-2.0 |
| [http-body](https://github.com/hyperium/http-body) | MIT |
| [http-body-util](https://github.com/hyperium/http-body) | MIT |
| [httparse](https://github.com/seanmonstar/httparse) | MIT OR Apache-2.0 |
| [httpdate](https://github.com/pyfisch/httpdate) | MIT OR Apache-2.0 |
| [hyper](https://github.com/hyperium/hyper) | MIT |
| [hyper-rustls](https://github.com/rustls/hyper-rustls) | Apache-2.0 OR ISC OR MIT |
| [hyper-util](https://github.com/hyperium/hyper-util) | MIT |
| [iana-time-zone](https://github.com/strawlab/iana-time-zone) | MIT OR Apache-2.0 |
| [icu_collections](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [icu_locale_core](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [icu_normalizer](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [icu_normalizer_data](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [icu_properties](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [icu_properties_data](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [icu_provider](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [idna](https://github.com/servo/rust-url) | MIT OR Apache-2.0 |
| [idna_adapter](https://github.com/hsivonen/idna_adapter) | Apache-2.0 OR MIT |
| [include_dir](https://github.com/Michael-F-Bryan/include_dir) | MIT |
| [include_dir_macros](https://github.com/Michael-F-Bryan/include_dir) | MIT |
| [indexmap](https://github.com/indexmap-rs/indexmap) | Apache-2.0 OR MIT |
| [ipnet](https://github.com/krisprice/ipnet) | MIT OR Apache-2.0 |
| [itoa](https://github.com/dtolnay/itoa) | MIT OR Apache-2.0 |
| [libc](https://github.com/rust-lang/libc) | MIT OR Apache-2.0 |
| [litemap](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [lock_api](https://github.com/Amanieu/parking_lot) | MIT OR Apache-2.0 |
| [log](https://github.com/rust-lang/log) | MIT OR Apache-2.0 |
| [matchit](https://github.com/ibraheemdev/matchit) | MIT AND BSD-3-Clause |
| [md-5](https://github.com/RustCrypto/hashes) | MIT OR Apache-2.0 |
| [memchr](https://github.com/BurntSushi/memchr) | Unlicense OR MIT |
| [mime](https://github.com/hyperium/mime) | MIT OR Apache-2.0 |
| [miniz_oxide](https://github.com/Frommi/miniz_oxide/tree/master/miniz_oxide) | MIT OR Zlib OR Apache-2.0 |
| [mio](https://github.com/tokio-rs/mio) | MIT |
| [num-traits](https://github.com/rust-num/num-traits) | MIT OR Apache-2.0 |
| [once_cell](https://github.com/matklad/once_cell) | MIT OR Apache-2.0 |
| [parking_lot](https://github.com/Amanieu/parking_lot) | MIT OR Apache-2.0 |
| [parking_lot_core](https://github.com/Amanieu/parking_lot) | MIT OR Apache-2.0 |
| [percent-encoding](https://github.com/servo/rust-url) | MIT OR Apache-2.0 |
| [pin-project-lite](https://github.com/taiki-e/pin-project-lite) | Apache-2.0 OR MIT |
| [potential_utf](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [ppv-lite86](https://github.com/cryptocorrosion/cryptocorrosion) | MIT OR Apache-2.0 |
| [proc-macro2](https://github.com/dtolnay/proc-macro2) | MIT OR Apache-2.0 |
| [quick-xml](https://github.com/tafia/quick-xml) | MIT |
| [quote](https://github.com/dtolnay/quote) | MIT OR Apache-2.0 |
| [rand](https://github.com/rust-random/rand) | MIT OR Apache-2.0 |
| [rand_chacha](https://github.com/rust-random/rand) | MIT OR Apache-2.0 |
| [rand_core](https://github.com/rust-random/rand) | MIT OR Apache-2.0 |
| [regex](https://github.com/rust-lang/regex) | MIT OR Apache-2.0 |
| [regex-automata](https://github.com/rust-lang/regex) | MIT OR Apache-2.0 |
| [regex-syntax](https://github.com/rust-lang/regex) | MIT OR Apache-2.0 |
| [reqwest](https://github.com/seanmonstar/reqwest) | MIT OR Apache-2.0 |
| [ring](https://github.com/briansmith/ring) | Apache-2.0 AND ISC |
| [rustls](https://github.com/rustls/rustls) | Apache-2.0 OR ISC OR MIT |
| [rustls-pki-types](https://github.com/rustls/pki-types) | MIT OR Apache-2.0 |
| [rustls-webpki](https://github.com/rustls/webpki) | ISC |
| [ryu](https://github.com/dtolnay/ryu) | Apache-2.0 OR BSL-1.0 |
| [scopeguard](https://github.com/bluss/scopeguard) | MIT OR Apache-2.0 |
| [serde](https://github.com/serde-rs/serde) | MIT OR Apache-2.0 |
| [serde_core](https://github.com/serde-rs/serde) | MIT OR Apache-2.0 |
| [serde_derive](https://github.com/serde-rs/serde) | MIT OR Apache-2.0 |
| [serde_json](https://github.com/serde-rs/json) | MIT OR Apache-2.0 |
| [serde_path_to_error](https://github.com/dtolnay/path-to-error) | MIT OR Apache-2.0 |
| [serde_urlencoded](https://github.com/nox/serde_urlencoded) | MIT OR Apache-2.0 |
| [signal-hook-registry](https://github.com/vorner/signal-hook) | MIT OR Apache-2.0 |
| [simd-adler32](https://github.com/mcountryman/simd-adler32) | MIT |
| [slab](https://github.com/tokio-rs/slab) | MIT |
| [smallvec](https://github.com/smallvec/smallvec) | MIT OR Apache-2.0 |
| [socket2](https://github.com/rust-lang/socket2) | MIT OR Apache-2.0 |
| [stable_deref_trait](https://github.com/storyyeller/stable_deref_trait) | MIT OR Apache-2.0 |
| [subtle](https://github.com/dalek-cryptography/subtle) | BSD-3-Clause |
| [syn](https://github.com/dtolnay/syn) | MIT OR Apache-2.0 |
| [sync_wrapper](https://github.com/Actyx/sync_wrapper) | Apache-2.0 |
| [synstructure](https://github.com/mystor/synstructure) | MIT |
| [tar](https://github.com/composefs/tar-rs) | MIT OR Apache-2.0 |
| [thiserror](https://github.com/dtolnay/thiserror) | MIT OR Apache-2.0 |
| [thiserror-impl](https://github.com/dtolnay/thiserror) | MIT OR Apache-2.0 |
| [tinystr](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [tokio](https://github.com/tokio-rs/tokio) | MIT |
| [tokio-macros](https://github.com/tokio-rs/tokio) | MIT |
| [tokio-rustls](https://github.com/rustls/tokio-rustls) | MIT OR Apache-2.0 |
| [tokio-util](https://github.com/tokio-rs/tokio) | MIT |
| [tower](https://github.com/tower-rs/tower) | MIT |
| [tower-http](https://github.com/tower-rs/tower-http) | MIT |
| [tower-layer](https://github.com/tower-rs/tower) | MIT |
| [tower-service](https://github.com/tower-rs/tower) | MIT |
| [tracing](https://github.com/tokio-rs/tracing) | MIT |
| [tracing-core](https://github.com/tokio-rs/tracing) | MIT |
| [try-lock](https://github.com/seanmonstar/try-lock) | MIT |
| [typenum](https://github.com/paholg/typenum) | MIT OR Apache-2.0 |
| [unicode-ident](https://github.com/dtolnay/unicode-ident) | (MIT OR Apache-2.0) AND Unicode-3.0 |
| [untrusted](https://github.com/briansmith/untrusted) | ISC |
| [url](https://github.com/servo/rust-url) | MIT OR Apache-2.0 |
| [utf8_iter](https://github.com/hsivonen/utf8_iter) | Apache-2.0 OR MIT |
| [utf_types](https://github.com/hsivonen/utf_types) | Apache-2.0 OR MIT |
| [want](https://github.com/seanmonstar/want) | MIT |
| [webpki-roots](https://github.com/rustls/webpki-roots) | CDLA-Permissive-2.0 |
| [windows-link](https://github.com/microsoft/windows-rs) | MIT OR Apache-2.0 |
| [windows-sys](https://github.com/microsoft/windows-rs) | MIT OR Apache-2.0 |
| [windows-targets](https://github.com/microsoft/windows-rs) | MIT OR Apache-2.0 |
| [windows_x86_64_gnu](https://github.com/microsoft/windows-rs) | MIT OR Apache-2.0 |
| [writeable](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [yoke](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [yoke-derive](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [zerocopy](https://github.com/google/zerocopy) | BSD-2-Clause OR Apache-2.0 OR MIT |
| [zerofrom](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [zerofrom-derive](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [zeroize](https://github.com/RustCrypto/utils) | Apache-2.0 OR MIT |
| [zerotrie](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [zerovec](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [zerovec-derive](https://github.com/unicode-org/icu4x) | Unicode-3.0 |
| [zmij](https://github.com/dtolnay/zmij) | MIT |
<!-- crates:ende -->
