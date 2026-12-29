import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { TRACE_SOCKET_ENV, TRACE_TOKEN_ENV } from '../src/agents/trace-definitions.ts';
import { Surfaces } from '../src/a2ui/surfaces.ts';
import { builtinAgents } from '../src/agents/builtin.ts';
import { Dashboard } from '../src/agents/dashboard.ts';
import type { ChecksOptions } from '../src/agents/checks.ts';
import type { ProgramLookup } from '../src/agents/harness.ts';
import type { Llm, LlmRequest, WorkRequest, WorkResult } from '../src/agents/llm.ts';
import { Runtime } from '../src/agents/runtime.ts';
import { Store } from '../src/core/store.ts';
import type { GenerationEnd, GenerationStart, Langfuse, ObservationStart, PromptResult, StepRecorder, TraceEnd, TraceOptions, TraceRecorder } from '../src/langfuse.ts';
import type { ContentMode } from '../src/trace-content.ts';
import { costOf } from '../src/langfuse-read.ts';
import type { LangfuseReader, Observation, RootQuery } from '../src/langfuse-read.ts';
import { GitHubNotFoundError, GitHubRateLimitError, GitHubUnreachableError, closesIssue, parseTimeline } from '../src/github/gh.ts';
import type { Assignments, CommentQuery, CommentRead, GitHub, Issue, IssueComment, Label, PostedComment,Project, ProjectField, ProjectItem, PullRequest, PullRequestStatus, StatusOption } from '../src/github/gh.ts';

export const tempProject = (): string => mkdtempSync(join(tmpdir(), 'agent-mut-test-'));

/** An in-memory GitHub with the behaviour that sync relies on. */
export class FakeGitHub implements GitHub {
  readonly repo = 'owner/project';
  readonly issues: Issue[] = [];
  readonly comments: Array<{ number: number; body: string }> = [];
  readonly labels = new Set<string>();
  // One second passes with every change. The counter is an object, so that the views made by `as` share it.
  private readonly clock = { seconds: 0 };
  /** The issue events as the GitHub timeline reports them; assignments are read from here. */
  readonly timeline: Array<Record<string, unknown>> = [];

  private tick(): string {
    return new Date(Date.UTC(2026, 0, 1, 0, 0, ++this.clock.seconds)).toISOString();
  }

  /** The time of the fake GitHub, in ms. */
  now(): number {
    return Date.UTC(2026, 0, 1) + this.clock.seconds * 1000;
  }

  /** Lets time pass, e.g. to make a claim stale. */
  advance(ms: number): void {
    this.clock.seconds += Math.round(ms / 1000);
  }

  /** The same GitHub, with the same issues and clock, for another signed-in user. */
  as(user: string): this {
    const view = Object.create(this) as this;
    view.user = user;
    return view;
  }

  /** Makes the assignment calls fail, as when GitHub cannot be reached. */
  assignFails = false;
  /** Runs at the start of `assign`, before the assignment is made: lets a test have somebody else assign first. */
  onAssign: ((number: number, login: string) => Promise<void>) | undefined;

  /** The GitHub Projects of the owner, by number. */
  readonly projects = new Map<number, Project & { items: ProjectItem[]; linked: boolean; fields: Array<ProjectField & { name: string }> }>();
  private readonly ids = { next: 0 };
  /** Makes every project call fail with this message. */
  projectFails: string | undefined;
  /** Makes the next write of a Status fail. */
  statusFailsOnce = false;

  private projectCheck(): void {
    if (this.projectFails) throw new Error(this.projectFails);
  }

  private newId(): string {
    return `id${++this.ids.next}`;
  }

  private projectById(id: string): Project & { items: ProjectItem[]; fields: Array<ProjectField & { name: string }> } {
    return [...this.projects.values()].find((p) => p.id === id)!;
  }

  /** A token with `read:project` only: reads work, every write fails. */
  projectReadOnly = false;

  private projectWrite(): void {
    this.projectCheck();
    if (this.projectReadOnly) throw new Error("gh api graphql failed: Your token has not been granted the required scopes. It requires one of the following scopes: ['project'] (INSUFFICIENT_SCOPES)");
  }

  async projectAccess(write = false): Promise<void> {
    if (write) this.projectWrite();
    else this.projectCheck();
  }

