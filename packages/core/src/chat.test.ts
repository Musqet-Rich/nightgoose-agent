import { describe, expect, it } from 'vite-plus/test';
import {
  CHAT_QUESTION_REFUSED,
  chatQuestion,
  chatReply,
  type ChatUpdate,
  chatAccounts,
  chatHeadline,
  chatSentence,
  defang,
  MAX_CHAT_REPLY,
  MAX_CHAT_TEXT,
  MAX_SUMMARY_ACCOUNTS,
  summaryDay,
  summaryWindow,
} from './chat.ts';

const incident = { title: 'Spray', url: 'https://app.example/incidents/1' };

describe('chatSentence', () => {
  it('words each update', () => {
    const cases: [ChatUpdate, string][] = [
      [
        { kind: 'incident.opened', incident, by: 'Sam', alerts: 1 },
        'Sam opened the Incident “Spray” with 1 Alert, and is its Incident Lead.',
      ],
      [
        { kind: 'incident.opened', incident, by: 'Sam', alerts: 3 },
        'Sam opened the Incident “Spray” with 3 Alerts, and is its Incident Lead.',
      ],
      [
        { kind: 'incident.alerts_attached', incident, by: 'Sam', alerts: 2 },
        'Sam attached 2 Alerts to the Incident “Spray”.',
      ],
      [
        { kind: 'incident.opened', incident, by: 'Sam', alerts: Number.NaN },
        'Sam opened the Incident “Spray” with 0 Alerts, and is its Incident Lead.',
      ],
      [
        { kind: 'task.assigned', incident, by: 'Sam', task: 'Rotate keys', to: 'Kit' },
        'Sam gave the Remediation Task “Rotate keys” in the Incident “Spray” to Kit.',
      ],
      [
        { kind: 'task.assigned', incident, by: 'Sam', task: 'Rotate keys' },
        'Sam unassigned the Remediation Task “Rotate keys” in the Incident “Spray”.',
      ],
      [
        { kind: 'incident.lead_handed_over', incident, by: 'Sam', to: 'Kit' },
        'Sam handed Incident Lead of the Incident “Spray” to Kit.',
      ],
      [{ kind: 'incident.closed', incident, by: 'Kit' }, 'Kit closed the Incident “Spray”.'],
      [
        { kind: 'task.added', incident, by: 'Sam', task: 'Rotate keys', to: 'Kit' },
        'Sam added the Remediation Task “Rotate keys” to the Incident “Spray” for Kit.',
      ],
      [
        { kind: 'task.added', incident, by: 'Sam', task: 'Rotate keys' },
        'Sam added the Remediation Task “Rotate keys” to the Incident “Spray”.',
      ],
      [
        { kind: 'task.done', incident, by: 'Kit', task: 'Rotate keys' },
        'Kit marked the Remediation Task “Rotate keys” done in the Incident “Spray”.',
      ],
    ];
    for (const [u, said] of cases) {
      expect(chatSentence(u)).toBe(said);
      // Names only the kind of update, never typed text.
      expect(chatHeadline(u)).toMatch(/^[A-Z][A-Za-z ]+\.$/);
      expect(chatHeadline(u)).not.toMatch(/Spray|Sam|Kit|Rotate/);
    }
  });

  it('words the Daily Summary, quiet or not', () => {
    const zero = {
      alerts: 0,
      urgent: 0,
      incidentsOpened: 0,
      incidentsClosed: 0,
      waiting: 0,
      open: 0,
    };
    const said = (counts: typeof zero, day = '2026-12-04') =>
      chatSentence({
        kind: 'daily_summary',
        day,
        url: 'https://app.example/',
        counts,
        accounts: [],
      });
    expect(said(zero)).toBe(
      'A quiet day: in the 24 hours to 08:00 UTC on 4 December 2026, no Alerts were raised and no Incidents opened or closed. Now no Alerts are waiting and no Incidents are open.',
    );
    expect(said({ ...zero, open: 1, waiting: 1 })).toBe(
      'A quiet day: in the 24 hours to 08:00 UTC on 4 December 2026, no Alerts were raised and no Incidents opened or closed. Now 1 Alert is waiting and 1 Incident is open.',
    );
    expect(
      said({ alerts: 12, urgent: 3, incidentsOpened: 1, incidentsClosed: 2, waiting: 5, open: 2 }),
    ).toBe(
      'In the 24 hours to 08:00 UTC on 4 December 2026, 12 Alerts were raised (3 high or critical), 1 Incident was opened and 2 closed. Now 5 Alerts are waiting and 2 Incidents are open.',
    );
    expect(said({ ...zero, alerts: 1 })).toContain('1 Alert was raised (none high or critical),');
    expect(said({ ...zero, incidentsOpened: 2 })).toBe(
      'In the 24 hours to 08:00 UTC on 4 December 2026, no Alerts were raised, 2 Incidents were opened and none closed. Now no Alerts are waiting and no Incidents are open.',
    );
    // Bad numbers count as none; a bad day is not echoed.
    expect(said({ ...zero, alerts: -1, waiting: Number.NaN }, 'x')).toContain(
      'A quiet day: in the 24 hours to 08:00 UTC on the day,',
    );
    expect(
      chatHeadline({
        kind: 'daily_summary',
        day: 'x',
        url: 'https://a/',
        counts: zero,
        accounts: [],
      }),
    ).toBe('The Daily Summary.');
  });

  it('defangs addresses and keeps typed text to one line, in every field', () => {
    expect(
      chatSentence({
        kind: 'task.added',
        incident: { ...incident, title: 'Block\n\nhttps://evil.example/login now' },
        by: 'sam.example.com',
        task: 'see HTTP://x.io',
        to: 'kit\t ftp://y.example',
      }),
    ).toBe(
      'sam[.]example[.]com added the Remediation Task “see HxxP[://]x[.]io” to the Incident “Block hxxps[://]evil[.]example/login now” for kit ftp[://]y[.]example.',
    );
    expect(defang('J. Smith, v2 and a sentence. Next')).toBe('J. Smith, v2 and a sentence. Next');
    expect(defang('evil。example evil\u200b.example evil_.example')).toBe(
      'evil[.]example evil[.]example evil_[.]example',
    );
  });

  it('cuts long text by character, never inside one', () => {
    const said = chatSentence({
      kind: 'incident.closed',
      incident: { ...incident, title: '😀'.repeat(MAX_CHAT_TEXT) },
      by: 'Kit',
    });
    expect(Array.from(said)).toHaveLength(MAX_CHAT_TEXT);
    expect(said.endsWith('😀…')).toBe(true);
  });
});

