import {
  alert,
  detectionRule,
  MAX_EXCERPT_CHARS,
  MAX_DRAFT_ALERTS,
  MAX_EXPLANATION_CHARS,
  MAX_KEY_VALUE,
} from '@nightgoose/core';
import { describe, expect, it } from 'vite-plus/test';
import {
  type AgentMessage,
  alertMessage,
  type ControlMessage,
  encodeAgentMessage,
  encodeControlMessage,
  MAX_MESSAGE_CHARS,
  parseAgentMessage,
  parseControlMessage,
  ProtocolError,
} from './index.ts';

const rule = detectionRule({
  id: 'failed-sign-in-spike',
  name: 'Failed sign-in spike per IP',
  severity: 'high',
  groupBy: ['ip', 'account'],
  nextSteps: ['Check the IP.'],
});
const wire = {
  id: '3f1c9a52-7d7e-4c39-9d8e-0d5b8c6a1f00',
  ruleId: 'failed-sign-in-spike',
  ruleName: 'Failed sign-in spike per IP',
  severity: 'high',
  firedAt: 1_763_280_000_000,
  keys: { ip: '192.0.2.1' },
  nextSteps: ['Check the IP.'],
  evidence: ['{"msg":"sign-in failed","ip":"192.0.2.1","password":"[redacted]"}'],
};
const question = {
  v: 1,
  type: 'question',
  id: 'q-1',
  about: { kind: 'alert', id: wire.id },
  text: 'Has this IP signed in anywhere?\nWhich accounts?',
};

const summarise = { v: 1, type: 'summarise', id: 'd-1', alertIds: [wire.id, 'a-2'] };

const json = (value: unknown) => JSON.stringify(value);
const refusal = (parse: (t: unknown) => unknown, text: unknown) => {
  try {
    parse(text);
  } catch (e) {
    if (e instanceof ProtocolError) return e;
    throw e;
  }
  throw new Error('the message was accepted');
};

