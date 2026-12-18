//! Port von tests/nzb.test.ts.
use std::time::Instant;

use nb_nzb::{Error, NzbDocument, NzbFile, NzbSegment, filename_from_subject, parse_nzb, serialize_nzb};

const HEAD: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE nzb PUBLIC \"-//newzBin//DTD NZB 1.1//EN\" \"http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd\">\n";

fn meta<'a>(d: &'a NzbDocument, key: &str) -> Option<&'a Vec<String>> {
    d.meta.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

fn seg(number: u32, bytes: u64, id: &str) -> NzbSegment {
    NzbSegment { number, bytes, message_id: id.to_string() }
}

fn err_msg(r: Result<NzbDocument, Error>) -> String {
    match r {
        Ok(_) => panic!("Fehler erwartet"),
        Err(e) => e.to_string(),
    }
}

#[test]
fn parst_ein_einfaches_nzb_mit_meta_gruppen_und_segmenten() {
    let xml = format!(
        "{HEAD}{}",
        r#"<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
 <head><meta type="title">Mein Titel</meta><meta type="password">geheim</meta><meta type="tag">a</meta><meta type="tag">b</meta></head>
 <file poster="me@x.de" date="1700000000" subject="&quot;a.rar&quot; yEnc (1/2)">
  <groups><group>alt.binaries.a</group><group>alt.binaries.b</group></groups>
  <segments>
   <segment bytes="100" number="1">one@x</segment>
   <segment bytes="50" number="2">two@x</segment>
  </segments>
 </file>
</nzb>"#
    );
    let d = parse_nzb(&xml).unwrap();
    assert_eq!(meta(&d, "title").unwrap(), &vec!["Mein Titel".to_string()]);
    assert_eq!(meta(&d, "password").unwrap(), &vec!["geheim".to_string()]);
    assert_eq!(meta(&d, "tag").unwrap(), &vec!["a".to_string(), "b".to_string()]);
    assert_eq!(d.meta_first("password"), Some("geheim"));
    assert_eq!(d.files.len(), 1);
    let f = &d.files[0];
    assert_eq!(f.subject, "\"a.rar\" yEnc (1/2)");
    assert_eq!(f.poster, "me@x.de");
    assert_eq!(f.date, 1_700_000_000);
    assert_eq!(f.groups, vec!["alt.binaries.a", "alt.binaries.b"]);
    assert_eq!(f.segments, vec![seg(1, 100, "one@x"), seg(2, 50, "two@x")]);
}

#[test]
fn dekodiert_entities_in_attributen_und_text() {
    let xml = "<nzb><file subject=\"A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos; &#65;&#x42; &#x1F600;\" poster=\"p\" date=\"1\">
<groups><group>g</group></groups><segments><segment bytes=\"1\" number=\"1\">a&amp;b@x</segment></segments></file></nzb>";
    let d = parse_nzb(xml).unwrap();
    assert_eq!(d.files[0].subject, "A & B <x> \"q\" 's' AB \u{1F600}");
    assert_eq!(d.files[0].segments[0].message_id, "a&b@x");
}

#[test]
fn akzeptiert_einfache_und_doppelte_anfuehrungszeichen_beliebige_attributreihenfolge() {
    let xml = r#"<nzb><file date='5' subject='s "x"' poster='p'><groups><group>g</group></groups>
<segments><segment number='1' bytes='9'>id1</segment><segment number="2" bytes = "8" >id2</segment></segments></file></nzb>"#;
    let d = parse_nzb(xml).unwrap();
    assert_eq!(d.files[0].subject, "s \"x\"");
    assert_eq!(d.files[0].date, 5);
    assert_eq!(d.files[0].segments[1].bytes, 8);
}

