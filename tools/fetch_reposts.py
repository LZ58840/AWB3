"""Download an image pair for each repost removal of the subreddits, for S9. Run it before Jan 12, 2027 (it needs the Data API).

  fetch_reposts.py [--sub Animewallpaper --sub AnimePhoneWallpapers] [--dir test/fixtures/private]

Then run `npx tsx tools/organize_pairs.ts`: it makes the simulated images and the list that tools/calibrate.ts reads.

Where the posts come from (Reddit gives at most about 1,000 items for each listing):
  the label files that capture_fixtures.py wrote (legacy-repost-labels-*.json in --dir);
  the comments of u/AnimewallpaperBot with a repost section (scope history; without that scope this source is left out);
  the removed posts of each subreddit (r/<sub>/about/spam).
A post counts when the legacy bot named a match in its comment, or when a mod removed it as a repost: the removal reason has
the word "repost" or, if there is no removal reason, the mod note or a distinguished comment of a mod has it. The older post is
then the first other Reddit post that the note or the comment links to.

What it writes: <dir>/pairs/case-repost-<post>-<image number>-<older post>/ with 1.<ext> (the older image), 2.<ext> (the new
image), manifest.json (as fetch_pairs.py) and label.json: {"kind", "subreddit", "evidence": "bot" | "mod", "age", "pairs":
[[new file, older file]]}. The kind:
  kept       both images exist and the post is still removed
  reversed   both images exist and a mod approved the post: not a repost
  simulated  one image exists and the post is still removed: organize_pairs.ts makes the other one, simulated.jpg, from it
It saves nothing when the author deleted the new post, when both images are gone, when one image is gone and a mod approved the
post, or when nobody removed or approved it. The image of an older post that its author deleted counts as gone.
"kept" is not proof of a repost (S9, 2026-11-14: 3 of 3 were not the same image): look at each pair before you use the numbers.

A run takes about 1 second for each post. After an error, run it again: it keeps the cases that it has. The exit status is 1
when a post or an image could not be read (HTTP 404 and 410 mean gone; every other error is a failure and saves nothing). An
image on a host that is not in HOSTS is not read, and its pair is left out. The images are the work of real users: the tool refuses to
write unless git ignores <dir>/pairs. Do not commit or upload them.

Reddit credentials: as capture_fixtures.py (PRAW reads ~/.config/praw.ini or environment variables; this tool stores none). The
account must moderate each subreddit. Scopes: read, and history for the second source.
"""

import argparse
import hashlib
import json
import re
import sys
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python -I does not add the folder of the script
import fetch_pairs
from capture_fixtures import BOT, RULES, git_ignores, repost_labels, sub_name

HOSTS = {"i.redd.it", "preview.redd.it", "i.imgur.com", "imgur.com", "i.ibb.co", "ibb.co"}  # the URLs come from users
REPOST = re.compile(r"\bre-?post", re.IGNORECASE)
URL = re.compile(r"https?://[^\s)\]>]+")
GONE = re.compile(r"HTTP (404|410)\b|removed from its host|the post has no image")  # S9, 2026-11-14: i.redd.it gives 404 for a lost image
FAILED = "FAILED (see the lines above; run again)"


class OtherHost(Exception):
    pass


def mod_repost(pid, post):
    """(older post ID or None,) when a mod removed the post as a repost, else None."""
    by = post["bannedBy"]
    if not isinstance(by, str) or by in (BOT, "AutoModerator"):
        return None
    said = [post["note"] or ""] + [c["body"] for c in post["comments"] if c["distinguished"] and c["author"] not in (BOT, "AutoModerator")]
    if not REPOST.search(post["reason"] or " ".join(said)):  # a comment can quote all the rules, so the reason wins
        return None
    linked = (fetch_pairs.post_id(url) for text in said for url in URL.findall(text))
    return (next((other for other in linked if other and other != pid), None),)


def deleted(post):
    return post is None or post["removedByCategory"] in ("deleted", "author") or post["author"] is None