  async createProject(title: string): Promise<number> {
    this.projectWrite();
    const number = this.projects.size + 1;
    const options = ['Todo', 'In Progress', 'Done'].map((name) => ({ id: this.newId(), name, color: 'GRAY', description: '' }));
    this.projects.set(number, { id: this.newId(), title, status: { id: this.newId(), options }, items: [], linked: false, fields: [] });
    return number;
  }

  async getProject(number: number): Promise<Project> {
    this.projectCheck();
    const project = this.projects.get(number);
    if (!project) throw new Error(`owner has no project #${number}`);
    return structuredClone({ id: project.id, title: project.title, status: project.status });
  }

  async linkProject(number: number): Promise<void> {
    this.projectWrite();
    this.projects.get(number)!.linked = true;
  }

  /** As GitHub: the whole list is replaced, and an item whose option is gone loses its value. */
  async setFieldOptions(fieldId: string, options: StatusOption[]): Promise<Array<StatusOption & { id: string }>> {
    this.projectWrite();
    const project = [...this.projects.values()].find((p) => p.status.id === fieldId || p.fields.some((f) => f.id === fieldId))!;
    const status = project.status.id === fieldId;
    const field = status ? project.status : project.fields.find((f) => f.id === fieldId)!;
    const replaced = options.map((option) => ({ ...option, id: option.id ?? this.newId() }));
    field.options = replaced;
    const value = status ? 'optionId' : 'humanNeededOptionId';
    for (const item of project.items) if (!replaced.some((o) => o.id === item[value])) delete item[value];
    return structuredClone(replaced);
  }

  async getProjectField(projectId: string, name: string): Promise<ProjectField | undefined> {
    this.projectCheck();
    const found = this.projectById(projectId).fields.find((f) => f.name === name);
    return found && structuredClone({ id: found.id, ...(found.options ? { options: found.options } : {}) });
  }

  async createSelectField(projectId: string, name: string, options: StatusOption[]): Promise<ProjectField> {
    this.projectWrite();
    const { fields } = this.projectById(projectId);
    if (fields.some((f) => f.name === name)) throw new Error('gh api graphql failed: Name has already been taken');
    const field = { id: this.newId(), name, options: options.map((option) => ({ ...option, id: this.newId() })) };
    fields.push(field);
    return structuredClone({ id: field.id, options: field.options });
  }

  async listProjectItems(projectId: string): Promise<ProjectItem[]> {
    this.projectCheck();
    return structuredClone(this.projectById(projectId).items);
  }

  async addProjectItem(projectId: string, issue: number): Promise<string> {
    this.projectWrite();
    const { items } = this.projectById(projectId);
    let item = items.find((i) => i.issue === issue);
    if (!item) items.push((item = { id: this.newId(), issue }));
    return item.id;
  }

  async setItemOption(projectId: string, itemId: string, fieldId: string, optionId: string): Promise<void> {
    this.projectWrite();
    const project = this.projectById(projectId);
    const item = project.items.find((i) => i.id === itemId)!;
    if (fieldId !== project.status.id) {
      item.humanNeededOptionId = optionId;
      return;
    }
    if (this.statusFailsOnce) {
      this.statusFailsOnce = false;
      throw new Error('gh api graphql failed: HTTP 502');
    }
    item.optionId = optionId;
    item.setBy = this.user;
  }

  /** Only "Human needed" is ever emptied. */
  async clearItemValue(projectId: string, itemId: string, _fieldId: string): Promise<void> {
    this.projectWrite();
    delete this.projectById(projectId).items.find((i) => i.id === itemId)!.humanNeededOptionId;
  }

  private get(number: number): Issue {
    const issue = this.issues.find((i) => i.number === number);
    if (!issue) throw new Error(`no issue #${number}`);
    return issue;
  }

  /** Records an event of the issue and moves its `updatedAt` to it. */
  private touch(issue: Issue, event: string, extra: Record<string, unknown> = {}): void {
    issue.updatedAt = this.tick();
    this.timeline.push({ number: issue.number, event, created_at: issue.updatedAt, ...extra });
  }

