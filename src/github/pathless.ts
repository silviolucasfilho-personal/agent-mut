// The one place where text written to GitHub loses the local paths of this machine: a `GitHub` around another one that
// passes every title, body and other free text of every write through `stripLocalPaths`. Callers need not think of it.
// It is a class of its own, not a proxy, so that a new method of the interface does not compile until it is listed here.
// Encoded payloads are not decoded: their encoders replace each value first (`encodeJson`).

import { stripLocalPaths as strip } from '../core/local-paths.ts';
import type { AuthoredIssue, Assignments, CommentQuery, CommentRead, GitHub, Issue, IssueComment, Label, PostedComment, Project, ProjectField, ProjectItem, PullRequest, PullRequestStatus, StatusOption } from './gh.ts';

const optional = (text: string | undefined): string | undefined => (text === undefined ? undefined : strip(text));
const option = (value: StatusOption): StatusOption => ({ ...value, name: strip(value.name), description: strip(value.description) });

class Pathless implements GitHub {
  private readonly inner: GitHub;

  constructor(inner: GitHub) {
    this.inner = inner;
  }

  get repo(): string {
    return this.inner.repo;
  }

  // Writes of text.

  createProject(title: string): Promise<number> {
    return this.inner.createProject(strip(title));
  }

  setFieldOptions(fieldId: string, options: StatusOption[]): Promise<Array<StatusOption & { id: string }>> {
    return this.inner.setFieldOptions(fieldId, options.map(option));
  }

  createSelectField(projectId: string, name: string, options: StatusOption[]): Promise<ProjectField> {
    return this.inner.createSelectField(projectId, strip(name), options.map(option));
  }

  createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string; title: string; body: string }> {
    return this.inner.createIssue({ ...input, title: strip(input.title), body: strip(input.body) });
  }

  editIssue(number: number, input: { title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }): Promise<{ title: string; body: string } | undefined> {
    const title = optional(input.title);
    const body = optional(input.body);
    return this.inner.editIssue(number, { ...input, ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }) });
  }

  comment(number: number, body: string): Promise<void> {
    return this.inner.comment(number, strip(body));
  }

  createComment(number: number, body: string): Promise<IssueComment> {
    return this.inner.createComment(number, strip(body));
  }

  editComment(id: number, body: string): Promise<IssueComment> {
    return this.inner.editComment(id, strip(body));
  }

  createPullRequest(input: { head: string; base: string; title: string; body: string }): Promise<{ url: string }> {
    return this.inner.createPullRequest({ ...input, title: strip(input.title), body: strip(input.body) });
  }

  commentPullRequest(number: number, body: string): Promise<void> {
    return this.inner.commentPullRequest(number, strip(body));
  }

  ensureLabels(labels: Label[]): Promise<void> {
    return this.inner.ensureLabels(labels.map((label) => ({ ...label, description: strip(label.description) })));
  }

  // Everything else holds no free text.

  projectAccess(write?: boolean): Promise<void> {
    return this.inner.projectAccess(write);
  }

  getProject(number: number): Promise<Project> {
    return this.inner.getProject(number);
  }

  linkProject(number: number): Promise<void> {
    return this.inner.linkProject(number);
  }

  getProjectField(projectId: string, name: string): Promise<ProjectField | undefined> {
    return this.inner.getProjectField(projectId, name);
  }

  listProjectItems(projectId: string): Promise<ProjectItem[]> {
    return this.inner.listProjectItems(projectId);
  }

  addProjectItem(projectId: string, issue: number): Promise<string> {
    return this.inner.addProjectItem(projectId, issue);
  }

  setItemOption(projectId: string, itemId: string, fieldId: string, optionId: string): Promise<void> {
    return this.inner.setItemOption(projectId, itemId, fieldId, optionId);
  }

  clearItemValue(projectId: string, itemId: string, fieldId: string): Promise<void> {
    return this.inner.clearItemValue(projectId, itemId, fieldId);
  }

  listIssues(label: string, state: 'open' | 'all'): Promise<Issue[]> {
    return this.inner.listIssues(label, state);
  }

  listLabelled(label: string): Promise<AuthoredIssue[]> {
    return this.inner.listLabelled(label);
  }

  getIssue(number: number): Promise<Issue> {
    return this.inner.getIssue(number);
  }

  setState(number: number, state: 'open' | 'closed', options?: { notPlanned?: boolean }): Promise<void> {
    return this.inner.setState(number, state, options);
  }

  assignments(number: number): Promise<Assignments> {
    return this.inner.assignments(number);
  }

  assign(number: number, login: string): Promise<void> {
    return this.inner.assign(number, login);
  }

  unassign(number: number, login: string): Promise<void> {
    return this.inner.unassign(number, login);
  }

  listComments(number: number): Promise<IssueComment[]> {
    return this.inner.listComments(number);
  }

  readComments(query: CommentQuery): Promise<CommentRead> {
    return this.inner.readComments(query);
  }

  listPostedComments(): Promise<PostedComment[]> {
    return this.inner.listPostedComments();
  }

  listSubIssues(number: number): Promise<number[]> {
    return this.inner.listSubIssues(number);
  }

  addSubIssue(parent: number, child: number): Promise<void> {
    return this.inner.addSubIssue(parent, child);
  }

  defaultBranch(): Promise<string> {
    return this.inner.defaultBranch();
  }

  pullRequestsClosing(issue: number): Promise<PullRequest[]> {
    return this.inner.pullRequestsClosing(issue);
  }

  createLabel(name: string): Promise<void> {
    return this.inner.createLabel(name);
  }

  addPullRequestLabel(number: number, label: string): Promise<void> {
    return this.inner.addPullRequestLabel(number, label);
  }

  removePullRequestLabel(number: number, label: string): Promise<void> {
    return this.inner.removePullRequestLabel(number, label);
  }

  pullRequestState(number: number): Promise<'open' | 'merged' | 'closed'> {
    return this.inner.pullRequestState(number);
  }

  pullRequestStatus(number: number): Promise<PullRequestStatus> {
    return this.inner.pullRequestStatus(number);
  }

  mergePullRequest(pullRequest: Pick<PullRequest, 'number' | 'head' | 'base'>, headOid: string): Promise<number[]> {
    return this.inner.mergePullRequest(pullRequest, headOid);
  }

  tokenScopes(signal?: AbortSignal): Promise<string[] | undefined> {
    return this.inner.tokenScopes(signal);
  }

  currentLogin(): Promise<string> {
    return this.inner.currentLogin();
  }

  permissionOf(login: string): Promise<string> {
    return this.inner.permissionOf(login);
  }

  lastEditor(number: number): Promise<string | undefined> {
    return this.inner.lastEditor(number);
  }

  listAdmins(): Promise<string[]> {
    return this.inner.listAdmins();
  }
}

/** `inner` with no local path in anything it writes. */
export const withoutLocalPaths = (inner: GitHub): GitHub => new Pathless(inner);
