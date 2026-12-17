import { describe, expect, it } from 'vitest';
import {
  extractBotIdentity,
  findTargetMention,
  hasGitHubPrUrl,
  isBotReportMessage,
  isSupportedBotMessage,
  isSupportedMessage,
} from '../src/mentions.js';

describe('findTargetMention', () => {
  it('matches a target user mention', () => {
    expect(findTargetMention('请看 <@U123|Alice>', new Set(['U123']), new Set())).toEqual({ type: 'user', id: 'U123' });
  });

  it('matches a target subteam mention', () => {
    expect(findTargetMention('<!subteam^S123|team> 处理一下', new Set(), new Set(['S123']))).toEqual({ type: 'subteam', id: 'S123' });
  });

  it('ignores non-target mentions', () => {
    expect(findTargetMention('<@U999>', new Set(['U123']), new Set())).toBeUndefined();
  });
});

describe('bot message helpers', () => {
  it('extracts bot and app ids from top-level fields or bot_profile', () => {
    expect(extractBotIdentity({ bot_id: 'B1', app_id: 'A1' })).toEqual({ isBot: true, botId: 'B1', appId: 'A1' });
    expect(extractBotIdentity({ bot_profile: { id: 'B2', app_id: 'A2' } })).toEqual({ isBot: true, botId: 'B2', appId: 'A2' });
    expect(extractBotIdentity({ type: 'message', user: 'U1' })).toEqual({ isBot: false, botId: undefined, appId: undefined });
  });

  it('distinguishes supported human and bot messages while excluding edits/deletes and app_mention for bots', () => {
    const base = { type: 'message', channel: 'C1', ts: '1.0', text: 'hi' };
    expect(isSupportedMessage(base)).toBe(true);
    expect(isSupportedMessage({ ...base, type: 'app_mention' })).toBe(true);
    expect(isSupportedBotMessage(base)).toBe(false);
    expect(isSupportedMessage({ ...base, bot_id: 'B1' })).toBe(false);
    expect(isSupportedMessage({ ...base, app_id: 'A1' })).toBe(false);
    expect(isSupportedBotMessage({ ...base, bot_id: 'B1' })).toBe(true);
    expect(isSupportedBotMessage({ ...base, type: 'app_mention', bot_id: 'B1' })).toBe(false);
    expect(isSupportedBotMessage({ ...base, bot_id: 'B1', subtype: 'bot_message' })).toBe(true);
    expect(isSupportedBotMessage({ ...base, bot_id: 'B1', subtype: 'message_changed' })).toBe(false);
    expect(isSupportedBotMessage({ ...base, bot_id: 'B1', subtype: 'message_deleted' })).toBe(false);
  });

  it('detects GitHub PR URLs and bot report prefixes', () => {
    expect(hasGitHubPrUrl('<https://github.com/MoeGolibrary/Boarding_Desktop/pull/7353|PR>')).toBe(true);
    expect(hasGitHubPrUrl('https://github.com/MoeGolibrary/Boarding_Desktop/pull/7353/files')).toBe(true);
    expect(hasGitHubPrUrl('请看(https://github.com/MoeGolibrary/Boarding_Desktop/pull/7353)，谢谢')).toBe(true);
    expect(hasGitHubPrUrl('Please check https://github.com/MoeGolibrary/Boarding_Desktop/pull/7353.')).toBe(true);
    expect(hasGitHubPrUrl('https://evil.com/?u=https://github.com/MoeGolibrary/Boarding_Desktop/pull/7353')).toBe(false);
    expect(hasGitHubPrUrl('<https://evil.com|https://github.com/MoeGolibrary/Boarding_Desktop/pull/7353>')).toBe(false);
    expect(hasGitHubPrUrl('https://github.com/MoeGolibrary/Boarding_Desktop/issues/7353')).toBe(false);
    expect(isBotReportMessage(':robot_face: PR #7353 已批准')).toBe(true);
    expect(isBotReportMessage('  :robot_face: done')).toBe(true);
    expect(isBotReportMessage('🤖 PR #7353 已批准')).toBe(true);
    expect(isBotReportMessage('<@U1> 🤖 PR #7353 已批准')).toBe(true);
    expect(isBotReportMessage('<@U1>: 🤖 PR #7353 已批准')).toBe(true);
    expect(isBotReportMessage('<@U1>, :robot_face: done')).toBe(true);
    expect(isBotReportMessage('<@U1> help review https://github.com/a/b/pull/1')).toBe(false);
  });
});
