import json
from types import SimpleNamespace

import pytest

from fetch_reposts import main, mod_repost

PNG = b"\x89PNG\r\n\x1a\n"
SUB = "Animewallpaper"


def bot_comment(*matches):
    lines = "".join(f"\n\n\t- [Image #{n}](https://i.redd.it/{new}.png) matched submission [{old_id}](https://redd.it/{old_id}) (2 months ago, [99.75% certainty](https://i.redd.it/{old}.png))"
                    for n, new, old_id, old in matches)
    return {"author": "AnimewallpaperBot", "body": f"Thank you for contributing to r/{SUB}!\n\n- **Repost detected.**{lines}", "removed": False, "distinguished": True}


def post(image, comments=(), **fields):
    return {"author": "someone", "createdUtc": 1, "subreddit": SUB, "bannedBy": None, "approvedBy": None, "removedByCategory": None, "reason": None, "note": None,
            "comments": list(comments), "selftext": "", "url": f"https://i.redd.it/{image}.png", **fields}


REMOVED = {"bannedBy": "AnimewallpaperBot", "removedByCategory": "moderator"}


def run(tmp_path, posts, images, removed=None, history=(), labels=None, ignored=True):
    """images: the i.redd.it names that still exist (a text: the error of the download). Returns (status, {case: (label, files)}, the URLs read)."""
    read = []

    def get(url):
        read.append(url)
        name = url.removeprefix("https://i.redd.it/").removesuffix(".png")
        if name not in images:
            raise ValueError(f"HTTP 404 for {url}")
        if isinstance(images[name], str):
            raise ValueError(f"{images[name]} for {url}")  # noqa: TRY004 - a text here is the error to raise, not a wrong type
        return url, PNG + name.encode()

    (tmp_path / "pairs").mkdir(exist_ok=True)
    if labels is not None:
        (tmp_path / "legacy-repost-labels-animewallpaper.json").write_text(json.dumps(labels))
    io = SimpleNamespace(get=get, post=posts.get, removed=lambda sub: list(posts if removed is None else removed), bot_comments=lambda: history)
    status = main(["--sub", SUB, "--dir", str(tmp_path)], io=io, ignored=lambda path: ignored)
    cases = {f.parent.name: (json.loads(f.read_text()), sorted(p.name for p in f.parent.iterdir() if p.suffix == ".png")) for f in (tmp_path / "pairs").glob("*/label.json")}
    return status, cases, read


def test_a_removal_of_the_bot_with_both_images_is_a_kept_pair_with_the_older_image_first(tmp_path):
    posts = {"new1": post("n", [bot_comment((1, "n", "old1", "o"))], **REMOVED), "old1": post("o")}
    status, cases, _ = run(tmp_path, posts, {"n": 1, "o": 1}, removed=["new1"])
    assert status == 0
    assert cases == {"case-repost-new1-1-old1": ({"kind": "kept", "subreddit": SUB, "evidence": "bot", "age": "2 months ago", "pairs": [["2.png", "1.png"]]}, ["1.png", "2.png"])}
    folder = tmp_path / "pairs" / "case-repost-new1-1-old1"
    assert (folder / "1.png").read_bytes() == PNG + b"o" and (folder / "2.png").read_bytes() == PNG + b"n"
    manifest = json.loads((folder / "manifest.json").read_text())
    assert [(m["file"], m["source"], m["image"]) for m in manifest] == [("1.png", "https://redd.it/old1", "https://i.redd.it/o.png"), ("2.png", "https://redd.it/new1", "https://i.redd.it/n.png")]


def test_an_approved_post_is_a_reversed_pair_and_is_never_simulated(tmp_path):
    approved = {"approvedBy": "mod"}
    posts = {"new1": post("n", [bot_comment((1, "n", "old1", "o"), (2, "n2", "old1", "gone"))], **approved), "old1": post("o")}
    _, cases, _ = run(tmp_path, posts, {"n": 1, "o": 1, "n2": 1}, removed=[], history=[("new1", SUB, posts["new1"]["comments"][0]["body"])])
    assert {name: label["kind"] for name, (label, _) in cases.items()} == {"case-repost-new1-1-old1": "reversed"}


