import { text, writing } from './values.ts';

export const MAX_INCIDENT_TITLE = 200;

// What an Incident is about, in a Responder's own words: one line.
export const incidentTitle = (value: string) => text(value.trim(), 'The title', MAX_INCIDENT_TITLE);

export const MAX_TASK_TITLE = 200;

// What a Remediation Task asks someone to do, in a Responder's own words: one line.
export const taskTitle = (value: string) => text(value.trim(), 'The task', MAX_TASK_TITLE);

export const MAX_EXECUTIVE_SUMMARY = 4000;

// The state of an Incident in plain language for Observers, in the Incident Lead's own words:
// paragraphs kept.
export const executiveSummary = (value: string) =>
  writing(value, 'The Executive Summary', MAX_EXECUTIVE_SUMMARY);

// Short enough that the note, escaped as JSON, fits an audit entry's detail.
export const MAX_NOTE = 900;

// A Responder's Note (GLOSSARY) on an Incident, in its timeline: paragraphs kept.
export const incidentNote = (value: string) => writing(value, 'The Note', MAX_NOTE);
