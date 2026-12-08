"""Make a new Reddit refresh token for the offline tools and save it in ~/.config/praw.ini. Run it in your own terminal:

  tools/.venv/bin/python -I tools/make_token.py [--redirect-uri http://localhost:8080]

praw.ini must have client_id and client_secret of the Reddit app in [DEFAULT]. --redirect-uri must equal the "redirect uri" of
that app (https://www.reddit.com/prefs/apps) exactly. The tool prints a Reddit address. Open it in a browser that is logged in
as u/AnimewallpaperBot and allow the access. The browser then goes to the redirect uri; an error page there is normal. Copy the
whole address of that page into the terminal.

The tool checks the account and the scopes, and then replaces only refresh_token in praw.ini (its comments are lost) and makes
the file readable only for you. It never prints the token or the secret. Other refresh tokens stay as they are.
"""

import argparse
import configparser
import os
import secrets
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python -I does not add the folder of the script
from capture_fixtures import BOT

SCOPES = ["identity", "read", "history", "modmail", "wikiread"]
INI = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "praw.ini"  # where PRAW looks


def code_of(address, state):
    query = {key: values[0] for key, values in parse_qs(urlsplit(address.strip()).query).items()}
    if not query:
        raise SystemExit("error: copy the whole address of the page, with everything after the question mark")
    if query.get("state") != state:
        raise SystemExit("error: the state is wrong: the address is from another run. Run the tool again and use the new address.")
    if "code" not in query:
        raise SystemExit(f"error: Reddit gave no code: {query.get('error')}")
    return query["code"]


def save(ini, token):
    config = configparser.ConfigParser(interpolation=None)
    config.read(ini)
    config["DEFAULT"]["refresh_token"] = token
    fd, temp = tempfile.mkstemp(dir=ini.parent)  # mode 600
    with os.fdopen(fd, "w") as file:
        config.write(file)
    os.replace(temp, ini)


def connect_reddit(redirect_uri):
    import praw  # late, so that --help needs no praw

    return praw.Reddit(user_agent="script:awb3-make-token:v1 (by u/AnimewallpaperBot)", redirect_uri=redirect_uri, check_for_updates=False)


def main(argv=None, connect=connect_reddit, ask=input, ini=INI, state=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--redirect-uri", default="http://localhost:8080", help="the redirect uri of the Reddit app, exactly as Reddit shows it")
    args = ap.parse_args(argv)
    state = state or secrets.token_urlsafe(16)
    reddit = connect(args.redirect_uri)
    print(f"1. Open this address in a browser that is logged in as u/{BOT}, and allow the access:\n\n{reddit.auth.url(scopes=SCOPES, state=state)}\n")
    print("2. The browser then shows another page (an error page is normal). Copy the whole address of that page.")
    token = reddit.auth.authorize(code_of(ask("Address: "), state))
    if not token:
        raise SystemExit("error: Reddit gave no refresh token")
    user = str(reddit.user.me())
    if user != BOT:
        raise SystemExit(f"error: the browser is logged in as u/{user}, not as u/{BOT}. Nothing was saved.")
    if missing := set(SCOPES) - set(reddit.auth.scopes()):
        raise SystemExit(f"error: the token has no scope {', '.join(sorted(missing))}. Nothing was saved.")
    save(ini, token)
    print(f"OK: u/{user}, scopes {', '.join(SCOPES)}. The new token is in {ini}.")


if __name__ == "__main__":
    main()