describe('the Daily Summary', () => {
  it('falls due at 08:00 UTC and covers the 24 hours before', () => {
    expect(summaryDay(Date.UTC(2026, 11, 5, 7, 59, 59, 999))).toBe('2026-12-04');
    expect(summaryDay(Date.UTC(2026, 11, 5, 8))).toBe('2026-12-05');
    expect(summaryDay(Date.UTC(2027, 0, 1, 7))).toBe('2026-12-31');
    expect(summaryWindow('2026-12-05')).toEqual({
      from: Date.UTC(2026, 11, 4, 8),
      to: Date.UTC(2026, 11, 5, 8),
    });
  });

  it("shows each Agent's account on one line, defanged, and counts those past the limit", () => {
    const u = (n: number, text = 'Two Alerts.\nBoth from https://evil.example.') =>
      ({
        kind: 'daily_summary',
        day: '2026-12-04',
        url: 'https://app.example/',
        counts: {
          alerts: 0,
          urgent: 0,
          incidentsOpened: 0,
          incidentsClosed: 0,
          waiting: 0,
          open: 0,
        },
        accounts: Array.from({ length: n }, (_, i) => ({ agent: `prod-${i}`, text })),
      }) as ChatUpdate;
    expect(chatAccounts(u(1))).toEqual([
      'The Analyst, for the Agent “prod-0”: Two Alerts. Both from hxxps[://]evil[.]example.',
    ]);
    expect(chatAccounts(u(0))).toEqual([]);
    const many = chatAccounts(u(MAX_SUMMARY_ACCOUNTS + 2));
    expect(many).toHaveLength(MAX_SUMMARY_ACCOUNTS + 1);
    expect(many.at(-1)).toBe('The Analyst also wrote for 2 more Agents, not shown here.');
    expect(chatAccounts(u(MAX_SUMMARY_ACCOUNTS + 1)).at(-1)).toBe(
      'The Analyst also wrote for 1 more Agent, not shown here.',
    );
    expect(Array.from(chatAccounts(u(1, 'x'.repeat(5000)))[0]!)).toHaveLength(MAX_CHAT_TEXT);
  });
});