#[test]
fn cdata_kommentare_und_spitzklammern_in_message_ids() {
    let xml = r#"<nzb><!-- Kommentar <file> --><file subject="s" poster="p" date="1"><groups><group><![CDATA[alt.x]]></group></groups>
<segments><segment bytes="1" number="1"><![CDATA[<abc@def>]]></segment><!-- c --><segment bytes="1" number="2"> &lt;ghi@j&gt; </segment></segments></file>
<meta type="password"><![CDATA[p&w<d>]]></meta></nzb>"#;
    let d = parse_nzb(xml).unwrap();
    assert_eq!(d.files[0].groups, vec!["alt.x"]);
    let ids: Vec<&str> = d.files[0].segments.iter().map(|s| s.message_id.as_str()).collect();
    assert_eq!(ids, vec!["abc@def", "ghi@j"]);
    assert_eq!(meta(&d, "password").unwrap(), &vec!["p&w<d>".to_string()]);
}

#[test]
fn namespace_praefixe_und_selbstschliesser() {
    let xml = r#"<n:nzb xmlns:n="http://www.newzbin.com/DTD/2003/nzb"><n:file n:subject="s" poster="p" date="1"><n:groups><n:group>g</n:group></n:groups>
<n:segments><n:segment bytes="1" number="1">x@y</n:segment></n:segments></n:file><n:file subject="leer" poster="p" date="1"/></n:nzb>"#;
    let d = parse_nzb(xml).unwrap();
    assert_eq!(d.files.len(), 1);
    assert_eq!(d.files[0].subject, "s");
}

#[test]
fn segmente_werden_sortiert_und_duplikate_entfernt() {
    let xml = r#"<nzb><file subject="s" poster="p" date="1"><groups><group>g</group></groups><segments>
<segment bytes="3" number="3">c@x</segment><segment bytes="1" number="1">a@x</segment><segment bytes="2" number="2">b@x</segment>
<segment bytes="9" number="2">dup@x</segment><segment bytes="1" number="1">dup1@x</segment></segments></file></nzb>"#;
    let d = parse_nzb(xml).unwrap();
    let ids: Vec<&str> = d.files[0].segments.iter().map(|s| s.message_id.as_str()).collect();
    assert_eq!(ids, vec!["a@x", "b@x", "c@x"]);
}

#[test]
fn bom_am_anfang_wird_toleriert() {
    let xml = "\u{feff}<nzb><file subject=\"s\" poster=\"p\" date=\"1\"><segments><segment bytes=\"1\" number=\"1\">a@x</segment></segments></file></nzb>";
    assert_eq!(parse_nzb(xml).unwrap().files.len(), 1);
}

#[test]
fn ungueltige_eingaben_werfen_deutsche_fehler() {
    assert!(err_msg(parse_nzb("")).contains("Ungültiges NZB"));
    let m = err_msg(parse_nzb("<html><body>hallo</body></html>"));
    assert!(m.starts_with("Ungültiges NZB") && m.contains("<nzb>"), "{m}");
    assert!(err_msg(parse_nzb("<nzb></nzb>")).contains("keine Dateien"));
    assert!(err_msg(parse_nzb("<nzb><file subject=\"s\"><segments></segments></file></nzb>")).contains("keine Dateien"));
    assert!(err_msg(parse_nzb("kein xml")).contains("Ungültiges NZB"));
    assert!(matches!(parse_nzb("   \n"), Err(Error::InvalidNzb(_))));
}