  /** Switches for the calls of the bus; set on a view (`as`), they hold for that workspace only. */
  unreachable = false;
  rateLimited = false;
  noSubIssues = false;
  /** Writes after this many fail; the write with the number `loseReplyAt` is made, and its answer is lost. */
  failAfterWrites = Infinity;
  loseReplyAt = 0;
  /** Writes made, and the last comment id; shared by the views. */
  readonly counts = { writes: 0, commentId: 1000 };
  readonly subIssues = new Map<number, number[]>();

  private reach(): void {
    if (this.unreachable) throw new GitHubUnreachableError('GitHub could not be reached');
    if (this.rateLimited) throw new GitHubRateLimitError("GitHub's rate limit is reached");
  }

  private write<T>(apply: () => T): T {
    this.reach();
    if (this.counts.writes >= this.failAfterWrites) throw new GitHubUnreachableError('GitHub could not be reached');
    const made = apply();
    if (++this.counts.writes === this.loseReplyAt) throw new GitHubUnreachableError('the reply was lost');
    return made;
  }

  async createComment(number: number, body: string): Promise<IssueComment> {
    return this.write(() => {
      this.touch(this.get(number), 'commented');
      const at = this.get(number).updatedAt;
      const comment = { id: ++this.counts.commentId, author: this.user, bot: false, body, createdAt: at, updatedAt: at };
      this.remoteComments.push({ number, ...comment });
      return { ...comment };
    });
  }

  async editComment(id: number, body: string): Promise<IssueComment> {
    return this.write(() => {
      const found = this.remoteComments.find((c) => c.id === id);
      if (!found) throw new GitHubNotFoundError('gh api failed: HTTP 404');
      Object.assign(found, { body, updatedAt: this.tick() });
      const { number: _number, ...comment } = found;
      return { ...comment };
    });
  }

  /** A person deleting a comment on GitHub; agent-mut itself never does. */
  async deleteComment(id: number): Promise<void> {
    this.write(() => {
      const at = this.remoteComments.findIndex((c) => c.id === id);
      if (at < 0) throw new GitHubNotFoundError('gh api failed: HTTP 404');
      this.remoteComments.splice(at, 1);
    });
  }

  async readComments(query: CommentQuery): Promise<CommentRead> {
    this.reach();
    const comments = this.remoteComments
      .filter((c) => (query.issue === undefined || c.number === query.issue) && (query.since === undefined || c.updatedAt >= query.since))
      .map(({ number, ...comment }) => ({ ...comment, issue: number }));
    const etag = createHash('sha256').update(JSON.stringify(comments)).digest('hex');
    const notModified = etag === query.etag;
    return { comments: notModified ? [] : comments, notModified, etag, now: new Date(this.now()).toISOString() };
  }

  async listSubIssues(number: number): Promise<number[]> {
    this.reach();
    if (this.noSubIssues) throw new GitHubNotFoundError('gh api failed: HTTP 404');
    return [...(this.subIssues.get(number) ?? [])];
  }

  async addSubIssue(parent: number, child: number): Promise<void> {
    if (this.noSubIssues) throw new GitHubNotFoundError('gh api failed: HTTP 404');
    this.write(() => this.subIssues.set(parent, [...(this.subIssues.get(parent) ?? []), child]));
  }

  async listIssues(label: string, state: 'open' | 'all'): Promise<Issue[]> {
    this.reach();
    return this.issues.filter((i) => i.labels.includes(label) && (state === 'all' || i.state === 'open')).map((i) => structuredClone(i));
  }

  /** Who made each issue. */
  readonly authors = new Map<number, string>();

  async listLabelled(label: string): Promise<Array<Issue & { author: string }>> {
    return (await this.listIssues(label, 'all')).map((issue) => ({ ...issue, author: this.authors.get(issue.number) ?? 'alice' }));
  }

  /** What GitHub stores of a body it is sent; a test sets it to store other text than was sent. */
  stored: (body: string) => string = (body) => body;