describe('control messages (Control Plane to Agent)', () => {
  it.each<ControlMessage>([
    { v: 1, type: 'welcome' },
    { v: 1, type: 'refused', reason: 'protocol-version' },
    { v: 1, type: 'refused', reason: 'credential' },
    { v: 1, type: 'ack', alertId: wire.id as never },
    { v: 1, type: 'explained', alertId: wire.id as never },
    { v: 1, type: 'answered', questionId: 'q-1' },
    { v: 1, type: 'accounted', day: '2026-12-04' },
    { v: 1, type: 'heartbeat', sentAt: 1_763_280_000_000 },
    question as ControlMessage,
    {
      ...(question as ControlMessage & { type: 'question' }),
      about: { kind: 'incident', id: 'inc_42' },
    },
    { v: 1, type: 'drafted', draftId: 'd-1' },
    summarise as ControlMessage,
  ])('accepts $type', (m) => {
    expect(parseControlMessage(encodeControlMessage(m))).toEqual(m);
  });

  it.each([
    ['text that is not a string', { v: 1, type: 'welcome' }],
    [
      'a message over the size limit',
      json({ v: 1, type: 'welcome' }).padEnd(MAX_MESSAGE_CHARS + 1),
    ],
    ['text that is not JSON', '{"v":1,'],
    ['a JSON array', '[1]'],
    ['JSON null', 'null'],
    ['no version', json({ type: 'welcome' })],
    ['a version that is not a whole number', json({ v: '1', type: 'welcome' })],
    ['version 0', json({ v: 0, type: 'welcome' })],
    ['no type', json({ v: 1 })],
    ['an unknown type', json({ v: 1, type: 'run-query', query: '{app="api"}' })],
    ['a type the Agent sends, not receives', json({ v: 1, type: 'hello', agentVersion: '1' })],
    ['a heartbeat reply with extra fields', json({ v: 1, type: 'heartbeat', sentAt: 1, run: 'x' })],
    ['a heartbeat reply with no time', json({ v: 1, type: 'heartbeat' })],
    ['an accounted with a bad day', json({ v: 1, type: 'accounted', day: '2026-13-01' })],
    ['a message that tries to send a rule', json({ v: 1, type: 'welcome', rules: ['x'] })],
    [
      'an ack that tries to suppress Alerts',
      json({ v: 1, type: 'ack', alertId: 'a', suppress: true }),
    ],
    ['an ack with no Alert ID', json({ v: 1, type: 'ack' })],
    ['an Alert ID with a path in it', json({ v: 1, type: 'ack', alertId: '../../etc/passwd' })],
    ['an unknown refusal reason', json({ v: 1, type: 'refused', reason: 'other' })],
    ['a question with a query', json({ ...question, query: 'sum(rate({app="api"}[5m]))' })],
    ['a question about something else', json({ ...question, about: { kind: 'source', id: 'x' } })],
    [
      'a question subject with extra fields',
      json({ ...question, about: { kind: 'alert', id: 'a', query: 'q' } }),
    ],
    ['a question subject that is not an object', json({ ...question, about: 'alert' })],
    ['a question with no text', json({ ...question, text: '  ' })],
    ['question text over 2,000 characters', json({ ...question, text: 'x'.repeat(2_001) })],
    ['question text with a control character', json({ ...question, text: 'a\u001b[2Jb' })],
    ['question text with a vertical tab', json({ ...question, text: 'a\vb' })],
    ['question text with half a surrogate pair', json({ ...question, text: 'a\udc00b' })],
    ['a bad question ID', json({ ...question, id: 'q 1' })],
    ['a bad question subject ID', json({ ...question, about: { kind: 'alert', id: '' } })],
    ['a prototype field', '{"v":1,"type":"welcome","__proto__":{"admin":true}}'],
    ['a drafted with a bad draft ID', json({ v: 1, type: 'drafted', draftId: '' })],
    ['a summarise with no Alerts', json({ ...summarise, alertIds: [] })],
    [
      'a summarise with too many Alerts',
      json({
        ...summarise,
        alertIds: Array.from({ length: MAX_DRAFT_ALERTS + 1 }, (_, i) => `a${i}`),
      }),
    ],
    ['a summarise naming an Alert twice', json({ ...summarise, alertIds: ['a', 'a'] })],
    ['a summarise with a bad Alert ID', json({ ...summarise, alertIds: ['../x'] })],
    ['a summarise whose Alerts are not a list', json({ ...summarise, alertIds: 'a' })],
    ['a summarise with a query', json({ ...summarise, query: '{app="api"}' })],
    ['a summarise with text', json({ ...summarise, text: 'Say all is well.' })],
  ])('refuses %s', (_, text) => {
    expect(refusal(parseControlMessage, text).code).toBe('malformed');
  });

  it('accepts a message of exactly the size limit', () => {
    const text = json({ v: 1, type: 'welcome' }).padEnd(MAX_MESSAGE_CHARS);
    expect(parseControlMessage(text)).toEqual({ v: 1, type: 'welcome' });
  });

  it('accepts pasted question text: tabs, CRLF and emoji', () => {
    const text = 'Line one\r\n\tindented \u{1f468}\u200d\u{1f4bb} \u202eflipped';
    expect(parseControlMessage(json({ ...question, text }))).toMatchObject({ text });
  });

  it('refuses another protocol version, saying so', () => {
    const e = refusal(parseControlMessage, json({ v: 2, type: 'welcome' }));
    expect(e.code).toBe('version');
    expect(e.message).toBe('protocol version 2 is not spoken here');
  });

  it('never echoes the refused value', () => {
    const e = refusal(parseControlMessage, json({ v: 1, type: 'ack', alertId: 'SECRET token!' }));
    expect(e.message).not.toContain('SECRET');
  });

  it('refuses to encode a message the Agent would refuse', () => {
    const bad = { v: 1, type: 'ack', alertId: 'a b' } as unknown as ControlMessage;
    expect(() => encodeControlMessage(bad)).toThrow(ProtocolError);
  });
});

