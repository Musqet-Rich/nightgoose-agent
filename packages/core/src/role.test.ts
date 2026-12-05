import { describe, expect, it } from 'vite-plus/test';
import {
  atLeast,
  mayChangeRole,
  mayInvite,
  mayManageAgents,
  mayManageInvites,
  mayRemove,
  mayHandOverLead,
  maySeeAuditTrail,
  mayManageChatChannel,
  mayManageKnownSources,
  mayWorkAlerts,
  type Role,
  role,
  ROLES,
} from './role.ts';
import { DomainError } from './values.ts';

describe('Role', () => {
  it('accepts the four Roles and nothing else', () => {
    for (const r of ROLES) expect(role(r)).toBe(r);
    for (const bad of ['Owner', 'billing', '', 'owner ', 'executive']) {
      expect(() => role(bad)).toThrow(DomainError);
    }
  });

  it('ranks Owner over Admin over Responder over Observer', () => {
    expect(atLeast('owner', 'admin')).toBe(true);
    expect(atLeast('admin', 'admin')).toBe(true);
    expect(atLeast('admin', 'owner')).toBe(false);
    expect(atLeast('responder', 'observer')).toBe(true);
    expect(atLeast('observer', 'responder')).toBe(false);
  });

  it('lets an Owner invite to any Role', () => {
    for (const r of ROLES) expect(mayInvite('owner', r)).toBe(true);
  });

  it('lets an Admin invite only to the Roles below Admin', () => {
    const allowed = ROLES.filter((r) => mayInvite('admin', r));
    expect(allowed).toEqual(['responder', 'observer']);
  });

  it('lets nobody below Admin invite', () => {
    for (const actor of ['responder', 'observer'] as Role[]) {
      for (const r of ROLES) expect(mayInvite(actor, r)).toBe(false);
    }
  });

  it('lets an Owner change any Role, and an Admin only between the Roles below Admin', () => {
    expect(mayChangeRole('owner', 'owner', 'observer')).toBe(true);
    expect(mayChangeRole('owner', 'responder', 'admin')).toBe(true);
    expect(mayChangeRole('admin', 'responder', 'observer')).toBe(true);
    expect(mayChangeRole('admin', 'observer', 'admin')).toBe(false);
    expect(mayChangeRole('admin', 'admin', 'responder')).toBe(false);
    expect(mayChangeRole('admin', 'owner', 'observer')).toBe(false);
    expect(mayChangeRole('responder', 'observer', 'responder')).toBe(false);
  });

  it('lets an Owner remove anyone, and an Admin only the Roles below Admin', () => {
    expect(ROLES.filter((r) => mayRemove('owner', r))).toEqual(ROLES);
    expect(ROLES.filter((r) => mayRemove('admin', r))).toEqual(['responder', 'observer']);
    expect(ROLES.filter((r) => mayRemove('responder', r))).toEqual([]);
  });

  it('lets only Owners and Admins manage Invites and Agent credentials', () => {
    expect(ROLES.filter(mayManageInvites)).toEqual(['owner', 'admin']);
    expect(ROLES.filter(mayManageAgents)).toEqual(['owner', 'admin']);
  });

  it('lets every Role but Observer work the Alert Queue', () => {
    expect(ROLES.filter(mayWorkAlerts)).toEqual(['owner', 'admin', 'responder']);
  });

  it('lets Owners and Admins add and remove Known Sources', () => {
    expect(ROLES.filter(mayManageKnownSources)).toEqual(['owner', 'admin']);
    expect(ROLES.filter(mayManageChatChannel)).toEqual(['owner', 'admin']);
  });

  it('lets Owners and Admins read the audit trail', () => {
    expect(ROLES.filter(maySeeAuditTrail)).toEqual(['owner', 'admin']);
  });

  it('lets the Incident Lead, or an Owner or Admin, hand over Incident Lead', () => {
    expect(ROLES.filter((r) => mayHandOverLead(r, true))).toEqual(['owner', 'admin', 'responder']);
    expect(ROLES.filter((r) => mayHandOverLead(r, false))).toEqual(['owner', 'admin']);
  });
});
