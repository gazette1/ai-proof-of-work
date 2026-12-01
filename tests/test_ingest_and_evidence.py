import json
import zipfile
from decimal import Decimal as D

import generate_packages as gen
from studio import pipeline
from studio.__main__ import main
from studio.extract import validate_evidence


def test_canonical_packages_load_clean_and_every_fact_validates():
    for path in pipeline.PACKAGES.values():
        ld = pipeline.load(path)
        assert ld.issues == []
        assert ld.facts and all(f.validation == "valid" for f in ld.facts)
        for f in ld.facts:  # every fact carries the full evidence record
            assert f.doc_digest and f.filename and f.snippet and f.subject and (f.page or f.row)


def test_generator_is_reproducible_byte_for_byte(tmp_path):
    for name, canonical in (("01_liquidity", pipeline.PACKAGES["liquidity"]),
                            ("03_periodic_review", pipeline.PACKAGES["periodic-review"])):
        assert gen.build_package(name, out_dir=tmp_path).read_bytes() == canonical.read_bytes()


def test_manifest_holds_integrity_data_only():
    with zipfile.ZipFile(pipeline.PACKAGES["periodic-review"]) as z:
        m = json.loads(z.read("manifest.json"))
    assert set(m) == {"package", "synthetic", "notice", "files"}
    assert all(set(f) == {"name", "sha256", "bytes"} for f in m["files"])


def test_every_pdf_states_it_is_fictional():
    for path in pipeline.PACKAGES.values():
        for doc in pipeline.load(path).packet.docs:
            if doc.kind == "pdf":
                assert all("FICTIONAL TEACHING DOCUMENT" in p for p in doc.pages)


def test_tampered_file_fails_manifest_check(build, tmp_path):
    src = build("01_liquidity")
    bad = tmp_path / "tampered.zip"
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(bad, "w") as zout:
        for n in zin.namelist():
            data = zin.read(n)
            zout.writestr(n, data + b"\n%tamper" if n == "statement_acct_1001.pdf" else data)
    ld = pipeline.load(bad)
    assert any(i.code == "hash_mismatch" and i.blocking for i in ld.issues)


def test_scanned_or_unfamiliar_documents_get_an_unsupported_state(build):
    blank = gen.pdf("", [])  # no usable text layer beyond the footer -> unfamiliar layout
    path = build("01_liquidity", extra_files={"scan.pdf": blank, "notes.csv": b"a,b\n1,2\n"})
    ld = pipeline.load(path)
    unsupported = {i.filename for i in ld.issues if i.code == "unsupported_document"}
    assert unsupported == {"scan.pdf", "notes.csv"}
    assert not any(f.filename in unsupported for f in ld.facts)


def test_fact_with_wrong_snippet_fails_validation_and_blocks():
    ld = pipeline.load(pipeline.PACKAGES["liquidity"])
    f = next(x for x in ld.facts if x.field == "ending_balance")
    f.snippet = "Ending balance: $999,999.00"
    issues = validate_evidence(ld.packet, ld.facts)
    assert f.validation == "failed"
    assert any(i.blocking and i.code == "evidence_validation_failed" for i in issues)


def test_cli_uses_the_same_pipeline(capsys, tmp_path):
    assert main(["run", "--demo", "liquidity", "--out", str(tmp_path)]) == 0
    out = capsys.readouterr().out
    assert "$320,000 evidence shortfall" in out and "No model inference" in out
    assert (tmp_path / "liquidity_finding.md").exists()
    assert main(["run", "--demo", "cash-flow"]) == 0
    assert "1.50x" in capsys.readouterr().out
    assert main(["run", "--demo", "periodic-review"]) == 0
    assert "1.20x" in capsys.readouterr().out
    _, res = pipeline.run_liquidity(pipeline.PACKAGES["liquidity"])
    assert res.shortfall == D("320000")