def matches(pid, post):
    """The repost matches of a post: the records of capture_fixtures.repost_labels. A URL of None: the first image of that post."""
    found = repost_labels(post["subreddit"], pid, post["createdUtc"], post, BOT)
    if found:
        return [{**m, "evidence": "bot"} for m in found]
    by_mod = mod_repost(pid, post)
    return [] if by_mod is None else [{"imageIndex": 1, "imageUrl": None, "matchedPostId": by_mod[0], "matchedImageUrl": None, "age": None, "outcome": "kept", "evidence": "mod"}]


def download(io, pid, post, url):
    """(image URL, bytes, extension), or None when the image is gone. Every other error is raised: a pair must not become a
    simulated one because a host was busy or blocked the tool."""

    def get(target):
        if urlsplit(target).hostname not in HOSTS:
            raise OtherHost(target)
        return io.get(re.sub(r"^http:", "https:", target))

    if pid is None or deleted(post) or (url is None and post.get("is_gallery") and not post["gallery_data"]):
        return None
    try:
        return fetch_pairs.image(get, url or fetch_pairs.first_reddit_image(post))
    except ValueError as error:
        if GONE.search(str(error)):
            return None
        raise


def save(folder, label, sides):
    """sides: [(number, post ID, image)]. label.json comes last: it marks a complete case."""
    folder.mkdir(parents=True, exist_ok=True)
    manifest = []
    for n, pid, (url, body, ext) in sides:
        (folder / f"{n}.{ext}").write_bytes(body)
        manifest.append({"file": f"{n}.{ext}", "source": f"https://redd.it/{pid}", "image": url, "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()})
    (folder / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    files = [m["file"] for m in manifest]
    pair = [files[1], files[0]] if len(files) == 2 else ["simulated.jpg", files[0]]
    (folder / "label.json").write_text(json.dumps({**label, "pairs": [pair]}, indent=2) + "\n")


def harvest(io, ids, out, subs):
    """Write the cases of the posts. Returns the number of posts or matches for each result."""
    results, posts = Counter(), {}
    simulated = set()  # the images that already have a simulated pair: a gallery can match many posts
    for file in out.glob("*/label.json"):
        try:
            if json.loads(file.read_text())["kind"] == "simulated":
                simulated.update(m.get("image") for m in json.loads((file.parent / "manifest.json").read_text()))
        except (OSError, ValueError, KeyError) as error:
            print(f"{file.parent.name}: cannot read the case: {error}", file=sys.stderr)

    def read(pid):
        if pid not in posts:
            posts[pid] = io.post(pid)
        return posts[pid]

    def one(pid, post, match):
        old_id = match["matchedPostId"]
        folder = out / f"case-repost-{pid}-{match['imageIndex']}-{old_id or 'none'}"
        if (folder / "label.json").exists():
            return "already saved"
        if match["outcome"] == "unknown":
            return "no decision of a mod"
        old = download(io, old_id, read(old_id) if old_id else None, match["matchedImageUrl"])
        new = download(io, pid, post, match["imageUrl"])
        sides = [(n, i, image) for n, i, image in ((1, old_id, old), (2, pid, new)) if image]
        kind = match["outcome"] if len(sides) == 2 else "simulated"
        if not sides:
            return "both images gone"
        if kind == "simulated":
            if match["outcome"] != "kept":
                return "one image gone, approved by a mod"
            if sides[0][2][0] in simulated:
                return "image already simulated"
            simulated.add(sides[0][2][0])
        save(folder, {"kind": kind, "subreddit": post["subreddit"], "evidence": match["evidence"], "age": match["age"]}, sides)
        return kind

    for done, pid in enumerate(ids, 1):
        if done % 100 == 0:
            print(f"{done} of {len(ids)} posts read", file=sys.stderr)
        try:
            post = read(pid)
            found = [] if post is None else matches(pid, post)
            results["(posts with a removal reason or a mod note)"] += bool(post and (post["reason"] or post["note"]))  # 0: this account does not see them
        except Exception as error:  # noqa: BLE001 - one bad post must not stop a long run; the next run tries it again
            results[FAILED] += 1
            print(f"{pid}: {type(error).__name__}: {error}", file=sys.stderr)
            continue
        if post and post["subreddit"].lower() not in subs:
            results["in another subreddit"] += 1
        elif not found:
            results["not a repost removal"] += 1
        elif deleted(post):
            results["deleted by its author"] += 1
        else:
            for match in found:
                try:
                    results[one(pid, post, match)] += 1
                except OtherHost as error:
                    results["image on another host"] += 1
                    print(f"{pid} image {match['imageIndex']}: not read, another host: {error}", file=sys.stderr)
                except Exception as error:  # noqa: BLE001 - as above, for one image
                    results[FAILED] += 1
                    print(f"{pid} image {match['imageIndex']}: {type(error).__name__}: {error}", file=sys.stderr)
    return results


def real_io():
    import praw  # late, so that --help needs no praw
    from prawcore.exceptions import Forbidden, InsufficientScope, NotFound

    reddit = praw.Reddit(user_agent="script:awb3-fetch-reposts:v1 (by u/AnimewallpaperBot)", check_for_updates=False)

    def post(pid):
        try:
            p = reddit.submission(pid)
            p.comments.replace_more(limit=0)
            return {
                "author": p.author.name if p.author else None, "createdUtc": int(p.created_utc), "subreddit": p.subreddit.display_name,
                "bannedBy": p.banned_by, "approvedBy": p.approved_by, "removedByCategory": p.removed_by_category,
                "reason": getattr(p, "mod_reason_title", None), "note": getattr(p, "mod_note", None),
                "comments": [{"author": c.author.name if c.author else None, "body": c.body, "removed": bool(c.banned_by), "distinguished": c.distinguished == "moderator"} for c in p.comments],
                "is_gallery": getattr(p, "is_gallery", False), "gallery_data": getattr(p, "gallery_data", None),
                "media_metadata": getattr(p, "media_metadata", None), "selftext": p.selftext, "url": p.url,
            }
        except NotFound:
            return None

    def bot_comments():
        try:
            return [(c.link_id.removeprefix("t3_"), c.subreddit.display_name, c.body) for c in reddit.redditor(BOT).comments.new(limit=None)]
        except (Forbidden, InsufficientScope) as error:
            print(f"left out: the comments of u/{BOT} ({type(error).__name__}: the token has no history scope)", file=sys.stderr)
            return []

    def removed(sub):
        return [p.id for p in reddit.subreddit(sub).mod.spam(only="submissions", limit=None)]

    return argparse.Namespace(get=fetch_pairs.real_io().get, post=post, bot_comments=bot_comments, removed=removed)


def main(argv=None, io=None, ignored=git_ignores):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sub", action="append", type=sub_name, help="subreddit name; repeat it for more (default: both subreddits)")
    ap.add_argument("--dir", type=Path, default=Path(__file__).resolve().parents[1] / "test" / "fixtures" / "private")
    args = ap.parse_args(argv)
    subs = args.sub or ["Animewallpaper", "AnimePhoneWallpapers"]
    out = args.dir / "pairs"
    if not ignored(out / "label.json"):
        raise SystemExit(f"error: git does not ignore {out}, so the images could be committed. Nothing was downloaded.")
    io = io or real_io()
    sources = {
        "label files": [r["postId"] for file in sorted(args.dir.glob("legacy-repost-labels-*.json")) for r in json.loads(file.read_text())],
        "bot comments": [pid for pid, sub, body in io.bot_comments() if sub.lower() in map(str.lower, subs) and RULES["repost"] in body],
        **{f"removed in r/{sub}": io.removed(sub) for sub in subs},
    }
    for name, ids in sources.items():
        print(f"{name}: {len(set(ids))} posts")
    results = harvest(io, list(dict.fromkeys(pid for ids in sources.values() for pid in ids)), out, {sub.lower() for sub in subs})
    for name, n in sorted(results.items()):
        print(f"{n:5} {name}")
    return 1 if results[FAILED] else 0


if __name__ == "__main__":
    raise SystemExit(main())