#[test]
fn round_trip_serialize_parse_inkl_sonderzeichen() {
    let doc = NzbDocument {
        meta: vec![
            ("title".to_string(), vec!["A & B <c>".to_string()]),
            ("password".to_string(), vec!["pw\"1".to_string()]),
        ],
        files: vec![NzbFile {
            subject: "[1/2] - \"Datei & <x>.rar\" yEnc (1/2)".to_string(),
            poster: "Jörg <j@x.de>".to_string(),
            date: 1_234_567_890,
            groups: vec!["alt.binaries.test".to_string(), "alt.binaries.x".to_string()],
            segments: vec![seg(1, 111, "a@b"), seg(2, 222, "c@d")],
        }],
    };
    let xml = serialize_nzb(&doc);
    assert!(xml.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"));
    assert!(xml.contains("xmlns=\"http://www.newzbin.com/DTD/2003/nzb\""));
    assert_eq!(parse_nzb(&xml).unwrap(), doc);
}

#[test]
fn performance_100000_segmente_in_vertretbarer_zeit() {
    let mut parts: Vec<String> = vec![HEAD.to_string(), "<nzb>".to_string()];
    for f in 0..100 {
        parts.push(format!(
            "<file poster=\"p\" date=\"1\" subject=\"&quot;file{f}.rar&quot; yEnc (1/1000)\"><groups><group>alt.binaries.test</group></groups><segments>"
        ));
        for s in 1..=1000 {
            parts.push(format!(
                "<segment bytes=\"716800\" number=\"{s}\">part{s}of{f}.abcdefghijklmnopqrstuvwx@news.example.com</segment>"
            ));
        }
        parts.push("</segments></file>".to_string());
    }
    parts.push("</nzb>".to_string());
    let xml = parts.join("\n");
    let t0 = Instant::now();
    let d = parse_nzb(&xml).unwrap();
    let ms = t0.elapsed().as_secs_f64() * 1000.0;
    println!("# parse_nzb: {:.1} MB, 100000 Segmente in {ms:.0} ms", xml.len() as f64 / 1e6);
    assert_eq!(d.files.len(), 100);
    assert_eq!(d.files[99].segments.len(), 1000);
}

#[test]
fn filename_from_subject_wie_ts() {
    assert_eq!(filename_from_subject("[01/10] - \"Mein Film.part01.rar\" yEnc (1/50)").as_deref(), Some("Mein Film.part01.rar"));
    assert_eq!(filename_from_subject("foo bar.mkv yEnc (1/50)").as_deref(), Some("bar.mkv"));
    assert_eq!(filename_from_subject("movie.part01.rar yEnc (1/50)").as_deref(), Some("movie.part01.rar"));
    assert_eq!(filename_from_subject("x - archive.7z.001 - yEnc (3/9)").as_deref(), Some("archive.7z.001"));
    assert_eq!(filename_from_subject("a1b2c3d4e5f6a7b8"), None);
    assert_eq!(filename_from_subject(""), None);
    assert_eq!(filename_from_subject("\"\"  yEnc"), None);
}

#[test]
fn filename_from_subject_grenzfaelle() {
    // Leerer Name in Anführungszeichen → yEnc-Muster greift
    assert_eq!(filename_from_subject("\"  \" a.bin yEnc").as_deref(), Some("a.bin"));
    // Groß-/Kleinschreibung bei yEnc, [n/m] vor yEnc
    assert_eq!(filename_from_subject("[x] a.b YENC").as_deref(), Some("a.b"));
    assert_eq!(filename_from_subject("[x]a.b YENC").as_deref(), Some("[x]a.b")); // wie JS: ^ greift zuerst
    assert_eq!(filename_from_subject("a.r00 [1/9] yEnc").as_deref(), Some("a.r00"));
    // \b: "yEncX" ist kein Wortende
    assert_eq!(filename_from_subject("a.rar yEncX"), None);
}

#[test]
fn keine_panik_bei_kaputten_eingaben() {
    for s in [
        "<", "<nzb", "<nzb><file subject=\"", "<nzb><file><segment>", "<nzb><!--", "<![CDATA[", "<!DOCTYPE [",
        "<nzb><segment number=\"1\">x</segment></nzb>", "<nzb><file><segments><segment number=\"-1\" bytes=\"-5\">a@b</segment></segments>",
        "<nzb>&#x110000;&#xFFFFFFFFFFFFFFFFFFFF;<file a=\"&#99999999999999999999;\"/>", "<ä<ö\"ü'>", "<nzb\u{3000}x>",
    ] {
        let _ = parse_nzb(s);
    }
    // abgeschnittene Datei am Ende wird toleriert, ungültige Nummer → laufende Nummer
    let d = parse_nzb("<nzb><file subject=\"s\"><segments><segment number=\"-1\" bytes=\"-5\">a@b</segment><segment>c@d</segment>").unwrap();
    assert_eq!(d.files[0].segments, vec![seg(1, 0, "a@b"), seg(2, 0, "c@d")]);
}