@pytest.mark.parametrize("images, old, files, candidate", [
    ({"n": 1}, post("o"), ["2.png"], "2.png"),  # the older image is gone
    ({"o": 1}, post("o"), ["1.png"], "1.png"),  # the new image is gone
    ({"n": 1, "o": 1}, post("o", removedByCategory="deleted"), ["2.png"], "2.png"),  # its author deleted the older post: the image is not read
    ({"n": 1, "o": 1}, post("o", author=None), ["2.png"], "2.png"),
])
def test_one_image_left_of_a_kept_removal_gives_a_simulated_pair(tmp_path, images, old, files, candidate):
    posts = {"new1": post("n", [bot_comment((1, "n", "old1", "o"))], **REMOVED), "old1": old}
    _, cases, read = run(tmp_path, posts, images, removed=["new1"])
    label, saved = cases["case-repost-new1-1-old1"]
    assert (label["kind"], label["pairs"], saved) == ("simulated", [["simulated.jpg", candidate]], files)
    assert ("https://i.redd.it/o.png" in read) == (old["author"] is not None and old["removedByCategory"] != "deleted")


def test_one_image_is_simulated_once(tmp_path):
    posts = {"new1": post("n", [bot_comment((1, "n", "old1", "gone1"), (1, "n", "old2", "gone2"))], **REMOVED), "old1": post("x"), "old2": post("y")}
    _, cases, _ = run(tmp_path, posts, {"n": 1}, removed=["new1"])
    assert list(cases) == ["case-repost-new1-1-old1"]
    _, again, _ = run(tmp_path, posts, {"n": 1}, removed=["new1"])
    assert list(again) == ["case-repost-new1-1-old1"]


def test_nothing_is_saved_when_both_images_are_gone_or_the_author_deleted_the_post_or_nobody_decided(tmp_path):
    comment = [bot_comment((1, "n", "old1", "o"))]
    for fields, images in (REMOVED, {}), ({**REMOVED, "removedByCategory": "deleted"}, {"n": 1, "o": 1}), ({**REMOVED, "author": None}, {"n": 1, "o": 1}), ({**REMOVED, "removedByCategory": "author"}, {"n": 1, "o": 1}), ({}, {"n": 1, "o": 1}):
        status, cases, _ = run(tmp_path, {"new1": post("n", comment, **fields), "old1": post("o")}, images, removed=["new1"])
        assert (status, cases) == (0, {})


@pytest.mark.parametrize("error", ["HTTP 503", "HTTP 429", "HTTP 403", "not an image, and no og:image tag"])  # 403 and a page: a host that blocks us
def test_a_host_error_is_not_a_missing_image_and_the_next_run_gets_the_pair(tmp_path, error):
    posts = {"new1": post("n", [bot_comment((1, "n", "old1", "o"))], **REMOVED), "old1": post("o")}
    assert run(tmp_path, posts, {"n": 1, "o": error}, removed=["new1"])[:2] == (1, {})
    status, cases, _ = run(tmp_path, posts, {"n": 1, "o": 1}, removed=["new1"])
    assert status == 0 and cases["case-repost-new1-1-old1"][0]["kind"] == "kept"
    assert run(tmp_path, posts, {}, removed=["new1"])[2] == []  # a saved case is not downloaded again


def test_the_posts_come_from_the_label_files_the_bot_comments_and_the_removed_listing(tmp_path):
    posts = {f"new{i}": post(f"n{i}", [bot_comment((1, f"n{i}", "old1", f"o{i}"))], **REMOVED) for i in (1, 2, 3, 4)} | {"old1": post("o")}
    images = {f"{side}{i}": 1 for side in "no" for i in (1, 2, 3, 4)}
    body = posts["new1"]["comments"][0]["body"]
    history = [("new1", "animewallpaper", body), ("new4", "OtherSub", body), ("new4", SUB, "Thank you for contributing to r/x!\n\n- **Bad resolution.**")]
    _, cases, _ = run(tmp_path, posts, images, removed=["new2"], history=history, labels=[{"postId": "new3"}])
    assert sorted(cases) == ["case-repost-new1-1-old1", "case-repost-new2-1-old1", "case-repost-new3-1-old1"]