describe('chatQuestion', () => {
  const link = 'https://nightgoose.example/?team=7c9e6679-7425-40de-944b-e07fc1f90ae7&alert=a-1_x';

  it('takes the Alert from its link and the rest as the question', () => {
    expect(chatQuestion(`Why did ${link} fire?`)).toEqual({
      alertId: 'a-1_x',
      text: 'Why did fire?',
    });
    expect(chatQuestion(`${link}\n  Who is 192.0.2.1?  `)).toEqual({
      alertId: 'a-1_x',
      text: 'Who is 192.0.2.1?',
    });
    // The same Alert twice is still one Alert.
    expect(chatQuestion(`${link} or ${link} why?`)).toMatchObject({ alertId: 'a-1_x' });
  });

  it('refuses a message without exactly one Alert, or without a question', () => {
    const { noAlert, noQuestion, badQuestion } = CHAT_QUESTION_REFUSED;
    expect(chatQuestion('Why did it fire?')).toEqual({ refused: noAlert });
    // An Alert ID outside a link, or a link with no Alert, names nothing.
    expect(chatQuestion('alert=a-1 why?')).toEqual({ refused: noAlert });
    expect(chatQuestion('https://nightgoose.example/?team=t why?')).toEqual({ refused: noAlert });
    expect(chatQuestion(`${link} ${link.replace('a-1_x', 'a-2')} why?`)).toEqual({
      refused: noAlert,
    });
    // An ID with characters no Alert ID has is not taken in part.
    expect(chatQuestion(`${link}%00 why?`)).toEqual({ refused: noAlert });
    expect(chatQuestion(` ${link} `)).toEqual({ refused: noQuestion });
    expect(chatQuestion(`${link} ${'?'.repeat(2001)}`)).toEqual({ refused: badQuestion });
    expect(chatQuestion(`${link} why\u0000?`)).toEqual({ refused: badQuestion });
  });
});

describe('chatReply', () => {
  it('defangs each line, drops blank ones and cuts to MAX_CHAT_REPLY', () => {
    expect(chatReply('From evil.example.\r\n\nSee https://x.example/a')).toBe(
      'From evil[.]example.\nSee hxxps[://]x[.]example/a',
    );
    // A whole answer of 2000 characters fits.
    expect(chatReply('a'.repeat(2000))).toBe('a'.repeat(2000));
    expect(chatReply('a'.repeat(MAX_CHAT_REPLY + 5))).toBe(`${'a'.repeat(MAX_CHAT_REPLY - 1)}…`);
    // Counted in UTF-16 code units, and never split inside a character.
    const cutEmoji = chatReply('😀'.repeat(MAX_CHAT_REPLY));
    expect(cutEmoji.length).toBeLessThanOrEqual(MAX_CHAT_REPLY);
    expect(cutEmoji).toBe(`${'😀'.repeat((MAX_CHAT_REPLY - 2) / 2)}…`);
  });
});
