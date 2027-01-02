import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/game-config.js';
import { locales, localizationPack } from '../src/localization-config.js';
import { notificationEvent, notificationMessage, notificationPolicy } from '../src/notification-events.js';

const seed = readFileSync(new URL('../config/dev/localization.json', import.meta.url), 'utf8');
const config = parseConfig('localization', seed, 'dev').data;
const pushPolicy = notificationPolicy.parse(JSON.parse(
  readFileSync(new URL('../config/dev/notifications.json', import.meta.url), 'utf8')));

describe('localization catalog', () => {
  it('ships complete packs for twelve enabled languages and reserves Arabic and Hindi', () => {
    for (const locale of locales) {
      const pack = localizationPack(config, locale);
      expect(Object.keys(pack.strings).filter(key => key.startsWith('star_progress.'))).toHaveLength(10);
      expect(Object.keys(pack.strings).filter(key => /^sticker-album\.set-\d{2}\.name$/.test(key))).toHaveLength(21);
      expect(Object.keys(pack.strings).filter(key => /^sticker-album\.sticker-0[1-6]-0[1-9]\.name$/.test(key))).toHaveLength(54);
      if (locale === 'ar' || locale === 'hi') {
        expect(config.languages[locale].enabled).toBe(false);
        if (locale === 'ar') expect(Object.keys(pack.strings)).toHaveLength(Object.keys(config.entries).length);
        else expect(Object.keys(pack.strings).filter(key =>
          !key.startsWith('star_progress.') && !key.startsWith('sticker-album.')).sort()).toEqual([
          'activity.empty',
          'activity.gift',
          'activity.gift_item',
          'activity.gift_thanks',
          'activity.help',
          'activity.help_thanks',
          'activity.hit_in',
          'activity.hit_out',
          'activity.loading',
          'activity.raid_in',
          'activity.raid_out',
          'activity.retry',
          'activity.shield_in',
          'activity.shield_out',
          'collection.emblem_rewards',
          'collection.per_emblem',
          'time.days',
          'time.hours',
          'time.minutes',
          'time.now',
          'world.costume_reward',
        ]);
      } else {
        expect(config.languages[locale].enabled).toBe(true);
        expect(Object.keys(pack.strings)).toHaveLength(Object.keys(config.entries).length);
      }
    }
  });

  it('allows Arabic activation in DEV only and keeps the English and Hindi guards', () => {
    const document = JSON.parse(seed);
    document.data.languages.ar.enabled = true;
    const enabled = parseConfig('localization', JSON.stringify(document), 'dev').data;
    expect(enabled.languages.ar.enabled).toBe(true);
    expect(localizationPack(enabled, 'ar').font).toBe('noto-sans-arabic-black');
    for (const environment of ['staging', 'prod']) {
      expect(() => parseConfig('localization', JSON.stringify({ ...document, environment }), environment))
        .toThrow(/only in DEV/);
    }
    document.data.languages.hi.enabled = true;
    expect(() => parseConfig('localization', JSON.stringify(document), 'dev')).toThrow(/Hindi remains disabled/);
    document.data.languages.hi.enabled = false;
    document.data.languages.en.enabled = false;
    expect(() => parseConfig('localization', JSON.stringify(document), 'dev')).toThrow(/English is required/);
  });

  it('loads previously published catalogs with Chinese disabled and preserves legacy locale settings', () => {
    const legacy = JSON.parse(seed);
    for (const code of ['zh-Hans', 'zh-Hant']) {
      delete legacy.data.languages[code];
      for (const entry of Object.values(legacy.data.entries) as { copy: Record<string, string> }[]) delete entry.copy[code];
    }
    const data = parseConfig('localization', JSON.stringify(legacy), 'dev').data;
    expect(data.languages['zh-Hans']).toEqual({ enabled: false, font: 'noto-sans-sc-black', fallbacks: ['liberation-sans'] });
    expect(data.languages['zh-Hant']).toEqual({ enabled: false, font: 'noto-sans-tc-black', fallbacks: ['liberation-sans'] });
    expect(data.languages.ko).toEqual(config.languages.ko);
    expect(data.languages.ar).toEqual(config.languages.ar);
    expect(data.languages.hi).toEqual(config.languages.hi);
    expect(localizationPack(data, 'en')).toEqual(localizationPack(config, 'en'));
  });

  it('accepts logical Arabic with ASCII digits and rejects pre-shaped copy', () => {
    expect(config.languages.ar).toEqual({ enabled: false, font: 'noto-sans-arabic-black', fallbacks: ['liberation-sans'] });
    expect(config.entries['camel.greeting']!.copy.ar).toBe('{yalla}\n<color=#A31308>{habibi}</color>');
    for (const copy of ['اليوم ١', '\ufe8e', 'ابدأ\u202e الأمر']) {
      const document = JSON.parse(seed);
      document.data.entries['common.play'].copy.ar = copy;
      expect(() => parseConfig('localization', JSON.stringify(document), 'dev')).toThrow(/logical Arabic/);
    }
  });

  it('updates only the version of the pack being edited', () => {
    const edited = structuredClone(config);
    edited.entries['daily.day']!.copy.fr = 'Jour {day}';
    expect(localizationPack(edited, 'fr').version).not.toBe(localizationPack(config, 'fr').version);
    expect(localizationPack(edited, 'en').version).toBe(localizationPack(config, 'en').version);
  });

  it('rejects malformed markup and variables that differ from English', () => {
    for (const invalid of ['DAY {rank}', '<b>DAY {day}</i>', '<link=example>DAY {day}</link>']) {
      const document = JSON.parse(seed);
      document.data.entries['daily.day'].copy.fr = invalid;
      expect(() => parseConfig('localization', JSON.stringify(document), 'dev')).toThrow();
    }
  });

  it('renders a localized push with the facility name and falls back to the English policy', () => {
    const event = notificationEvent.parse({
      eventId: 'attack-1', eventType: 'ATTACK_HIT', occurredAt: '2026-12-05T10:00:00.000Z',
      actorPlayerId: 'actor', actorDisplayName: 'Sam', recipientPlayerId: 'c805f5e5-c1dc-43f8-a563-882c30fd4ea6',
      payload: { buildingId: 'building-1', buildingName: 'Shelter' },
    });
    expect(notificationMessage(event, pushPolicy, { config, locale: 'ko' })).toEqual({
      title: '마을이 공격받았어요!', body: 'Sam 님이 시설을 파괴했어요: 쉼터!',
    });
    const edited = structuredClone(config);
    delete edited.entries['notification.attack_hit.body']!.copy.ko;
    expect(notificationMessage(event, pushPolicy, { config: edited, locale: 'ko' })).toEqual({
      title: 'Your village was attacked!', body: 'Sam damaged your Shelter!',
    });
  });

  it('uses operations translations only for an active recipient locale', () => {
    const event = notificationEvent.parse({
      eventId: 'operations-1', eventType: 'OPERATIONS', occurredAt: '2026-12-05T10:00:00.000Z',
      actorPlayerId: 'operator', actorDisplayName: 'YallaDrop', recipientPlayerId: 'c805f5e5-c1dc-43f8-a563-882c30fd4ea6',
      payload: { title: 'News', body: 'New event', test: false, translations: { fr: { title: 'Actus', body: 'Nouvel événement' } } },
    });
    expect(notificationMessage(event, pushPolicy, { config, locale: 'fr' })).toEqual({ title: 'Actus', body: 'Nouvel événement' });
    expect(notificationMessage(event, pushPolicy, { config, locale: 'ja' })).toEqual({ title: 'News', body: 'New event' });
  });
});
