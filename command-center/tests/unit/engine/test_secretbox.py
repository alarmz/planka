import os

import pytest
from cryptography.exceptions import InvalidTag


def test_authenticated_encryption(tmp_path):  # N7-R3
    from cc_engine.domain import secretbox

    path = tmp_path / "master.key"
    with pytest.raises(ValueError):
        secretbox.load(path)
    path.write_bytes(os.urandom(32))
    path.chmod(0o640)
    assert secretbox.load(path) == path.read_bytes()
    path.chmod(0o604)
    with pytest.raises(ValueError):
        secretbox.load(path)
    path.chmod(0o600)
    key = secretbox.load(path)
    value = os.urandom(48)
    blob = secretbox.seal(key, value)
    assert blob != secretbox.seal(key, value)
    assert secretbox.open_box(key, blob) == value
    with pytest.raises(InvalidTag):
        secretbox.open_box(os.urandom(32), blob)
    with pytest.raises(InvalidTag):
        secretbox.open_box(key, blob[:-1] + bytes([blob[-1] ^ 1]))
