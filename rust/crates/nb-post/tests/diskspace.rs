//! Port von tests/diskspace.test.ts.
use nb_post::diskspace::{SpaceInput, SpaceJob, SpaceWhere, looks_like_archive, plan_space, volume_info};

const GB: u64 = 1024 * 1024 * 1024;

fn base(jobs: Vec<SpaceJob>) -> SpaceInput {
    SpaceInput {
        jobs,
        free_download: 100 * GB,
        free_complete: 100 * GB,
        same_volume: true,
        reserve: GB,
        extract: true,
        delete_archives: true,
    }
}

fn job(id: &str, remaining: u64, total: u64, archive_bytes: u64, started: bool, ignore: bool) -> SpaceJob {
    SpaceJob {
        id: id.into(),
        started,
        remaining: remaining * GB,
        total: total * GB,
        archive_bytes: archive_bytes * GB,
        ignore,
    }
}

fn j(id: &str, remaining: u64) -> SpaceJob {
    job(id, remaining, remaining, remaining, false, false)
}

#[test]
fn passt_kein_urteil() {
    assert!(plan_space(&base(vec![j("a", 40)])).is_empty()); // 40 + 40 Entpacken + 1 ≤ 100
}

#[test]
fn gleiches_laufwerk_entpacken_braucht_den_platz_ein_zweites_mal() {
    let r = plan_space(&base(vec![j("a", 60)])); // 60 + 60 + 1 > 100
    let v = &r[0];
    assert!(v.block);
    assert!(v.extract_only);
    assert_eq!(v.need, 121 * GB);
}

#[test]
fn laufender_job_nur_warnung_wenn_bloss_das_entpacken_knapp_wird() {
    assert!(plan_space(&base(vec![job("a", 30, 60, 60, true, false)])).is_empty()); // 30+1+60 = 91 ≤ 100
    let w = &plan_space(&base(vec![job("a", 50, 80, 80, true, false)]))[0]; // 51 passt, 131 nicht
    assert!(!w.block);
    assert!(w.extract_only);
    let x = &plan_space(&base(vec![job("a", 120, 150, 150, true, false)]))[0]; // schon das Laden passt nicht
    assert!(x.block);
    assert!(!x.extract_only);
}

#[test]
fn jobs_davor_zaehlen_mit_ohne_entpacken_nur_die_downloadgroesse() {
    let r = plan_space(&base(vec![job("a", 40, 40, 0, false, false), job("b", 40, 40, 0, false, false), job("c", 30, 30, 0, false, false)]));
    assert_eq!(r.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), vec!["c"]); // 40 + 40 + 30 + 1 > 100
    let mut inp = base(vec![j("a", 90)]);
    inp.extract = false;
    assert!(plan_space(&inp).is_empty());
}

#[test]
fn trotzdem_laden_blockiert_nicht_mehr_hinweis_bleibt() {
    let r = plan_space(&base(vec![job("a", 200, 200, 200, false, true)]));
    assert!(!r[0].block);
}

#[test]
fn getrennte_laufwerke_ziel_zu_klein_hinweis_zum_zielordner() {
    let mut inp = base(vec![j("a", 50)]);
    inp.same_volume = false;
    inp.free_download = 500 * GB;
    inp.free_complete = 20 * GB;
    let r = plan_space(&inp);
    assert_eq!(r[0].r#where, SpaceWhere::Complete);
    assert!(r[0].block);
    inp.free_complete = 200 * GB;
    assert!(plan_space(&inp).is_empty());
}

#[test]
fn archiv_erkennung() {
    for n in ["film.part01.rar", "film.r00", "x.7z", "x.zip", "x.7z.001", "a8f3c1d9e2b4"] {
        assert!(looks_like_archive(Some(n)), "{n}");
    }
    assert!(looks_like_archive(None));
    assert!(looks_like_archive(Some("")));
    for n in ["film.mkv", "setup.iso", "info.nfo", "x.sfv"] {
        assert!(!looks_like_archive(Some(n)), "{n}");
    }
}

#[test]
fn volume_info_liefert_freien_platz_auch_fuer_noch_nicht_angelegte_ordner() {
    let v = volume_info(&std::env::temp_dir().join("gibt-es-nicht").join("tief").join("drin"));
    assert!(v.is_some_and(|v| v.free > 0));
    // gleicher Ordner → gleiche Laufwerkskennung
    let a = volume_info(&std::env::temp_dir()).unwrap();
    let b = volume_info(&std::env::temp_dir().join("x")).unwrap();
    assert_eq!(a.dev, b.dev);
}

#[test]
fn ein_zu_grosser_job_haelt_kleinere_dahinter_nicht_auf() {
    let r = plan_space(&base(vec![j("riesig", 200), j("klein", 5)]));
    assert_eq!(r.iter().map(|v| (v.id.as_str(), v.block)).collect::<Vec<_>>(), vec![("riesig", true)]);
    let mut g = base(vec![j("riesig", 200), j("klein", 5)]);
    g.same_volume = false;
    let r = plan_space(&g);
    assert_eq!(r.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), vec!["riesig"]);
}

#[test]
fn json_format_camel_case() {
    let v = &plan_space(&base(vec![j("a", 60)]))[0];
    let s = serde_json::to_string(v).unwrap();
    assert!(s.contains("\"where\":\"download\"") && s.contains("\"extractOnly\":true"), "{s}");
}
