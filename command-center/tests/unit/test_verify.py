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


def test_missing_manifest(tmp_path):
    assert any("manifest.json missing" in e for e in verify_run(tmp_path, KEY))


def test_invalid_json_manifest(tmp_path):
    (tmp_path / "manifest.json").write_text("{not json")
    assert any("invalid JSON" in e for e in verify_run(tmp_path, KEY))


def _resign(run, m):
    m["signature_ref"] = mf.sign(m, KEY)
    (run / "manifest.json").write_text(json.dumps(m))


def test_missing_file(make_run):
    run = make_run({"B0-004": ("terminal", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    (run / m["artifacts"][0]["relpath"]).unlink()
    assert any("file missing" in e for e in verify_run(run, KEY))


def test_empty_file(make_run):
    import hashlib
    run = make_run({"B0-004": ("terminal", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    a = m["artifacts"][0]
    (run / a["relpath"]).write_bytes(b"")
    a["bytes"], a["sha256"] = 0, hashlib.sha256(b"").hexdigest()
    _resign(run, m)
    assert any("empty file" in e for e in verify_run(run, KEY))


def test_wrong_magic_screenshot(make_run):
    import hashlib
    run = make_run({"B0-001": ("ui", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    a = next(x for x in m["artifacts"] if x["type"] == "final_screenshot")
    (run / a["relpath"]).write_bytes(b"GIF89a....")
    a["bytes"], a["sha256"] = 10, hashlib.sha256(b"GIF89a....").hexdigest()
    _resign(run, m)
    assert any("not decodable as final_screenshot" in e for e in verify_run(run, KEY))


def test_pass_with_zero_assertions(make_run):
    run = make_run({"B0-004": ("terminal", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    m["results"][0]["assertions_count"] = 0
    _resign(run, m)
    assert any("zero assertions" in e for e in verify_run(run, KEY))


def test_symlinked_parent_dir_rejected(make_run, tmp_path):
    import shutil
    run = make_run({"B0-004": ("terminal", "PASS")})
    m = json.loads((run / "manifest.json").read_text())
    case_dir = run / "e2e" / "B0-004"
    elsewhere = tmp_path / "elsewhere"
    shutil.move(str(case_dir), str(elsewhere))
    case_dir.symlink_to(elsewhere)
    errs = verify_run(run, KEY)
    assert any("symlink" in e or "escapes" in e for e in errs), errs
    assert m


def test_explicit_mode_overrides_inference(make_run):
    run = make_run({"B0-004": ("terminal", "PASS")})
    errs = verify_run(run, KEY, {"B0-004": "ui"})
    assert any("missing video" in e for e in errs)
