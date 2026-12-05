import { analystQuestion, MAX_QUESTION_CHARS } from './analyst.ts';

// What nightgoose posts to a Team's Chat Channel (GLOSSARY). Chat adapters turn a ChatUpdate into
// the platform's message. Every name and title in one is text people typed, and an Incident's
// title may quote an Alert, so adapters treat all of it as data: no mentions, links or markup
// (Source data is attacker-controlled).

export interface ChatIncident {
  title: string;
  // Where the Incident opens in the web app. Built by the Control Plane, never from input.
  url: string;
}

// A Team's day in numbers, for the Daily Summary: over the 24 hours to `day` at
// DAILY_SUMMARY_HOUR UTC, then as things stand.
export interface DailyCounts {
  alerts: number;
  // Of `alerts`, those of high or critical severity.
  urgent: number;
  incidentsOpened: number;
  incidentsClosed: number;
  // When the summary is posted.
  waiting: number;
  open: number;
}

// The hour, UTC, at which each day's Daily Summary is due.
export const DAILY_SUMMARY_HOUR = 8;
const DAY_MS = 24 * 60 * 60_000;

// When the Daily Summary for `day` (YYYY-MM-DD) fell due, in ms. It covers the 24 hours before.
export const summaryDueAt = (day: string): number =>
  Date.parse(`${day}T${String(DAILY_SUMMARY_HOUR).padStart(2, '0')}:00:00Z`);

// The latest day whose Daily Summary is due by `now`, as YYYY-MM-DD.
export function summaryDay(now: number): string {
  const at = new Date(now);
  at.setUTCHours(DAILY_SUMMARY_HOUR, 0, 0, 0);
  if (at.getTime() > now) at.setTime(at.getTime() - DAY_MS);
  return at.toISOString().slice(0, 10);
}

// The 24 hours a day's Daily Summary covers, from inclusive and to exclusive, in ms.
export function summaryWindow(day: string): { from: number; to: number } {
  const to = summaryDueAt(day);
  return { from: to - DAY_MS, to };
}

// The Analyst's account of a day from one Agent, named as the Team named it. Both are text from
// outside nightgoose: the account was written by an LLM from Source data.
export interface DailyAccount {
  agent: string;
  text: string;
}

// The most Agents' accounts one Daily Summary shows; the rest are counted.
export const MAX_SUMMARY_ACCOUNTS = 5;

export type IncidentUpdate =
  | { kind: 'incident.opened'; incident: ChatIncident; by: string; alerts: number }
  | { kind: 'incident.alerts_attached'; incident: ChatIncident; by: string; alerts: number }
  | { kind: 'incident.lead_handed_over'; incident: ChatIncident; by: string; to: string }
  | { kind: 'incident.closed'; incident: ChatIncident; by: string }
  | { kind: 'task.added'; incident: ChatIncident; by: string; task: string; to?: string }
  | { kind: 'task.assigned'; incident: ChatIncident; by: string; task: string; to?: string }
  | { kind: 'task.done'; incident: ChatIncident; by: string; task: string };

export type ChatUpdate =
  | IncidentUpdate
  // `day` is YYYY-MM-DD; `url` opens the Team in the web app, built by the Control Plane.
  | {
      kind: 'daily_summary';
      day: string;
      url: string;
      counts: DailyCounts;
      accounts: readonly DailyAccount[];
    };

// Longest text a ChatUpdate puts in one message, so any platform's limit holds.
export const MAX_CHAT_TEXT = 1000;

// Typed text made safe to show where chat platforms turn addresses into links: one line, and
// web addresses defanged the way security teams share them (`hxxps://evil[.]example`), so
// nothing in a title is ever clickable.
export function defang(s: string): string {
  return s
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '')
    .replace(/[。．｡]/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(h)tt(ps?)(?=:)/gi, '$1xx$2')
    .replace(/:\/\//g, '[://]')
    .replace(/([\p{L}\p{N}_-])\.(?=[\p{L}\p{N}_-])/gu, '$1[.]');
}