  async createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string; title: string; body: string }> {
    return this.write(() => {
      const number = this.issues.length + 1;
      const url = `https://github.com/${this.repo}/issues/${number}`;
      const issue: Issue = { number, title: input.title, body: this.stored(input.body), labels: [...input.labels], state: 'open', updatedAt: '', url, assignees: [] };
      this.issues.push(issue);
      this.authors.set(number, this.user);
      this.touch(issue, 'labeled');
      return { number, url, title: issue.title, body: issue.body };
    });
  }

  async editIssue(number: number, input: { title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }): Promise<{ title: string; body: string } | undefined> {
    const apply = (): { title: string; body: string } => {
      const issue = this.get(number);
      if (input.title !== undefined) issue.title = input.title;
      if (input.body !== undefined) issue.body = this.stored(input.body);
      issue.labels = [...new Set([...issue.labels, ...(input.addLabels ?? [])])].filter((l) => !(input.removeLabels ?? []).includes(l));
      this.touch(issue, 'labeled');
      return { title: issue.title, body: issue.body };
    };
    // An edit of the body alone is how the bus writes a task list: it can fail like its other writes.
    return input.body !== undefined && input.title === undefined ? this.write(apply) : apply();
  }

  async getIssue(number: number): Promise<Issue> {
    this.reach();
    return structuredClone(this.get(number));
  }

  async setState(number: number, state: 'open' | 'closed', options: { notPlanned?: boolean } = {}): Promise<void> {
    const issue = this.get(number);
    issue.state = state;
    issue.stateReason = state === 'closed' ? (options.notPlanned ? 'not_planned' : 'completed') : undefined;
    this.touch(issue, state === 'closed' ? 'closed' : 'reopened');
  }

  async comment(number: number, body: string): Promise<void> {
    this.touch(this.get(number), 'commented');
    this.comments.push({ number, body });
  }

  async assignments(number: number): Promise<Assignments> {
    if (this.assignFails) throw new Error('gh api failed: HTTP 502');
    this.get(number);
    return parseTimeline(this.timeline.filter((event) => event.number === number));
  }

  async assign(number: number, login: string): Promise<void> {
    if (this.assignFails) throw new Error('gh issue failed: HTTP 502');
    await this.onAssign?.(number, login);
    const issue = this.get(number);
    if (!issue.assignees.includes(login)) issue.assignees.push(login);
    this.touch(issue, 'assigned', { assignee: { login } });
  }

  async unassign(number: number, login: string): Promise<void> {
    if (this.assignFails) throw new Error('gh issue failed: HTTP 502');
    const issue = this.get(number);
    issue.assignees = issue.assignees.filter((a) => a !== login);
    this.touch(issue, 'unassigned', { assignee: { login } });
  }

  /** Comments as people or bots wrote them on GitHub; set up by tests. */
  readonly remoteComments: Array<{ number: number } & IssueComment> = [];

  /** Reviews and review line comments, set up by tests. */
  readonly reviewComments: PostedComment[] = [];

  async listPostedComments(): Promise<PostedComment[]> {
    this.reach();
    return [
      ...this.remoteComments.map((c) => ({ url: `https://github.com/${this.repo}/issues/${c.number}#issuecomment-${c.id}`, body: c.body })),
      ...this.reviewComments,
    ];
  }

  async listComments(number: number): Promise<IssueComment[]> {
    return this.remoteComments.filter((c) => c.number === number).map(({ number: _number, ...comment }) => structuredClone(comment));
  }

  async ensureLabels(labels: Label[]): Promise<void> {
    for (const label of labels) this.labels.add(label.name);
  }

  readonly pullRequests: Array<{ head: string; base: string; title: string; body: string }> = [];

  async defaultBranch(): Promise<string> {
    return 'main';
  }

  async createPullRequest(input: { head: string; base: string; title: string; body: string }): Promise<{ url: string }> {
    const existing = this.pullRequests.findIndex((pr) => pr.head === input.head);
    if (existing < 0) this.pullRequests.push(input);
    return { url: `https://github.com/${this.repo}/pull/${existing < 0 ? this.pullRequests.length : existing + 1}` };
  }

  async pullRequestsClosing(_issue: number): Promise<PullRequest[]> {
    return [];
  }

  async commentPullRequest(_number: number, _body: string): Promise<void> {}

  /** Labels of the repository, and of each pull request by number. */
  readonly repoLabels = new Set<string>();
  readonly pullRequestLabels = new Map<number, Set<string>>();

  async createLabel(name: string): Promise<void> {
    if (this.repoLabels.has(name)) throw new Error('gh label create failed: label already exists');
    this.repoLabels.add(name);
  }

  async addPullRequestLabel(number: number, label: string): Promise<void> {
    const labels = this.pullRequestLabels.get(number) ?? new Set<string>();
    labels.add(label);
    this.pullRequestLabels.set(number, labels);
  }

  /** Every call of `removePullRequestLabel`, in order, also the failed ones. */
  readonly removedLabels: Array<{ number: number; label: string }> = [];
  /** Makes `removePullRequestLabel` fail with this message, as when GitHub cannot be reached. */
  removeLabelFails: string | undefined;

  async removePullRequestLabel(number: number, label: string): Promise<void> {
    this.removedLabels.push({ number, label });
    if (this.removeLabelFails) throw new Error(this.removeLabelFails);
    // A label that is not there is no error, as on GitHub.
    this.pullRequestLabels.get(number)?.delete(label);
  }

  /** The state of each pull request, as a test sets it; one that is not set is open. */
  readonly pullRequestStates = new Map<number, 'open' | 'merged' | 'closed'>();
  /** Makes `pullRequestState` fail with this message. */
  pullRequestStateFails: string | undefined;

  async pullRequestState(number: number): Promise<'open' | 'merged' | 'closed'> {
    if (this.pullRequestStateFails) throw new Error(this.pullRequestStateFails);
    return this.pullRequestStates.get(number) ?? 'open';
  }

  async pullRequestStatus(_number: number): Promise<PullRequestStatus> {
    throw new Error('no pull requests here');
  }

  async mergePullRequest(_pullRequest: Pick<PullRequest, 'number' | 'head' | 'base'>, _headOid: string): Promise<number[]> {
    throw new Error('no pull requests here');
  }

  /** Who is signed in, what each login may do, and who last edited each issue; set up by tests. */
  user = 'alice';
  readonly permissions = new Map<string, string>([['alice', 'admin']]);
  readonly editors = new Map<number, string>();
  /** Makes the role calls fail, as when the token lacks rights. */
  rolesFail = false;

  private checkRoles(): void {
    if (this.rolesFail) throw new Error('gh api failed: HTTP 403');
  }

  /** The scopes of the token; undefined as for a fine-grained token. */
  scopes: string[] | undefined = ['repo', 'project'];

  async tokenScopes(): Promise<string[] | undefined> {
    return this.scopes;
  }

  async currentLogin(): Promise<string> {
    this.checkRoles();
    return this.user;
  }

  async permissionOf(login: string): Promise<string> {
    this.checkRoles();
    return this.permissions.get(login) ?? 'read';
  }

  /** The editor a test set, else nobody (the issue was made by the signed-in user). */
  async lastEditor(number: number): Promise<string | undefined> {
    this.checkRoles();
    return this.editors.get(number) ?? this.user;
  }

  async listAdmins(): Promise<string[]> {
    this.checkRoles();
    return [...this.permissions].filter(([, permission]) => permission === 'admin' || permission === 'maintain').map(([login]) => login);
  }
}

