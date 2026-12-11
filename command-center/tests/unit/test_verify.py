"""Evidence verifier (SPEC §10). Each negative case must be rejected; the positive control must pass."""
import json

from cc_evidence import manifest as mf
from cc_evidence.verify import verify_run

from conftest import KEY


def test_complete_ui_and_terminal_run_verifies(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    assert verify_run(run, KEY) == []


def test_missing_video_is_evidence_incomplete(make_run):
    run = make_run({"B0-001": ("ui", "PASS")}, drop=("B0-001", "video"))
    errs = verify_run(run, KEY)
    assert any("B0-001" in e and "video" in e for e in errs)


def test_hash_mismatch_detected(make_run):
    run = make_run({"B0-001": ("ui", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    (run / m["artifacts"][0]["relpath"]).write_bytes(b"tampered")
    errs = verify_run(run, KEY)
    assert any("sha256 mismatch" in e or "size mismatch" in e for e in errs)


def test_forged_pass_metadata_breaks_signature(make_run):
    run = make_run({"B0-001": ("ui", "FAIL")})
    m = json.loads((run / "manifest.json").read_text())
    m["results"][0]["status"] = "PASS"  # agent edits FAIL -> PASS without the verifier key
    (run / "manifest.json").write_text(json.dumps(m))
    assert any("signature" in e for e in verify_run(run, KEY))


def test_unsigned_manifest_rejected(make_run):
    run = make_run({"B0-001": ("ui", "PASS")}, sign=False)
    assert any("signature" in e for e in verify_run(run, KEY))


def test_path_traversal_rejected(make_run):
    run = make_run({"B0-004": ("terminal", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    m["artifacts"][0]["relpath"] = "../../etc/passwd"
    m["signature_ref"] = mf.sign(m, KEY)
    (run / "manifest.json").write_text(json.dumps(m))
    assert any("relpath" in e or "schema" in e for e in verify_run(run, KEY))


def test_symlink_artifact_rejected(make_run, tmp_path):
    run = make_run({"B0-004": ("terminal", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    p = run / m["artifacts"][0]["relpath"]
    outside = tmp_path / "outside.json"
    outside.write_bytes(p.read_bytes())
    p.unlink()
    p.symlink_to(outside)
    assert any("symlink" in e for e in verify_run(run, KEY))


def test_empty_or_undecodable_video_rejected(make_run):
    run = make_run({"B0-001": ("ui", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    vid = next(a for a in m["artifacts"] if a["type"] == "video")
    (run / vid["relpath"]).write_bytes(b"not a video")
    vid["bytes"] = len(b"not a video")
    import hashlib
    vid["sha256"] = hashlib.sha256(b"not a video").hexdigest()
    m["signature_ref"] = mf.sign(m, KEY)
    (run / "manifest.json").write_text(json.dumps(m))
    assert any("decod" in e for e in verify_run(run, KEY))


def test_result_referencing_unknown_evidence_rejected(make_run):
    run = make_run({"B0-004": ("terminal", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    m["results"][0]["evidence_ids"].append("ghost")
    m["signature_ref"] = mf.sign(m, KEY)
    (run / "manifest.json").write_text(json.dumps(m))
    assert any("ghost" in e for e in verify_run(run, KEY))
