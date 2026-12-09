// The 3.1 additions to devvit.json (plan 5.6, 5.7), for the tests of the repost flows. The root devvit.json is the 3.0 manifest and stays so: 3.0.2 is
// published from the same tree and must have no repost settings and no onPostDelete trigger; its `http` has i.redd.it only. `manifest31` is a copy of it with the additions;
// the simulator takes it as `createSim(app, fx, { manifest: manifest31 })`, and nothing changes the object that devvit.json gives.
// The 3.1 publish moves these entries into devvit.json (and `preview.redd.it` into `http`, which the simulator does not read) and deletes this file.
import devvit from '../../devvit.json';
import type { DevvitJson } from './sim';

export const REPOST_TRIGGERS = { onPostDelete: '/internal/triggers/post-delete' };

export const REPOST_HTTP = { enable: true, domains: ['i.redd.it', 'preview.redd.it'] };

const numberSetting = (label: string, helpText: string, defaultValue: number, name: string) => ({
  [name]: { type: 'number', label, helpText, defaultValue, validationEndpoint: `/internal/settings/validate/${name}` },
});

export const REPOST_SETTINGS = {
  repostMode: {
    type: 'select',
    label: 'Repost check',
    helpText: 'Off: AWB does not check reposts.\nDry run: AWB writes what it would do to its audit log and takes no action.\nEnforce: AWB reports a repost, or removes it when you turn off "Report reposts only".',
    options: [
      { label: 'Off', value: 'off' },
      { label: 'Dry run', value: 'dry-run' },
      { label: 'Enforce', value: 'enforce' },
    ],
    defaultValue: 'off',
  },
  repostReportOnly: {
    type: 'boolean',
    label: 'Report reposts only',
    helpText: 'On: AWB reports a repost and never removes it. Off: AWB removes a repost that reaches the removal limit, and reports the others.',
    defaultValue: true,
  },
  ...numberSetting('History length (months)', 'AWB compares a new image with the images of this many months, from 1 to 8.', 6, 'repostMonths'),
  ...numberSetting('Repost report limit (similarity %)', 'AWB reports an image that is at least this similar to an earlier image, from 85 to 100. 94 allows a changed block of 3 tiles of 64.', 94, 'repostReportAt'),
  ...numberSetting('Repost removal limit (similarity %)', 'AWB removes an image that is at least this similar, when "Report reposts only" is off, from 90 to 100. 98 allows a changed block of 1 tile of 64.', 98, 'repostRemoveAt'),
  ...numberSetting('Hash distance limit (advanced)', 'The largest difference of the image hashes that AWB compares further, from 10 to 30.', 22, 'repostGate'),
  ...numberSetting('Correlation limit (advanced)', 'The smallest correlation of the aligned images, from 0.5 to 0.99.', 0.8, 'repostNcc'),
  ...numberSetting('Matching tiles (advanced, %)', 'The smallest share of tiles that must match, from 70 to 100.', 85, 'repostMinTiles'),
};

const copy = structuredClone(devvit) as DevvitJson;
export const manifest31: DevvitJson = {
  ...copy,
  triggers: { ...copy.triggers, ...REPOST_TRIGGERS },
  settings: { ...copy.settings, subreddit: { ...copy.settings.subreddit, ...REPOST_SETTINGS } },
};