/** Adds the pull request side that a reviewing agent uses. */
export class ReviewGitHub extends FakeGitHub {
  /** Open pull requests, as a test sets them up. */
  readonly open: PullRequest[] = [];
  readonly statuses = new Map<number, Partial<PullRequestStatus>>();
  readonly reviews: Array<{ number: number; body: string }> = [];
  readonly merged: Array<{ number: number; headOid: string }> = [];

  override async pullRequestsClosing(issue: number): Promise<PullRequest[]> {
    return this.open.filter((pullRequest) => closesIssue(pullRequest.body, issue));
  }

  override async commentPullRequest(number: number, body: string): Promise<void> {
    this.reviews.push({ number, body });
  }

  override async pullRequestStatus(number: number): Promise<PullRequestStatus> {
    const pullRequest = this.open.find((p) => p.number === number)!;
    return { headOid: pullRequest.headOid, mergeable: true, checks: 'none', ...this.statuses.get(number) };
  }

  override async mergePullRequest(pullRequest: Pick<PullRequest, 'number' | 'head' | 'base'>, headOid: string): Promise<number[]> {
    this.merged.push({ number: pullRequest.number, headOid });
    this.pullRequestStates.set(pullRequest.number, 'merged');
    // Pull requests stacked on the merged branch move to its base.
    const stacked = this.open.filter((other) => other.base === pullRequest.head);
    for (const other of stacked) other.base = pullRequest.base;
    return stacked.map((other) => other.number);
  }
}

