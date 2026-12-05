import { DomainError } from './values.ts';

// A member's Role in a Team (GLOSSARY.md). Each Role can do everything the ones after
// it can.
export const ROLES = ['owner', 'admin', 'responder', 'observer'] as const;
export type Role = (typeof ROLES)[number];

export function role(value: string): Role {
  if (!(ROLES as readonly string[]).includes(value)) {
    throw new DomainError(`Role must be one of ${ROLES.join(', ')}`);
  }
  return value as Role;
}

// Higher is more.
const rank = (r: Role) => ROLES.length - ROLES.indexOf(r);

export const atLeast = (r: Role, floor: Role) => rank(r) >= rank(floor);

// An Owner manages everyone, Admins included; an Admin manages the Roles below Admin.
const manages = (actor: Role, r: Role) =>
  actor === 'owner' || (actor === 'admin' && rank(r) < rank('admin'));

// Whether someone with `actor` may invite a person to `r`.
export const mayInvite = (actor: Role, r: Role) => manages(actor, r);

// Whether someone with `actor` may move a member from `from` to `to`. A Team must keep an Owner;
// that is checked where the members are stored.
export const mayChangeRole = (actor: Role, from: Role, to: Role) =>
  manages(actor, from) && manages(actor, to);

// Whether someone with `actor` may remove a member who has `r`.
export const mayRemove = (actor: Role, r: Role) => manages(actor, r);

// Whether someone with `actor` may see and revoke a Team's open Invites.
export const mayManageInvites = (actor: Role) => atLeast(actor, 'admin');

// Whether someone with `actor` may see, issue and revoke a Team's Agent credentials.
export const mayManageAgents = (actor: Role) => atLeast(actor, 'admin');

// Whether someone with `actor` may work the Alert Queue. Observers read published summaries
// instead (GLOSSARY, Observer).
export const mayWorkAlerts = (actor: Role) => atLeast(actor, 'responder');

// Whether someone with `actor` may hand over an open Incident's Incident Lead role: the Lead
// themselves while they can work Alerts, or an Owner or Admin, so an Incident whose Lead has left
// is never stuck. It goes only to someone who can work Alerts.
export const mayHandOverLead = (actor: Role, isLead: boolean) =>
  isLead ? mayWorkAlerts(actor) : atLeast(actor, 'admin');

// Whether someone with `actor` may read the Team's whole audit trail.
export const maySeeAuditTrail = (actor: Role) => atLeast(actor, 'admin');

// Whether someone with `actor` may add and remove the Team's Known Sources. A Known Source marks
// matching Alerts as the Team's own, which an attacker inside the Team could use to hide in plain
// sight, so it is kept to Owners and Admins.
export const mayManageKnownSources = (actor: Role) => atLeast(actor, 'admin');

// Whether someone with `actor` may connect and disconnect the Team's Chat Channel, which decides
// where the Team's Incident updates are posted.
export const mayManageChatChannel = (actor: Role) => atLeast(actor, 'admin');
