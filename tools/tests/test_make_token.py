import configparser
from types import SimpleNamespace

import pytest

from make_token import SCOPES, main

INI = "[DEFAULT]\nclient_id=id1\nclient_secret=100%secret\nrefresh_token=old\n\n[other]\nclient_id=id2\n"


def run(tmp_path, answer="http://localhost:8080/?state=STATE&code=CODE#_", user="AnimewallpaperBot", scopes=SCOPES, token="tok3n"):
    ini = tmp_path / "praw.ini"
    ini.write_text(INI)
    ini.chmod(0o644)
    codes = []
    auth = SimpleNamespace(url=lambda scopes, state: f"https://reddit/{state}", authorize=lambda code: codes.append(code) or token, scopes=lambda: set(scopes))
    reddit = SimpleNamespace(auth=auth, user=SimpleNamespace(me=lambda: user))
    main([], connect=lambda uri: reddit, ask=lambda prompt: answer, ini=ini, state="STATE")
    return ini, codes


def test_it_changes_only_the_token_and_makes_the_file_private(tmp_path, capsys):
    ini, codes = run(tmp_path)
    config = configparser.ConfigParser(interpolation=None)
    config.read(ini)
    assert codes == ["CODE"]
    assert dict(config["DEFAULT"]) == {"client_id": "id1", "client_secret": "100%secret", "refresh_token": "tok3n"}
    assert config["other"]["client_id"] == "id2"
    assert ini.stat().st_mode & 0o777 == 0o600
    assert list(tmp_path.iterdir()) == [ini]
    out = capsys.readouterr().out
    assert "tok3n" not in out and "100%secret" not in out


@pytest.mark.parametrize("change, message", [
    ({"answer": "http://localhost:8080/?state=OTHER&code=CODE"}, "state"),
    ({"answer": "http://localhost:8080/?state=STATE&error=access_denied"}, "access_denied"),
    ({"answer": "CODE"}, "whole address"),
    ({"user": "SomebodyElse"}, "SomebodyElse"),
    ({"scopes": ["read"]}, "history"),
    ({"token": None}, "no refresh token"),
])
def test_it_keeps_the_old_token_when_something_is_wrong(tmp_path, change, message):
    with pytest.raises(SystemExit, match=message):
        run(tmp_path, **change)
    assert (tmp_path / "praw.ini").read_text() == INI