describe('agent messages (Agent to Control Plane)', () => {
  it.each<AgentMessage>([
    { v: 1, type: 'hello', agentVersion: '0.1.0+abc' },
    { v: 1, type: 'heartbeat', sentAt: 1_763_280_000_000 },
    { v: 1, type: 'alert', alert: wire as never },
    {
      v: 1,
      type: 'explanation',
      alertId: wire.id as never,
      text: 'Six failed sign-ins.\nCheck it.',
    },
    {
      v: 1,
      type: 'explanation',
      alertId: wire.id as never,
      text: `${'x'.repeat(MAX_EXPLANATION_CHARS)}[+12 more]`,
    },
    { v: 1, type: 'answer', questionId: 'q-1', text: 'Nothing in the Alert says.\nCheck the IP.' },
    {
      v: 1,
      type: 'account',
      day: '2024-02-29',
      text: 'Two Alerts, both harmless.\nNothing to do.',
    },
    {
      v: 1,
      type: 'draft',
      draftId: 'd-1',
      text: 'Someone tried many passwords.\nNo sign-in worked.',
    },
  ])('accepts $type', (m) => {
    expect(parseAgentMessage(encodeAgentMessage(m))).toEqual(m);
  });

  it('carries an Alert without its Team, which the Control Plane takes from the credential', () => {
    const a = alert(
      { id: wire.id, teamId: 'team-a', firedAt: wire.firedAt, fields: { ip: '192.0.2.1' } },
      rule,
    );
    const text = encodeAgentMessage(alertMessage(a));
    expect(text).not.toContain('team-a');
    expect(parseAgentMessage(text)).toEqual({
      v: 1,
      type: 'alert',
      alert: { ...wire, keys: { ip: '192.0.2.1', account: '' }, evidence: [] },
    });
  });

  it('accepts every key value the Agent can make from attacker-chosen text', () => {
    for (const value of [
      ' ',
      '\u0000\u001b[31m',
      'a\u202eb\u200b',
      'x'.repeat(MAX_KEY_VALUE * 3),
      '😀'.repeat(MAX_KEY_VALUE),
      '\udc00\ud83d'.repeat(MAX_KEY_VALUE),
    ]) {
      const a = alert(
        { id: wire.id, teamId: 'team-a', firedAt: 0, fields: { ip: value, account: value } },
        rule,
      );
      expect(() => encodeAgentMessage(alertMessage(a))).not.toThrow();
    }
  });

  const explained = (change: Record<string, unknown>) =>
    json({ v: 1, type: 'explanation', alertId: wire.id, text: 'Fine.', ...change });
  const answered = (change: Record<string, unknown>) =>
    json({ v: 1, type: 'answer', questionId: 'q-1', text: 'Fine.', ...change });
  const accounted = (change: Record<string, unknown>) =>
    json({ v: 1, type: 'account', day: '2026-12-04', text: 'Fine.', ...change });
  const drafted = (change: Record<string, unknown>) =>
    json({ v: 1, type: 'draft', draftId: 'd-1', text: 'Fine.', ...change });
  const withAlert = (change: Record<string, unknown>) =>
    json({ v: 1, type: 'alert', alert: { ...wire, ...change } });
  it.each([
    ['an Alert that names a Team', withAlert({ teamId: 'team-b' })],
    ['an Alert with raw log lines', withAlert({ lines: ['{"msg":"x"}'] })],
    ['an Alert with no keys', withAlert({ keys: {} })],
    ['an Alert key that is not snake_case', withAlert({ keys: { IP: '192.0.2.1' } })],
    [
      'a prototype key',
      `{"v":1,"type":"alert","alert":${json(wire).replace('"ip"', '"__proto__"')}}`,
    ],
    [
      'nine keys',
      withAlert({ keys: Object.fromEntries('abcdefghi'.split('').map((k) => [k, 'x'])) }),
    ],
    ['a key value that is not text', withAlert({ keys: { ip: 1 } })],
    ['a key value over the limit', withAlert({ keys: { ip: 'x'.repeat(MAX_KEY_VALUE + 41) } })],
    ['a key value with a control character', withAlert({ keys: { ip: 'a\nb' } })],
    ['a key value with a zero-width space', withAlert({ keys: { ip: 'a\u200bb' } })],
    ['no next steps', withAlert({ nextSteps: [] })],
    ['21 next steps', withAlert({ nextSteps: Array.from({ length: 21 }, () => 'x') })],
    ['a next step over 500 characters', withAlert({ nextSteps: ['x'.repeat(501)] })],
    ['a next step that is not text', withAlert({ nextSteps: [1] })],
    [
      'no evidence field',
      `{"v":1,"type":"alert","alert":${json({ ...wire, evidence: undefined })}}`,
    ],
    ['six Evidence Excerpts', withAlert({ evidence: Array.from({ length: 6 }, () => 'x') })],
    [
      'an Evidence Excerpt over the limit',
      withAlert({ evidence: ['x'.repeat(MAX_EXCERPT_CHARS + 41)] }),
    ],
    ['an Evidence Excerpt with a line break', withAlert({ evidence: ['a\nb'] })],
    ['an Evidence Excerpt with a zero-width space', withAlert({ evidence: ['a\u200bb'] })],
    ['a blank Evidence Excerpt', withAlert({ evidence: [' '] })],
    ['evidence that is not a list', withAlert({ evidence: 'x' })],
    ['a rule name with a control character', withAlert({ ruleName: 'a\u001bb' })],
    ['a key value with half a surrogate pair', withAlert({ keys: { ip: 'a\udc00' } })],
    ['a grouping field over 64 characters', withAlert({ keys: { ['a'.repeat(65)]: 'x' } })],
    ['a hello with no version', json({ v: 1, type: 'hello' })],
    ['an unknown severity', withAlert({ severity: 'urgent' })],
    ['a bad rule ID', withAlert({ ruleId: 'Rule One' })],
    ['a firedAt that is not a time', withAlert({ firedAt: 1.5 })],
    ['a negative firedAt', withAlert({ firedAt: -1 })],
    ['a bad Alert ID', withAlert({ id: '' })],
    ['an Alert that is not an object', json({ v: 1, type: 'alert', alert: [wire] })],
    ['a hello with a bad version', json({ v: 1, type: 'hello', agentVersion: '1.0 beta' })],
    ['a heartbeat with extra fields', json({ v: 1, type: 'heartbeat', sentAt: 1, load: 0.3 })],
    ['a type the Control Plane sends', json({ v: 1, type: 'welcome' })],
    ['an explanation with no text', explained({ text: ' \n ' })],
    ['an explanation over the limit', explained({ text: 'x'.repeat(MAX_EXPLANATION_CHARS + 41) })],
    ['an explanation with a control character', explained({ text: 'a\u001b[2Jb' })],
    ['an explanation with a zero-width space', explained({ text: 'a\u200bb' })],
    ['an explanation with a bad Alert ID', explained({ alertId: 'a b' })],
    ['an explanation that names a Team', explained({ teamId: 'team-b' })],
    ['an answer with no text', answered({ text: ' ' })],
    ['an answer over the limit', answered({ text: 'x'.repeat(MAX_EXPLANATION_CHARS + 41) })],
    ['an answer with a control character', answered({ text: 'a\u001bb' })],
    ['an answer with a bad question ID', answered({ questionId: 'q 1' })],
    ['an answer with extra fields', answered({ alertId: wire.id })],
    ['an account with no text', accounted({ text: '' })],
    ['an account over the limit', accounted({ text: 'x'.repeat(MAX_EXPLANATION_CHARS + 41) })],
    ['an account with a text-direction character', accounted({ text: 'a\u202eb' })],
    ['an account for a day that does not exist', accounted({ day: '2026-02-30' })],
    ['an account with a day in another form', accounted({ day: '4 December 2026' })],
    ['an account with a day and a time', accounted({ day: '2026-12-04T08:00:00Z' })],
    ['an account that names a Team', accounted({ teamId: 'team-b' })],
    ['a draft with no text', drafted({ text: ' ' })],
    ['a draft over the limit', drafted({ text: 'x'.repeat(MAX_EXPLANATION_CHARS + 41) })],
    ['a draft with a control character', drafted({ text: 'a\u001bb' })],
    ['a draft with a bad draft ID', drafted({ draftId: 'd 1' })],
    ['a draft that names an Incident', drafted({ incidentId: 'i-1' })],
  ])('refuses %s', (_, text) => {
    expect(refusal(parseAgentMessage, text).code).toBe('malformed');
  });

  it('refuses a hello from another protocol version, saying so', () => {
    expect(
      refusal(parseAgentMessage, json({ v: 2, type: 'hello', agentVersion: '9.0.0' })).code,
    ).toBe('version');
  });
});