/** A language model that answers from a queue. */
export class FakeLlm implements Llm {
  readonly name = 'fake';
  readonly requests: LlmRequest[] = [];
  readonly answers: unknown[];

  readonly workRequests: WorkRequest[] = [];
  /** Stands in for the model working with file tools: it may change files in `request.cwd`. */
  worker: (request: WorkRequest) => WorkResult = () => {
    throw new Error('no worker set');
  };

  constructor(answers: unknown[] = []) {
    this.answers = answers;
  }

  async work(request: WorkRequest): Promise<WorkResult> {
    this.workRequests.push(request);
    return this.worker(request);
  }

  async json(request: LlmRequest): Promise<unknown> {
    this.requests.push(request);
    if (this.answers.length === 0) throw new Error('no answer queued');
    return this.answers.shift();
  }
}

/**
 * A language model that must not be called, for the things that are shown without the model (saved screens). It
 * counts the calls and each one fails: inside an action the runtime turns that into a `⚠` status line, so a test
 * asserts `calls` is 0 at its end; `onCall` (for example `() => assert.fail('the model was called')`) runs first.
 */
export class NoModelLlm implements Llm {
  readonly name = 'no-model';
  calls = 0;
  private readonly onCall: () => void;

  constructor(onCall: () => void = () => {}) {
    this.onCall = onCall;
  }

  async json(_request: LlmRequest): Promise<unknown> {
    this.calls++;
    this.onCall();
    throw new Error('the model was called, and this test forbids it');
  }

  async work(_request: WorkRequest): Promise<WorkResult> {
    this.calls++;
    this.onCall();
    throw new Error('the model was called, and this test forbids it');
  }
}

/** A child observation as the fake recorded it. Generations of a root are listed too, as `call-model`, so that the order shows. */
export interface RecordedObservation {
  name: string;
  type: string;
  /** The name of the observation it is below: the root's name for a child of the root. */
  parent: string;
  input?: unknown;
  output?: unknown;
  metadata: Record<string, string>;
  level?: string;
  statusMessage?: string;
  ended: boolean;
  children: RecordedObservation[];
}

/** A Langfuse client that records what it is given and sends nothing. */
export class RecordingLangfuse implements Langfuse {
  readonly enabled = true;
  readonly host = 'langfuse.test';
  readonly secrets = ['sk-lf-secret'];
  /** The content mode the guard applies; set it before the workspace is made. */
  content: ContentMode = 'full';
  /** Makes every call of a recorder throw, as a broken client would. */
  throwing = false;
  /** Prompts as they are in "Langfuse": by name. */
  readonly prompts = new Map<string, { text: string; version: number; type: 'text' | 'chat' }>();
  readonly created: Array<{ name: string; text: string }> = [];
  readonly traces: Array<{
    options: TraceOptions;
    generations: Array<{ start: GenerationStart; end?: GenerationEnd }>;
    /** The children of the root, in the order they were recorded. */
    observations: RecordedObservation[];
    end?: TraceEnd;
  }> = [];
  readonly fetched: string[] = [];
  flushed = 0;
  /** Makes every call fail, as when Langfuse cannot be reached. */
  failing: string | undefined;
  /** Makes prompt fetches never answer. */
  hanging = false;

  async getPrompt(name: string, fallback: string): Promise<PromptResult> {
    this.fetched.push(name);
    if (this.hanging) return new Promise(() => {});
    if (this.failing) throw new Error(this.failing);
    const found = this.prompts.get(name);
    if (!found) return { text: fallback, version: 0, isFallback: true, type: 'text' };
    return { text: found.text, version: found.version, isFallback: false, type: found.type, handle: { name, version: found.version } };
  }

  async createPrompt(name: string, text: string): Promise<void> {
    if (this.failing) throw new Error(this.failing);
    this.created.push({ name, text });
    this.prompts.set(name, { text, version: (this.prompts.get(name)?.version ?? 0) + 1, type: 'text' });
  }

