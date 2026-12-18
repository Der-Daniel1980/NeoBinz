//! Port von tests/yenc.test.ts.
use std::time::Instant;

use nb_nzb::{YencEncodeOptions, YencError, decode_yenc, encode_yenc};
use rand::RngCore;

fn random_bytes(n: usize) -> Vec<u8> {
    let mut v = vec![0u8; n];
    rand::rng().fill_bytes(&mut v);
    v
}

fn single(name: &str, size: usize) -> YencEncodeOptions {
    YencEncodeOptions { name: name.to_string(), file_size: size as u64, ..Default::default() }
}

fn multi(name: &str, size: usize, part: u32, total: u32, begin: u64) -> YencEncodeOptions {
    YencEncodeOptions {
        name: name.to_string(),
        file_size: size as u64,
        part: Some(part),
        total: Some(total),
        begin: Some(begin),
        ..Default::default()
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn latin1(b: &[u8]) -> String {
    b.iter().map(|&c| c as char).collect()
}

fn from_latin1(s: &str) -> Vec<u8> {
    s.chars().map(|c| c as u32 as u8).collect()
}

#[test]
fn round_trip_fuer_zufaellige_binaerdaten_single_part() {
    for size in [0usize, 1, 2, 127, 128, 129, 1000, 65537] {
        let data = random_bytes(size);
        let enc = encode_yenc(&data, &single("test file.bin", size));
        let dec = decode_yenc(&enc).unwrap();
        assert_eq!(dec.data, data, "size {size}");
        assert_eq!(dec.name, "test file.bin");
        assert_eq!(dec.file_size, size as u64);
        assert_eq!(dec.part, None);
        assert_eq!(dec.begin, 1);
        assert_eq!(dec.end, size as u64);
        assert_eq!(dec.crc_ok, Some(true));
    }
}

#[test]
fn alle_256_byte_werte_in_allen_zeilenpositionen() {
    let all: Vec<u8> = (0..256 * 3).map(|i| (i & 255) as u8).collect();
    for line_length in [8usize, 9, 17, 64, 128, 256] {
        let opts = YencEncodeOptions { line_length: Some(line_length), ..single("all.bin", all.len()) };
        let dec = decode_yenc(&encode_yenc(&all, &opts)).unwrap();
        assert_eq!(dec.data, all, "lineLength {line_length}");
        assert_eq!(dec.crc_ok, Some(true));
    }
}

#[test]
fn kritische_bytes_punkt_tab_space_an_zeilenraendern() {
    let enc = |c: u8| c.wrapping_sub(42);
    let mut data = vec![enc(0x00), enc(0x0a), enc(0x0d), enc(0x3d), enc(0x2e), enc(0x2e), enc(0x09), enc(0x20), enc(0x20), enc(0x09)];
    data.extend((0..40).map(|i| enc(if i % 2 == 1 { 0x20 } else { 0x09 })));
    data.push(enc(0x20)); // Space als allerletztes Zeichen
    for line_length in [8usize, 10, 16, 128] {
        let opts = YencEncodeOptions { line_length: Some(line_length), ..single("k.bin", data.len()) };
        let encoded = encode_yenc(&data, &opts);
        let text = latin1(&encoded);
        for l in text.split("\r\n").filter(|l| !l.is_empty() && !l.starts_with("=y")) {
            assert!(!l.starts_with(['.', '\t', ' ']), "Zeilenanfang kritisch: {l:?}");
            assert!(!l.ends_with(['\t', ' ']), "Zeilenende kritisch: {l:?}");
            assert!(!l.contains('\0') && !l.contains('\n') && !l.contains('\r'));
        }
        let dec = decode_yenc(&encoded).unwrap();
        assert_eq!(dec.data, data, "lineLength {line_length}");
        assert_eq!(dec.crc_ok, Some(true));
    }
}

#[test]
fn multipart_begin_end_part_total_und_pcrc32() {
    let full = random_bytes(3000);
    let mut out = Vec::new();
    for (i, p) in full.chunks(1000).enumerate() {
        let art = encode_yenc(p, &multi("multi.bin", full.len(), i as u32 + 1, 3, i as u64 * 1000 + 1));
        let dec = decode_yenc(&art).unwrap();
        assert_eq!(dec.part, Some(i as u32 + 1));
        assert_eq!(dec.total, Some(3));
        assert_eq!(dec.begin, i as u64 * 1000 + 1);
        assert_eq!(dec.end, i as u64 * 1000 + p.len() as u64);
        assert_eq!(dec.file_size, 3000);
        assert_eq!(dec.crc_ok, Some(true));
        out.extend_from_slice(&dec.data);
    }
    assert_eq!(out, full);
}

#[test]
fn dateiname_mit_leerzeichen_gleich_und_unicode() {
    let name = "Mein Film a=b (2024) – ü.part01.rar";
    let dec = decode_yenc(&encode_yenc(b"xyz", &single(name, 3))).unwrap();
    assert_eq!(dec.name, name);
}

#[test]
fn crc_fehler_wird_erkannt() {
    let data = random_bytes(500);
    let enc = encode_yenc(&data, &multi("c.bin", 500, 1, 1, 1));
    let ypart = find(&enc, b"=ypart").unwrap();
    let first_data = ypart + enc[ypart..].iter().position(|&b| b == b'\n').unwrap() + 1;
    let mut bad = enc.clone();
    let mut k = first_data + 3;
    while bad[k] == 61 || bad[k - 1] == 61 {
        k += 1;
    }
    bad[k] = if bad[k] == 65 { 66 } else { 65 };
    assert_eq!(decode_yenc(&bad).unwrap().crc_ok, Some(false));
    // verfälschte CRC im Trailer
    let s = latin1(&enc);
    let pos = s.find("pcrc32=").unwrap() + 7;
    let s = format!("{}deadbeef{}", &s[..pos], &s[pos + 8..]);
    assert_eq!(decode_yenc(&from_latin1(&s)).unwrap().crc_ok, Some(false));
}

#[test]
fn single_part_crc32_wird_geprueft_groessen_mismatch() {
    let data = random_bytes(300);
    let enc = encode_yenc(&data, &single("s.bin", 300));
    let s = latin1(&enc);
    let pos = s.find(" crc32=").unwrap() + 7;
    assert!(s[pos..pos + 8].chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    assert_eq!(decode_yenc(&enc).unwrap().crc_ok, Some(true));
    let size_bad = from_latin1(&s.replacen("=yend size=300", "=yend size=299", 1));
    assert_eq!(decode_yenc(&size_bad).unwrap().crc_ok, Some(false));
}

#[test]
fn keine_crc_im_yend_crc_ok_none() {
    let data = b"hallo welt".to_vec();
    let enc = encode_yenc(&data, &single("n.bin", data.len()));
    let s = latin1(&enc);
    let pos = s.find(" crc32=").unwrap();
    let s = format!("{}{}", &s[..pos], &s[pos + 15..]);
    let dec = decode_yenc(&from_latin1(&s)).unwrap();
    assert_eq!(dec.crc_ok, None);
    assert_eq!(dec.data, data);
}

#[test]
fn muell_vor_ybegin_wird_ignoriert() {
    let data = random_bytes(200);
    let enc = encode_yenc(&data, &multi("j.bin", 200, 1, 1, 1));
    let mut all = b"Header: foo\r\nX-Foo: =ybegin trap\r\n\r\nSome text =ybegin not at line start\r\n".to_vec();
    all.extend_from_slice(&enc);
    let dec = decode_yenc(&all).unwrap();
    assert_eq!(dec.data, data);
    assert_eq!(dec.name, "j.bin");
    assert_eq!(dec.crc_ok, Some(true));
}

#[test]
fn fehlendes_yend_daten_zurueck_crc_ok_false() {
    let data = random_bytes(400);
    let enc = encode_yenc(&data, &multi("t.bin", 400, 1, 1, 1));
    let yend = find(&enc, b"=yend").unwrap();
    let dec = decode_yenc(&enc[..yend]).unwrap();
    assert_eq!(dec.crc_ok, Some(false));
    assert_eq!(dec.data, data);
    // mitten in der Datenzeile abgeschnitten
    let dec2 = decode_yenc(&enc[..yend - 50]).unwrap();
    assert_eq!(dec2.crc_ok, Some(false));
    assert!(dec2.data.len() < 400 && dec2.data.len() > 300);
}

#[test]
fn kein_ybegin_yenc_error() {
    let e: YencError = decode_yenc(b"nur text\r\nohne header\r\n").unwrap_err();
    assert!(e.to_string().contains("ybegin"));
    assert!(decode_yenc(&[]).unwrap_err().to_string().contains("ybegin"));
    let as_std: &dyn std::error::Error = &YencError::new("x");
    assert_eq!(as_std.to_string(), "x");
    let crate_err: nb_nzb::Error = YencError::new("y").into();
    assert_eq!(crate_err.to_string(), "y");
}

#[test]
fn lf_only_zeilenenden_werden_akzeptiert() {
    let data = random_bytes(300);
    let enc = latin1(&encode_yenc(&data, &single("lf.bin", 300))).replace("\r\n", "\n");
    let dec = decode_yenc(&from_latin1(&enc)).unwrap();
    assert_eq!(dec.data, data);
    assert_eq!(dec.crc_ok, Some(true));
}

#[test]
fn crc_im_test_stimmt_mit_crc32_ueberein() {
    let data = random_bytes(1234);
    let enc = encode_yenc(&data, &single("x", 1234));
    let hex = format!("{:08x}", crc32fast::hash(&data));
    assert!(latin1(&enc).contains(&format!("crc32={hex}")));
}

#[test]
fn keine_panik_bei_kaputten_eingaben() {
    for s in [
        &b"=ybegin "[..],
        b"=ybegin size=-5 part=-1 total=x name=",
        b"=ybegin size=99999999999999999999999 name=a\n=ypart begin=-1 end=\n=",
        b"=ybegin name=a\r\n=y",
        b"=ybegin name=a\r\n==\r\n=yend size= crc32=",
        b"=ybegin name=\xff\xfe\r\nabc\r\n=yend size=3 pcrc32=0x",
    ] {
        let _ = decode_yenc(s);
    }
    // Escape am Pufferende wird verworfen
    let d = decode_yenc(b"=ybegin size=1 name=a\r\nk=").unwrap();
    assert_eq!(d.data, vec![b'k'.wrapping_sub(42)]);
}

/// Dekodiert `size` Bytes Nutzdaten (kodiert etwas mehr); liefert (MB kodiert, Sekunden).
fn decode_throughput(size: usize) -> (f64, f64) {
    let data = random_bytes(size);
    let enc = encode_yenc(&data, &single("big.bin", size));
    // Aufwärmen
    let warm = encode_yenc(&data[..size.min(500_000)], &single("w", size.min(500_000)));
    let _ = decode_yenc(&warm).unwrap();
    let t0 = Instant::now();
    let dec = decode_yenc(&enc).unwrap();
    let secs = t0.elapsed().as_secs_f64();
    let mb = enc.len() as f64 / 1_048_576.0;
    let mbps = mb / secs;
    println!("# yEnc-Decode: {mb:.1} MB kodiert in {:.0} ms = {mbps:.0} MB/s", secs * 1000.0);
    assert_eq!(dec.crc_ok, Some(true));
    assert!(dec.data == data);
    (mb, secs)
}

#[test]
fn decode_durchsatz_5_mb() {
    decode_throughput(5 * 1024 * 1024);
}

/// Benchmark wie im TS-Test (50 MB). Läuft nur mit `--release -- --ignored`.
#[test]
#[ignore]
fn benchmark_decode_durchsatz_50_mb() {
    let size = 50 * 1024 * 1024;
    let (mb, secs) = decode_throughput(size);
    assert!(mb >= 50.0);
    assert!(secs < 1.0, "zu langsam: {mb:.1} MB in {secs:.3} s");
}
