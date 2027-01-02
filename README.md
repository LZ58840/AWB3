![](https://raw.githubusercontent.com/LZ58840/AnimewallpaperBot/main/banner.png)
# AnimewallpaperBot v3.1.0
A specialized moderation app for /r/Animewallpaper and /r/AnimePhoneWallpapers. It replaces the legacy AnimewallpaperBot (v2.7.0) and runs on the Reddit Developer Platform (Devvit) as `animewallpaperbotv3`.

- [Terms of Use](https://www.reddit.com/r/Animewallpaper/wiki/awb-terms)
- [Privacy Policy](https://www.reddit.com/r/Animewallpaper/wiki/awb-privacy)

AWB3 fetches only from `i.redd.it` and `preview.redd.it`, the image hosts of Reddit. See [Fetch Domains](#fetch-domains).

## Features
- Flair Rules (`flairRules`)
- Mismatched Resolution Detection (`resolutionMismatch`)
- Resolution Thresholds (`resolutionBad`)
- Aspect Ratio Thresholds (`aspectRatio`)
- Rate Limiting (`rateLimit`)
- Source Comment Detection (`sourceComment`)
- Repost Detection (`repostMode`)

A moderator turns on each rule in the install settings. All rules are off by default.

| Rule | What AWB3 does |
|---|---|
| Flair Rules | For a flair with a list of orientations, removes a post that has an image of a different orientation. A post with a `skip` flair is not checked. |
| Mismatched Resolution | Removes a post when the title has a size tag, for example [1920x1080], and an image has a size that no tag lists. If a small typo in the tag is the only problem, AWB3 reports the post and does not remove it. |
| Resolution Thresholds | Removes a post when an image is smaller than the minimum size for its orientation. |
| Aspect Ratio Thresholds | Removes a post when an image is too tall or too wide for its orientation. AWB3 does not check square images. |
| Rate Limiting | Removes a post when its author already made the allowed number of posts in the time window. |
| Source Comment | Removes a post when its author wrote no top-level comment before the deadline. |
| Repost Detection | Reports a post when an image looks like an image of an earlier post. It can also remove the post. See [Repost Check](#repost-check). |

When AWB3 removes a post, it:
1. writes a comment that gives the reasons;
2. marks the comment as a moderator comment and pins it;
3. locks the post;
4. removes the post. It does not mark the post as spam.

The comment text follows the templates of the legacy bot. This is the comment for one image that is too small:

```markdown
Thank you for contributing to r/Animewallpaper! Unfortunately, your submission was removed for the following reason:

- **Bad resolution.**

	- Horizontal images must be at least **1920x1080**.

		- [Image #1 (1600x1200)](https://i.redd.it/abc123.png) is too small.

*I am a bot, and this action was performed automatically. Please [contact the moderators of this subreddit](https://reddit.com/message/compose/?to=/r/Animewallpaper) if you have any questions or concerns.*
```

Notes on the checks:
- AWB3 checks only images that Reddit hosts, in PNG or JPEG format. For a crosspost, it checks the images of the original post.
- If Reddit did not finish an image, or gives no size for it, AWB3 waits. After about 16 minutes, it checks the post with the images that are ready.
- If a post breaks no rule but AWB3 cannot check an image, it leaves the post up and reports it. This occurs when the post links to another host (any link, also to a video), or when Reddit gives no size for the image. The report gives the reason, for example `AWB could not check image #1: it is on imgur.com`. AWB3 does not report a text post, or a file on Reddit whose name is that of a video, a GIF, or a WebP file.
- The rate limit rule and the source comment rule apply to every post, with or without an image.
- AWB3 checks a post that AutoModerator holds for review.
- AWB3 does not ban users.

AWB3 does not check these posts:
- a post that a moderator approved;
- a post that a moderator or Reddit removed;
- a post that its author deleted, and a post of a deleted account;
- a post of the app account;
- a post of an exempt author;
- a post with a `skip` flair.

## Repost Check
The repost check compares each new image with the images of earlier posts in the same subreddit. It has its own mode, **Repost check** (`repostMode`), which is **Off** by default.

By default, AWB3 only reports a repost. The report is in the mod queue, with this reason:

```
Possible repost of https://redd.it/1yed4jb (98% similar, 2 more)
```

- The link opens the earlier post that has the most similar image. The percent is rounded down.
- "2 more" means that 2 other images of the new post also match an earlier image. **AWB: explain** lists each match.
- A report writes no comment and no lock. The post stays up.

When **Report reposts only** is off, AWB3 removes a post that reaches the removal limit, with a comment as for the other rules. It reports the others.

What to know before you turn it on:
- AWB3 knows only the images that were posted while the check was in Dry run or Enforce. In the first months, it finds only the reposts of those images.
- AWB3 checks one image each minute. A gallery of 20 images takes about 20 minutes.
- AWB3 also stores the hashes and thumbnails of some posts that it does not check: an approved post, a post with a `skip` flair, and a post of an exempt author. It does not report or remove them as reposts. It stores nothing of a post that is already removed or deleted.
- AWB3 does not use a match with a post that is removed or deleted now.
- AWB3 reads the small image that Reddit makes for the first image of a post. For the other images of a gallery it reads the original. It skips an original over 16 megapixels or 20 MiB.

How good it is, measured with image pairs from the two subreddits at the default limits:
- It found 21 of 24 real reposts.
- It flagged 3 of 98 pairs that are not reposts.
- It flagged none of 33,024 pairs of unrelated images. This does not prove that it never happens. Up to about 1.6% of posts is still possible in a collection of that size (183 images), and the live collection is about 6 times larger.
- It finds a flipped image, a quarter turn, a half turn, and a crop of up to 5% on each side. It does not reliably find a crop of 10% or more on each side, or a tilted image.
- A recolor, another background, or a new layout of the same art is not a repost by the rules of these subreddits. AWB3 can still report one. A moderator decides.

## Quick Start Guide
1. Open the [app directory](https://developers.reddit.com/apps). Select `animewallpaperbotv3`.
2. Select **Install**. Select your subreddit. You must be a moderator of it.
3. Open the install settings of the app. The **Mode** is **Off**. In this mode AWB3 does nothing.
4. Turn on the rules that you want. Set their values. See [Settings](#settings).
5. Set **Mode** to **Dry run**. AWB3 checks new posts and takes no action.
6. Wait for new posts. Select **AWB: status** in the three-dot menu of the subreddit. Read the decisions and the rules.
7. Select **AWB: explain** in the three-dot menu of a post. Read why AWB3 acted or did not act.
8. If the legacy bot runs next to AWB3, select **AWB: shadow report**. Compare the decisions of the two bots.
9. When the decisions are right, set **Mode** to **Enforce**.
10. For the repost check, set **Repost check** to **Dry run**. When **AWB: status** and **AWB: explain** look right, set it to **Enforce**.

A higher mode applies only to posts that AWB3 sees for the first time after the change. A lower mode applies to all posts at once. See [Modes](#modes).

## Settings
Moderators edit these install settings. The install settings page rejects a value that is not valid. AWB3 reads the settings every minute.

| Label (key) | Default | Value |
|---|---|---|
| Mode (`mode`) | Off | Off, Dry run, or Enforce. |
| Exempt authors (`exceptAuthors`) | empty | User names, separated by commas, without `u/`. AWB3 does not start a check for posts of these authors. A source check that is already in the queue still runs. The match is exact. |
| Flair rules (`flairRules`) | empty | One rule on each line: `Flair: value`. The value is `skip`, or a list of `horizontal`, `vertical`, and `square` that the flair allows. A flair that is not in the list gets no flair check. |
| Check the size tags in the title (`resolutionMismatch`) | off | On or off. |
| Typo limit in size tags (edits) (`resolutionTypoEdits`) | 1 | A whole number from 0 to 2: the edits that a small typo can have in the width, and in the height. One edit is a digit changed, added, missing, or swapped with its neighbor. A real size can also be a small typo of another one: 1280 for 1080 with 1, and 1080 for 1920 with 2. |
| Accept swapped width and height (`resolutionAcceptSwapped`) | on | On: a size tag with the exact width and height swapped is a small typo. |
| Check the minimum size (`resolutionBad`) | off | On or off. Set at least one minimum size. |
| Minimum size of horizontal images (`minHorizontal`) | empty | Width x height, for example `1920x1080`. Empty means no minimum. |
| Minimum size of vertical images (`minVertical`) | empty | The same format, for example `900x1600`. |
| Minimum size of square images (`minSquare`) | empty | The same format, for example `1000x1000`. |
| Check the aspect ratio (`aspectRatio`) | off | On or off. Set at least one limit. |
| Aspect ratio limits of horizontal images (`aspectHorizontal`) | empty | `A:B to C:D`. A:B is the smallest ratio of width to height. C:D is the largest. Write `none` for no limit on one side, for example `16:10 to none`. |
| Aspect ratio limits of vertical images (`aspectVertical`) | empty | The same format, for example `9:21 to 10:16`. |
| Limit the posts of each author (`rateLimit`) | off | On or off. |
| Rate limit window (hours) (`rateLimitHours`) | 24 | A whole number from 1 to 720. |
| Posts allowed in the window (`rateLimitPosts`) | 4 | A whole number from 1 to 1000. AWB3 removes the next post of the author. |
| Count deleted posts (`rateLimitCountDeleted`) | off | On or off. When on, deleted posts count toward the limit. |
| Require a source comment (`sourceComment`) | off | On or off. |
| Hours to write the source comment (`sourceHours`) | 1 | A number from 0.01 to 696. The hours start at the creation time of the post. |
| Repost check (`repostMode`) | Off | Off, Dry run, or Enforce. **Mode** limits it: see [Modes](#modes). |
| Report reposts only (`repostReportOnly`) | on | On: AWB3 reports a repost and never removes it. Off: AWB3 removes a repost that reaches the removal limit, and reports the others. |
| History length (months) (`repostMonths`) | 6 | A whole number from 1 to 8. AWB3 compares a new image with the images of this many months. |
| Repost report limit (similarity %) (`repostReportAt`) | 94 | A number from 85 to 100. 94 allows a changed block of 3 tiles of 64. |
| Repost removal limit (similarity %) (`repostRemoveAt`) | 98 | A number from 90 to 100, not below the report limit. 98 allows a changed block of 1 tile of 64. |
| Hash distance limit (advanced) (`repostGate`) | 22 | A number from 10 to 30. The largest difference of the image hashes that AWB3 compares further. |
| Correlation limit (advanced) (`repostNcc`) | 0.8 | A number from 0.5 to 0.99. The smallest correlation of the two images. |
| Matching tiles (advanced, %) (`repostMinTiles`) | 85 | A number from 70 to 100. The smallest share of the image that must match. |

- A rule with a switch is on only when the switch is on and its values are complete. If not, AWB3 keeps that rule off and sends the alert `config`.
- If **Exempt authors** or **Flair rules** has an error, AWB3 sets the mode to Off. A lost exemption must not cause a removal.

## Modes
- `off` - AWB3 does not check, comment, pin, lock, remove, or report. It writes no audit entry and no rate-limit record for a post. It keeps a status record for each post. When an author deletes a post, AWB3 still deletes its image data. Errors still go to the log. The alerts still work.
- `dry-run` - AWB3 checks each post and writes the result to its audit log. The result is "would remove", "would report", or "no action". AWB3 does not comment, pin, lock, remove, or report.
- `enforce` - AWB3 comments, pins, locks, and removes a post that breaks a rule. For a small typo in a size tag, an image that it cannot check, or a repost, AWB3 only reports the post. A report has no comment.

The repost check has its own mode with the same three values. The lower of the two modes applies: with **Mode** on Dry run, the repost check takes no action. When the repost check is off, AWB3 fetches no image for it and stores no new image data.

Each post has one mode for the rules, and one for the repost check. Each is the lower of two modes: the mode at the first look of AWB3 at the post, and the current mode. The order, from lowest to highest, is Off, Dry run, Enforce.
- A post that AWB3 first saw in Dry run is not removed after you set Enforce.
- A post that AWB3 first saw in Off is not checked later.
- When you set a lower mode, it applies to all posts at once.
- In Dry run, AWB3 checks a post that AnimewallpaperBot removed. In Enforce, AWB3 skips such a post.

## Menu Items
Only moderators see these items.
- `AWB: status` (subreddit menu) - the mode, the time of the last tick, the queue, the errors in a row, and the last error. The p95 time from submit to action (95% of the actions took this time or less). The decisions of today and of the last 7 days (remove, would remove, report, would report, no action), the rules of the removals, and the rules of the reports. These lines do not count the repost check. It has its own lines when it is on in the settings: its mode, its limits, and its results and image problems of the last 7 days.
- `AWB: explain` (post menu) - the status of the post, its first mode, and its creation time. For each check: the action, the rules, the counters, and the steps done. For the repost check: each match with its numbers. If AWB3 has no record of the post, it says so.
- `AWB: shadow report` (subreddit menu) - a form asks for 1 to 7 days (default 7). The report compares AWB3 with the legacy bot: posts compared, agreement, removals that only one bot made, agreement for each rule, and the p95 time.

The shadow report reads the mod log for actions of the user AnimewallpaperBot. It has no legacy actions to compare when the legacy bot does not run. It leaves out a post when a known difference explains the result, for example a repost action of the legacy bot.

## Alerts
AWB3 sends each alert as a mod notification in modmail. The subject has the form `AWB: <reason>`. AWB3 sends at most 1 alert for each reason in 6 hours.
- `config` - a rule is on, but its settings are not valid or not complete. The alert lists them. Correct the listed settings.
- `errors` - AWB3 stopped work on a post after repeated errors. Select **AWB: explain** on the post. Check the post by hand.
- `tick-stalled` - no tick ended in the last 5 minutes, or none ended since the install. AWB3 checks no post. Check new posts by hand.
- `queue-stalled` - the oldest item in the queue is more than 10 minutes late. Select **AWB: status** to see the queue. AWB3 checks posts more slowly than they arrive.
- `audit-mismatch` - the mod log and the audit log do not agree on the removals of the last 24 hours. Compare the post IDs in the alert with the mod log.
- `repost-fetch` - AWB3 could not fetch the images of 3 or more posts in the last hour. It checks no repost while the image host fails. The other rules still work.

If the same alert repeats, contact the author. See [Contact](#contact).

## How It Works
- Permissions: Reddit API (moderator scope), Redis, and HTTP for two domains (see [Fetch Domains](#fetch-domains)). The app account does all actions. No action runs as a user.
- Reddit API: AWB3 reads posts, comments, the list of new posts, the mod queue, and the mod log. It writes comments, pins, locks, removals, reports, and mod notifications.
- `onPostSubmit` - adds the new post to the queue in Redis and writes the rate-limit record of the author, unless the mode is Off.
- `onPostFlairUpdate` - adds a post that is less than 48 hours old and was skipped, or whose later check stopped because of a `skip` flair.
- `onPostDelete` - adds a short job for a post that was deleted or removed, also when the repost check is off. When the author deleted the post, the job deletes its image data.
- `tick` - runs every minute. Checks the posts in the queue, at most 5 in one run.
- `sweep` - runs every 5 minutes. Reads the 100 newest posts and the mod queue. Adds the posts that are less than 48 hours old and that AWB3 did not see.
- `health` - runs every 15 minutes. Sends alerts. Writes one summary of the shadow report each day, when the mode is not Off.

## Fetch Domains
AWB3 fetches from these domains only:

- `i.redd.it` - the image host of Reddit. For some posts, for example NSFW posts with one image, the Reddit API does not give the width and the height of the image. AWB3 then requests the first 1 MiB of the image file of that post to find them. The image rules need them. For the repost check, AWB3 requests the whole image file when it cannot use the small image.
- `preview.redd.it` - the host of the small images that Reddit makes. The repost check requests the image that is 320 pixels wide.

A request holds the image address and no user data. AWB3 does not store the file.

## Data
Each installation has its own storage in Redis. Redis holds no post titles, no post bodies, and no URLs. AWB3 keeps the user ID of an author only in the rate-limit record. AWB3 stores no image file. For the repost check it stores hashes and small gray thumbnails.

| Data | What it holds | How long |
|---|---|---|
| Post record | The status, the first mode, and the creation time of a post. The rules that failed and the action. The ID of the comment that AWB3 wrote. The steps done and the error counts. For the repost check: the IDs of the matched posts and the numbers of each match. | 30 days after the last write |
| Audit log | One entry for each decision, skip, image wait that timed out, and error. An entry has the post ID, the rules, the action, the mode, the reason, the similarity, and the time. One daily summary of the shadow report. | 30 days after the last entry of the day |
| Rate-limit record | The user ID of an author, and the IDs and creation times of the recent posts of the author. | The rate limit window (24 hours by default, 720 hours at most) |
| Image hashes | For each image: short codes that describe how it looks, its size, the post ID, and the creation time of the post. For each post: the week and the number of its images. | `repostMonths` plus up to 3 weeks after the creation of the post. Deleted when the author deletes the post. |
| Thumbnails | For each image: a gray picture with a long side of 128 pixels. | The same as the hash of the image |
| Delete records | The post ID, and one word: the author deleted the post, or it was removed. | 1 day after a removal, `repostMonths` plus 1 month after a delete by the author |
| Queue | The IDs of the posts that wait for a check, and their due times. | Until AWB3 finishes the work |
| Tick lock | One lock value. | 45 seconds |
| App status | The time of the last tick. The error count and the last error. The ID of the app account. The time of the last alert for each reason. The day of the last summary. The history length that the stored hashes follow. | No expiry |
| Install settings | The values that moderators enter. Devvit stores them. | Until moderators change them or uninstall the app |
| App logs | One JSON line for each decision, skip, failed read of an image, delete job, and error: the event, the subreddit, the post ID, the mode, the rules, the action, the similarity, and the duration in milliseconds. An error line has the error text and the stack trace. Devvit stores the logs. | Up to 7 days (see PRIVACY.md) |

## Stop or Roll Back
- Set **Mode** to **Off**. AWB3 reads the settings every minute. Then it makes no new check and no new action. AWB3 finishes a removal that it already started.
- To stop only the repost check, set **Repost check** to **Off**. The stored image data ends by itself.
- To undo a removal, approve the post. AWB3 does not act on an approved post. AWB3 does not delete its comment and does not unlock the post. Delete the comment and unlock the post by hand, if you want.
- To remove the app, uninstall it. Devvit deletes the data and the settings of the installation. You cannot recover them.

## Changes from v2.7.0
- The repost check is new. It works in another way than the legacy one, so the limits of the legacy bot do not fit. A report has its reason in the mod queue. The legacy bot wrote a comment, removed it, and then reported the post.
- AWB3 reads install settings. The legacy bot read the wiki page `awb`. The install settings page rejects a bad value. A rule with a bad setting is off, and AWB3 sends the alert `config`. The legacy bot stopped all moderation without a message.
- AWB3 numbers the images in a comment by their position in the gallery. The legacy bot numbered only the images that failed.
- A post whose only problem is a small typo in the size tag stays up, and AWB3 reports it. The legacy bot removed it. To remove such posts, set the typo limit to 0 and turn off swapped width and height.
- The rate limit counts only the posts that the author made before the post under check. A removed post does not count. The legacy bot also counted later posts and the posts that it removed itself.
- The source check runs once, at the deadline. The removal can come about 2 minutes later. The legacy bot checked every minute until the deadline.
- AWB3 checks only images that Reddit hosts. It reports a post that links to another host. The legacy bot also checked images on other hosts.
- AWB3 checks a skipped post again only when its flair changes in the first 48 hours. The legacy bot checked skipped posts again for 48 hours.

## Development
Requirements: Node.js 22 or later. Run `npm ci` first.
- `npm test` - run all tests (vitest).
- `npm run typecheck` - run `tsc --noEmit`.
- `npm run lint` - run oxlint and the rule "no module state" (`test/lint`). For the Python files, run `tools/.venv/bin/ruff check`.
- `npm run build` - bundle `src/server/index.ts` to `dist/server/index.cjs`.
- `heph run ci //...` - all checks (tests with coverage, typecheck, lint, build, Python), with a cache. A check runs again only when a file that it reads changed. The Python checks need the venv: `python3 -m venv tools/.venv && tools/.venv/bin/pip install -r tools/requirements.txt`. `BUILD` lists all targets.
- `heph run //:playtest -- <test-subreddit>` - typecheck and build, then run the app on a test subreddit with `devvit playtest`. After an edit, run `heph run //:build` in a second terminal. It needs a login (`npx devvit login`). The test subreddit must have fewer than 200 members.

`src/core` has the pure TypeScript for the rules, the settings, and the comment text. It has no Devvit imports. `src/server` has the Devvit parts: triggers, jobs, menus, alerts, and Redis.

## Testing
The tests run against a simulated Reddit in `test/sim`. It simulates posts, comments, the mod log, mod mail, Redis, and the clock. The default tests call no real Reddit API. No test has a manual step.
- A pull request must add a test that fails without the change (CI check `red-first`). To run it before a push: `heph run //:red_first -- --base origin/main`. The label `no-behavior` skips this check.
- CI (`.github/workflows/app.yml`) runs the targets of `heph run ci //...` in parallel jobs and keeps the heph cache between runs. The tests run on Node.js 22 and 24, with 90% coverage of `src/core`. Lint, typecheck, build, the release replay, and the Python checks run once, on Node.js 24. The job `checks` fails when one of these jobs does not pass.

## Contact
Send a modmail to the moderators of [r/Animewallpaper](https://reddit.com/message/compose/?to=/r/Animewallpaper) or [r/AnimePhoneWallpapers](https://reddit.com/message/compose/?to=/r/AnimePhoneWallpapers). The author of AWB3 is the Reddit user u/LZ58840. The terms and the privacy policy are in `TERMS.md` and `PRIVACY.md`.

## Credits
- Profile picture: [source artwork by るびぃ on pixiv](https://www.pixiv.net/en/artworks/33861959)
- Banner: [source image from the Fandom wiki](https://toarumajutsunoindex.fandom.com/wiki/Electron_(NV)_Goggles?file=Goggles.PNG), [source font](https://www.dafont.com/elementalend.font)