  async trace<T>(options: TraceOptions, fn: (recorder: TraceRecorder) => Promise<T>): Promise<T> {
    if (this.failing) throw new Error(this.failing);
    const trace: RecordingLangfuse['traces'][number] = { options, generations: [], observations: [] };
    this.traces.push(trace);
    const check = (): void => {
      if (this.throwing) throw new Error('the recorder broke');
    };
    const stepOf = (parent: string, list: RecordedObservation[]) => (name: string, start: ObservationStart): StepRecorder => {
      check();
      const entry: RecordedObservation = { ...start, name, parent, metadata: { ...start.metadata }, ended: start.type === 'event', children: [] };
      list.push(entry);
      return {
        step: stepOf(name, entry.children),
        event: (eventName, eventStart) => void stepOf(name, entry.children)(eventName, { ...eventStart, type: 'event' }),
        end: (result = {}) => {
          check();
          entry.ended = true;
          if (result.output !== undefined) entry.output = result.output;
          entry.metadata = { ...entry.metadata, ...result.metadata };
          if (result.level) entry.level = result.level;
          if (result.statusMessage) entry.statusMessage = result.statusMessage;
        },
      };
    };
    return fn({
      generation: (start) => {
        check();
        const entry: { start: GenerationStart; end?: GenerationEnd } = { start };
        trace.generations.push(entry);
        const observation: RecordedObservation = { name: 'call-model', type: 'generation', parent: options.name, metadata: {}, ended: false, children: [] };
        if (start.input !== undefined) observation.input = start.input;
        trace.observations.push(observation);
        return {
          end: (result) => {
            check();
            entry.end = result;
            observation.ended = true;
            if (result.output !== undefined) observation.output = result.output;
          },
        };
      },
      step: stepOf(options.name, trace.observations),
      event: (name, start) => void stepOf(options.name, trace.observations)(name, { ...start, type: 'event' }),
      end: (result) => {
        check();
        trace.end = result;
      },
    });
  }

  async flush(): Promise<void> {
    this.flushed++;
  }
}

/** A Langfuse reader over fixed observations; it sends nothing. Set `failing` to make every call throw. */
export class FakeLangfuseReader implements LangfuseReader {
  readonly baseUrl = 'https://langfuse.test';
  readonly secrets = ['sk-lf-secret'];
  readonly rows: Observation[] = [];
  readonly queries: RootQuery[] = [];
  failing: string | undefined;

  private check(): void {
    if (this.failing) throw new Error(this.failing);
  }

  async roots(query: RootQuery): Promise<Observation[]> {
    this.check();
    this.queries.push(query);
    return this.rows
      .filter(
        (o) =>
          // A top observation has no parent, or a parent that is no observation (as the real reader finds it).
          (o.parentId === undefined || !this.rows.some((p) => p.id === o.parentId)) &&
          (!query.name || o.name === query.name) &&
          (!query.sessionId || o.sessionId === query.sessionId) &&
          Object.entries(query.metadata ?? {}).every(([key, value]) => o.metadata[key] === value),
      )
      .sort((a, b) => b.startTime.localeCompare(a.startTime))
      .slice(0, query.limit);
  }

  async observations(traceId: string): Promise<Observation[]> {
    this.check();
    return this.rows.filter((o) => o.traceId === traceId);
  }

  async projectId(): Promise<string> {
    this.check();
    return 'p1';
  }

  /** The cost read every time, through `observations`: the fake keeps nothing. */
  async traceCost(traceId: string, _finished: boolean): Promise<number | undefined> {
    return costOf(await this.observations(traceId));
  }
}

/** The traces the fake recorded with this name, in order: a step such as `move-card` also makes a trace of its own. */
export const tracesNamed = (fake: RecordingLangfuse, name: string): RecordingLangfuse['traces'] => fake.traces.filter((trace) => trace.options.name === name);

/** Where content (an input or an output) reached the fake in a recorded trace; empty when none did. */
export function contentIn(trace: RecordingLangfuse['traces'][number]): string[] {
  const found: string[] = [];
  if (trace.options.input !== undefined) found.push(`${trace.options.name} input`);
  if (trace.end?.output !== undefined) found.push(`${trace.options.name} output`);
  for (const generation of trace.generations) {
    if (generation.start.input !== undefined) found.push('generation input');
    if (generation.end?.output !== undefined) found.push('generation output');
  }
  const walk = (list: RecordedObservation[]): void => {
    for (const observation of list) {
      if (observation.input !== undefined) found.push(`${observation.name} input`);
      if (observation.output !== undefined) found.push(`${observation.name} output`);
      walk(observation.children);
    }
  };
  walk(trace.observations);
  return found;
}

