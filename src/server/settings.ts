// The install settings (plan 5.6): read them into a Config, and answer the validation routes.
import { settings } from '@devvit/web/server';
import type { SettingsValidationResponse } from '@devvit/web/shared';
import { NUMBER_SETTINGS, parseConfig, validateSetting, type RawSettings } from '../core/config';
import type { Config } from '../core/types';

export async function readConfig() {
  return parseConfig(await settings.getAll<RawSettings>());
}

/** The months of the repost history; the default while the check is off, so that a delete still gets its tombstone. */
export const repostMonths = (config: Config): number => config.repost?.months ?? NUMBER_SETTINGS.repostMonths.def;

/** The answer to Devvit when a mod edits one setting. */
export function validate(name: string, value: unknown): SettingsValidationResponse {
  const error = validateSetting(name, value);
  return error === undefined ? { success: true } : { success: false, error };
}