const quote = (s: string) => `“${defang(s)}”`;
const counted = (n: number) => (Number.isSafeInteger(n) && n > 0 ? n : 0);
const alertCount = (n: number) => {
  const count = counted(n);
  return count === 1 ? '1 Alert' : `${count} Alerts`;
};

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS =
  'January February March April May June July August September October November December'.split(
    ' ',
  );

// The Daily Summary in plain words, as in "In the 24 hours to 08:00 UTC on 4 December 2026".
function dailySentence(day: string, c: DailyCounts): string {
  const [, y, m, d] = DAY.exec(day) ?? [];
  const hour = String(DAILY_SUMMARY_HOUR).padStart(2, '0');
  const when =
    y && m && d && MONTHS[Number(m) - 1] ? `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}` : 'the day';
  const to = `the 24 hours to ${hour}:00 UTC on ${when}`;
  const n = (count: number, one: string, many: string) => {
    const k = counted(count);
    return k === 0 ? `no ${many}` : k === 1 ? `1 ${one}` : `${k} ${many}`;
  };
  const alerts = counted(c.alerts);
  const opened = counted(c.incidentsOpened);
  const closed = counted(c.incidentsClosed);
  const first =
    alerts === 0 && opened === 0 && closed === 0
      ? `A quiet day: in ${to}, no Alerts were raised and no Incidents opened or closed.`
      : `In ${to}, ${n(alerts, 'Alert was', 'Alerts were')} raised` +
        (alerts > 0 ? ` (${counted(c.urgent) || 'none'} high or critical)` : '') +
        `, ${n(opened, 'Incident was', 'Incidents were')} opened and ${closed === 0 ? 'none' : closed} closed.`;
  const waiting = counted(c.waiting);
  const open = counted(c.open);
  const now = `Now ${n(waiting, 'Alert is', 'Alerts are')} waiting and ${n(open, 'Incident is', 'Incidents are')} open.`;
  return `${first} ${now}`;
}

// The update in plain words. Adapters escape all of it for their platform.
export function chatSentence(u: ChatUpdate): string {
  if (u.kind === 'daily_summary') return dailySentence(u.day, u.counts);
  const by = defang(u.by);
  const to = 'to' in u && u.to ? defang(u.to) : undefined;
  const incident = `the Incident ${quote(u.incident.title)}`;
  const said = (() => {
    switch (u.kind) {
      case 'incident.opened':
        return `${by} opened ${incident} with ${alertCount(u.alerts)}, and is its Incident Lead.`;
      case 'incident.alerts_attached':
        return `${by} attached ${alertCount(u.alerts)} to ${incident}.`;
      case 'incident.lead_handed_over':
        return `${by} handed Incident Lead of ${incident} to ${to}.`;
      case 'incident.closed':
        return `${by} closed ${incident}.`;
      case 'task.added':
        return `${by} added the Remediation Task ${quote(u.task)} to ${incident}${to ? ` for ${to}` : ''}.`;
      case 'task.assigned':
        return to
          ? `${by} gave the Remediation Task ${quote(u.task)} in ${incident} to ${to}.`
          : `${by} unassigned the Remediation Task ${quote(u.task)} in ${incident}.`;
      case 'task.done':
        return `${by} marked the Remediation Task ${quote(u.task)} done in ${incident}.`;
    }
  })();
  return cut(said);
}

// By code point, so a cut never splits a character.
function cut(said: string): string {
  const chars = Array.from(said);
  return chars.length > MAX_CHAT_TEXT ? `${chars.slice(0, MAX_CHAT_TEXT - 1).join('')}…` : said;
}

// The longest reply in the Chat Channel, in UTF-16 code units: room for nearly any answer of the
// Analyst's, defanged, within the 3000 a chat platform's text block may take.
export const MAX_CHAT_REPLY = 2900;