def test_an_image_on_an_unknown_host_is_not_read_and_does_not_count_as_gone(tmp_path):
    posts = {"new1": post("n", [{"author": "m", "body": "repost of https://redd.it/old1", "removed": False, "distinguished": True}], bannedBy="m"), "old1": post("o", url="https://evil.example/o.png")}
    status, cases, read = run(tmp_path, posts, {"n": 1}, removed=["new1"])
    assert (status, cases) == (0, {}) and "https://evil.example/o.png" not in read


def test_an_http_link_is_read_with_https(tmp_path):
    posts = {"new1": post("n", [bot_comment((1, "n", "old1", "o"))], **REMOVED), "old1": post("o")}
    posts["new1"]["comments"][0]["body"] = posts["new1"]["comments"][0]["body"].replace("https://i.redd.it/o.png", "http://i.redd.it/o.png")
    _, cases, _ = run(tmp_path, posts, {"n": 1, "o": 1}, removed=["new1"])
    assert cases["case-repost-new1-1-old1"][0]["kind"] == "kept"


def test_a_gallery_without_data_has_no_image(tmp_path):
    posts = {"new1": post("n", bannedBy="m", reason="Repost", is_gallery=True, gallery_data=None, url="https://www.reddit.com/gallery/new1")}
    assert run(tmp_path, posts, {}, removed=["new1"])[:2] == (0, {})


def test_a_post_of_another_subreddit_is_left_out(tmp_path):
    posts = {"new1": post("n", [bot_comment((1, "n", "old1", "o"))], **{**REMOVED, "subreddit": "Other"}), "old1": post("o")}
    assert run(tmp_path, posts, {"n": 1, "o": 1}, removed=[], labels=[{"postId": "new1"}])[1] == {}


def test_a_broken_or_hand_made_case_does_not_stop_the_run(tmp_path):
    for name, label, manifest in ("case-a", "{", "[]"), ("case-b", '{"kind": "simulated"}', '[{"source": "x", "error": "HTTP 404"}]'), ("case-c", '{"kind": "simulated"}', None):
        (tmp_path / "pairs" / name).mkdir(parents=True)
        (tmp_path / "pairs" / name / "label.json").write_text(label)
        if manifest:
            (tmp_path / "pairs" / name / "manifest.json").write_text(manifest)
    posts = {"new1": post("n", [bot_comment((1, "n", "old1", "o"))], **REMOVED), "old1": post("o")}
    with pytest.raises(json.JSONDecodeError):  # the helper of this file reads case-a; the tool itself ended before that
        run(tmp_path, posts, {"n": 1, "o": 1}, removed=["new1"])
    assert (tmp_path / "pairs" / "case-repost-new1-1-old1" / "label.json").exists()


def test_a_removal_of_a_mod_uses_the_post_that_the_mod_names(tmp_path):
    said = {"author": "m", "body": f"Repost: [link](https://www.reddit.com/r/{SUB}/comments/old1/title/)", "removed": False, "distinguished": True}
    posts = {"new1": post("n", [said], bannedBy="m"), "old1": post("o"), "new2": post("n2", bannedBy="m", reason="No reposts")}
    _, cases, _ = run(tmp_path, posts, {"n": 1, "o": 1, "n2": 1}, removed=["new1", "new2"])
    assert {name: (label["kind"], label["evidence"]) for name, (label, _) in cases.items()} == {"case-repost-new1-1-old1": ("kept", "mod"), "case-repost-new2-1-none": ("simulated", "mod")}


def test_mod_repost_believes_the_removal_reason_before_the_comments():
    rules = {"author": "m", "body": "Rule 4: no reposts", "removed": False, "distinguished": True}
    user = {**rules, "distinguished": False}
    assert mod_repost("p", post("n", [rules], bannedBy="m")) == (None,)
    assert mod_repost("p", post("n", [rules], bannedBy="m", reason="Low resolution")) is None
    assert mod_repost("p", post("n", [user], bannedBy="m")) is None
    assert mod_repost("p", post("n", [rules], bannedBy=True)) is None  # the spam filter of Reddit
    assert mod_repost("p", post("n", [rules], bannedBy="AutoModerator")) is None
    assert mod_repost("p", post("n", bannedBy="m", note="repost https://redd.it/p https://redd.it/old9")) == ("old9",)


def test_main_refuses_a_folder_that_git_does_not_ignore(tmp_path):
    with pytest.raises(SystemExit, match="does not ignore"):
        run(tmp_path, {}, {}, ignored=False)