/** Finds every program, so that tests do not depend on the real `claude` or `pi`. */
export const anyProgram = (): boolean => true;

const TRACE_SERVER_FILE = fileURLToPath(new URL('../src/agents/trace-server.ts', import.meta.url));

/** A process of the trace server, spoken to as an MCP client would; `base` is the environment it inherits. */
export function traceServer(socketPath: string, token: string, base: NodeJS.ProcessEnv = process.env) {
  const child = spawn(process.execPath, [TRACE_SERVER_FILE], { env: { ...base, [TRACE_SOCKET_ENV]: socketPath, [TRACE_TOKEN_ENV]: token }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  let calls = 0;
  return {
    async request(method: string, params: Record<string, unknown> = {}): Promise<any> {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++calls, method, params })}\n`);
      return JSON.parse((await lines.next()).value!).result;
    },
    end(): Promise<number | null> {
      child.stdin.end();
      return exited;
    },
    exited,
  };
}

export function workspace(options: { llm?: Llm; github?: GitHub; dir?: string; lookup?: ProgramLookup; checks?: ChecksOptions; langfuse?: Langfuse; reader?: LangfuseReader; apiKeySet?: boolean } = {}) {
  const store = new Store(options.dir ?? tempProject());
  const surfaces = new Surfaces();
  const dashboard = new Dashboard(store, surfaces, 'test');
  dashboard.apiKeySet = options.apiKeySet ?? false;
  const llm = options.llm ?? new FakeLlm();
  const runtime = new Runtime(
    { store, surfaces, dashboard, llm, github: options.github, lookup: options.lookup ?? anyProgram, checks: options.checks, langfuse: options.langfuse, reader: options.reader, apiKeySet: options.apiKeySet ?? false },
    builtinAgents,
  );
  dashboard.start();
  const act = (name: string, context: Record<string, unknown> = {}) => runtime.dispatch({ name, context: context as never });
  return { store, surfaces, state: surfaces.state, dashboard, runtime, act };
}

// Taken when this module loads, so that a test that mocks the timers does not change how settle() and until() wait.
const realSetTimeout = globalThis.setTimeout;
const realSetImmediate = globalThis.setImmediate;
const now = performance.now.bind(performance);

/** The least time settle() takes, in ms (issue #143: 80 calls, so about 35 ms more each stays far under 10 s for the suite). */
const SETTLE_MIN_MS = 50;
/** The least number of rounds of settle(), each one turn of setImmediate and one of setTimeout(0). */
const SETTLE_MIN_ROUNDS = 5;

/**
 * Waits until the dashboard has flushed and background agents have had a turn: it turns the event loop
 * (setImmediate, then setTimeout(0)) for at least SETTLE_MIN_ROUNDS rounds and SETTLE_MIN_MS in total,
 * instead of sleeping once, so that pending work still runs on a busy machine.
 */
export async function settle(): Promise<void> {
  const start = now();
  for (let rounds = 1; ; rounds++) {
    await new Promise<void>((resolve) => realSetImmediate(() => resolve()));
    await new Promise<void>((resolve) => realSetTimeout(() => resolve(), 0));
    if (rounds >= SETTLE_MIN_ROUNDS && now() - start >= SETTLE_MIN_MS) return;
  }
}

/** Resolves as soon as `check()` returns true, checking every 5 ms; rejects once `timeoutMs` has passed. */
export function until(check: () => boolean, { timeoutMs = 2000 }: { timeoutMs?: number } = {}): Promise<void> {
  const start = now();
  return new Promise<void>((resolve, reject) => {
    const poll = (): void => {
      try {
        if (check()) resolve();
        else if (now() - start >= timeoutMs) reject(new Error(`until: condition not met within ${timeoutMs} ms`));
        else realSetTimeout(poll, 5);
      } catch (error) {
        reject(error);
      }
    };
    poll();
  });
}