// The Analyst's accounts in a Daily Summary, one line each, defanged like typed text, as an
// account is LLM text from Source data. Past MAX_SUMMARY_ACCOUNTS, a last line counts the rest,
// so a message stays well inside platform limits.
export function chatAccounts(u: ChatUpdate): string[] {
  if (u.kind !== 'daily_summary') return [];
  const shown = u.accounts
    .slice(0, MAX_SUMMARY_ACCOUNTS)
    .map((a) => cut(`The Analyst, for the Agent ${quote(a.agent)}: ${defang(a.text)}`));
  const more = u.accounts.length - shown.length;
  if (more > 0) {
    shown.push(
      `The Analyst also wrote for ${more} more Agent${more === 1 ? '' : 's'}, not shown here.`,
    );
  }
  return shown;
}

// A short line naming only the kind of update, for notifications, which some platforms format.
export function chatHeadline(u: ChatUpdate): string {
  switch (u.kind) {
    case 'daily_summary':
      return 'The Daily Summary.';
    case 'incident.opened':
      return 'An Incident was opened.';
    case 'incident.alerts_attached':
      return 'Alerts were attached to an Incident.';
    case 'incident.lead_handed_over':
      return 'An Incident has a new Incident Lead.';
    case 'incident.closed':
      return 'An Incident was closed.';
    case 'task.added':
      return 'A Remediation Task was added.';
    case 'task.assigned':
      return u.to ? 'A Remediation Task was assigned.' : 'A Remediation Task was unassigned.';
    case 'task.done':
      return 'A Remediation Task was marked done.';
  }
}

// The outcome of posting to a Chat Channel. `gone` means the platform says the Chat Channel no
// longer takes posts (removed, archived or the app uninstalled), so retrying will not help.
export type ChatPostResult = { ok: true } | { ok: false; gone: boolean; reason: string };

// A Team's connected Chat Channel, as the Control Plane sees it.
export interface ChatChannelPort {
  post(update: ChatUpdate): Promise<ChatPostResult>;
}

// A question put to the Analyst in a Chat Channel, as the adapter decoded it to plain text. It
// names its Alert with the Alert's link from the web app (`...?team=<id>&alert=<id>`); the rest
// is the question. `refused` is said back in the Chat Channel.
export type ChatQuestion = { alertId: string; text: string } | { refused: string };

const ALERT_PARAM = /[?&]alert=([A-Za-z0-9_-]{1,100})(?=[&#.,;:!?)]|$)/;
const URL_LIKE = /\S*:\/\/\S*/g;

export const CHAT_QUESTION_REFUSED = {
  noAlert:
    "Paste the Alert's link from nightgoose (its “Copy link for the Chat Channel” button), then your question.",
  noQuestion: "Ask a question as well as giving the Alert's link.",
  badQuestion: `A question must be 1 to ${MAX_QUESTION_CHARS} characters of text.`,
} as const;

export function chatQuestion(message: string): ChatQuestion {
  const links = message.match(URL_LIKE) ?? [];
  const ids = new Set(links.map((l) => ALERT_PARAM.exec(l)?.[1]).filter((id) => id !== undefined));
  // None, or two different Alerts: which one is meant is unclear.
  const [alertId] = ids;
  if (alertId === undefined || ids.size > 1) return { refused: CHAT_QUESTION_REFUSED.noAlert };
  // The link goes, with the spaces around it, so the question reads as typed around it.
  const rest = message.replace(/[ \t]*\S*:\/\/\S*[ \t]*/g, ' ').trim();
  if (rest === '') return { refused: CHAT_QUESTION_REFUSED.noQuestion };
  try {
    return { alertId, text: analystQuestion(rest) };
  } catch {
    return { refused: CHAT_QUESTION_REFUSED.badQuestion };
  }
}

// The Analyst's answer, or a fixed reply, as text for a reply in the Chat Channel: each line
// defanged like typed text, as an answer is LLM text from Source data, and cut to
// MAX_CHAT_REPLY, never inside a character.
export function chatReply(text: string): string {
  const said = text
    .split(/\r\n?|\n/)
    .map(defang)
    .filter((l) => l !== '')
    .join('\n');
  if (said.length <= MAX_CHAT_REPLY) return said;
  let kept = '';
  for (const ch of said) {
    if (kept.length + ch.length > MAX_CHAT_REPLY - 1) break;
    kept += ch;
  }
  return `${kept}…`;
}
