import { describe, expect, it } from 'vite-plus/test';
import {
  executiveSummary,
  incidentNote,
  incidentTitle,
  MAX_NOTE,
  MAX_EXECUTIVE_SUMMARY,
  MAX_TASK_TITLE,
  taskTitle,
} from './incident.ts';
import { DomainError } from './values.ts';

describe('incidentTitle', () => {
  it('keeps one line of up to 200 characters, trimmed', () => {
    expect(incidentTitle('  Password spray on the VPN  ')).toBe('Password spray on the VPN');
    expect(incidentTitle('x'.repeat(200))).toHaveLength(200);
  });
  it('refuses a blank, long or multi-line title', () => {
    for (const bad of ['', '   ', 'x'.repeat(201), 'one\ntwo', 'bell\u0007']) {
      expect(() => incidentTitle(bad)).toThrow(DomainError);
    }
  });
});

describe('taskTitle', () => {
  it('takes one line of up to MAX_TASK_TITLE characters, trimmed', () => {
    expect(taskTitle('  Rotate the deploy key ')).toBe('Rotate the deploy key');
    expect(taskTitle('x'.repeat(MAX_TASK_TITLE))).toHaveLength(MAX_TASK_TITLE);
    expect(() => taskTitle('x'.repeat(MAX_TASK_TITLE + 1))).toThrow(DomainError);
    expect(() => taskTitle('  ')).toThrow(DomainError);
    expect(() => taskTitle('a\nb')).toThrow(DomainError);
  });
});

describe('executiveSummary', () => {
  it('keeps paragraphs and tabs, trimmed, with line endings made one kind', () => {
    expect(executiveSummary('  Contained.\r\n\r\nNext:\tkeys rotated.\r ')).toBe(
      'Contained.\n\nNext:\tkeys rotated.',
    );
    expect(executiveSummary('x'.repeat(MAX_EXECUTIVE_SUMMARY))).toHaveLength(MAX_EXECUTIVE_SUMMARY);
  });
  it('refuses a blank or long summary, or other controls', () => {
    for (const bad of [
      '',
      ' \n ',
      'x'.repeat(MAX_EXECUTIVE_SUMMARY + 1),
      'bell\u0007',
      'a\u2028b',
    ]) {
      expect(() => executiveSummary(bad)).toThrow(
        `The Executive Summary must be 1 to ${MAX_EXECUTIVE_SUMMARY} characters of text`,
      );
    }
  });
});

describe('incidentNote', () => {
  it('keeps paragraphs of up to MAX_NOTE characters, trimmed', () => {
    expect(incidentNote('  Blocked the IP.\r\n\r\nWatching for more. ')).toBe(
      'Blocked the IP.\n\nWatching for more.',
    );
    expect(incidentNote('x'.repeat(MAX_NOTE))).toHaveLength(MAX_NOTE);
    expect(() => incidentNote('x'.repeat(MAX_NOTE + 1))).toThrow(DomainError);
    expect(() => incidentNote(' \n ')).toThrow(DomainError);
    expect(() => incidentNote('a\u0000b')).toThrow(DomainError);
  });
});
