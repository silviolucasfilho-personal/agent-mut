// Roles: `admin` or `maintain` permission on the GitHub repository makes an admin; everyone else is a member.
// Without a GitHub repository there is one local user, and that user is an admin.
// When GitHub cannot be asked, the user is a member: a failure never grants more.

import { FailureError, logDetail, noPermission } from '../core/failures.ts';
import { githubFailure } from './failure.ts';
import type { GitHub } from './gh.ts';

export type Role = 'admin' | 'member';

export interface Standing {
  /** The signed-in login; undefined when it is not known. */
  login: string | undefined;
  role: Role;
  admins: string[];
  /** Why GitHub could not be asked, when it could not. */
  problem?: string;
}

export const LOCAL_USER = 'you (local project)';

export const roleOfPermission = (permission: string): Role => (permission === 'admin' || permission === 'maintain' ? 'admin' : 'member');

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The public message of a failed question to GitHub, whatever was thrown; the error goes to the server log only. A sync
 * reports it after it has written, so it never says that nothing was changed.
 */
const unanswered = (error: unknown): string => {
  logDetail('roles', error);
  return githubFailure(error, { outcome: 'unknown' }).text;
};

/** The role of any login; a member when GitHub cannot say. */
export async function roleOfLogin(github: GitHub, login: string): Promise<Role> {
  try {
    return roleOfPermission(await github.permissionOf(login));
  } catch {
    return 'member';
  }
}

/** Asks GitHub who the user is, what the user may do and who the admins are. */
export async function readStanding(github: GitHub | undefined): Promise<Standing> {
  if (!github) return { login: LOCAL_USER, role: 'admin', admins: [LOCAL_USER] };
  let login: string;
  let role: Role;
  try {
    login = await github.currentLogin();
    role = roleOfPermission(await github.permissionOf(login));
  } catch (error) {
    return { login: undefined, role: 'member', admins: [], problem: `Could not read your role from GitHub, so you count as a member. ${unanswered(error)}` };
  }
  try {
    return { login, role, admins: [...(await github.listAdmins())].sort() };
  } catch (error) {
    return { login, role, admins: role === 'admin' ? [login] : [], problem: `Could not list the admins. ${unanswered(error)}` };
  }
}

const cache = new WeakMap<GitHub, Standing>();
const LOCAL: Standing = { login: LOCAL_USER, role: 'admin', admins: [LOCAL_USER] };

/** Reads the standing again; done at each sync. */
export async function refreshStanding(github: GitHub | undefined): Promise<Standing> {
  const standing = await readStanding(github);
  if (github) cache.set(github, standing);
  return standing;
}

/** The standing for this session: read once, then kept until the next sync. */
export async function currentStanding(github: GitHub | undefined): Promise<Standing> {
  if (!github) return LOCAL;
  return cache.get(github) ?? refreshStanding(github);
}

/**
 * A member's refusal. Its message is the public no-permission message; `legacyMessage` says which step and who to ask,
 * for the command line, a trace and the server log.
 */
export class PermissionError extends FailureError {
  readonly legacyMessage: string;

  constructor(legacyMessage: string) {
    super(noPermission({ outcome: 'nothing' }), legacyMessage);
    this.legacyMessage = legacyMessage;
  }
}

/** The text of an error for the command line and traces: a refusal's own sentence, else the message. */
export const legacyText = (error: unknown): string => (error instanceof PermissionError ? error.legacyMessage : message(error));

/** Throws a `PermissionError`, unless the user is an admin. */
export async function requireAdmin(github: GitHub | undefined, what: string): Promise<void> {
  const standing = await currentStanding(github);
  if (standing.role === 'admin') return;
  const admins = standing.admins.length > 0 ? ` Ask an admin: ${standing.admins.join(', ')}.` : '';
  const why = standing.problem ? ` ${standing.problem}` : '';
  throw new PermissionError(`Only an admin can ${what}. You are a member.${admins}${why}`);
}

/** One line for the interface. */
export function describeStanding(standing: Standing): string {
  const who = standing.login ? `${standing.login}, ` : '';
  const admins = standing.admins.length > 0 ? standing.admins.join(', ') : 'unknown';
  return `Your role: ${who}${standing.role}. Admins: ${admins}.${standing.problem ? ` ${standing.problem}` : ''}`;
}
