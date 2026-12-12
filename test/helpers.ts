import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Surfaces } from '../src/a2ui/surfaces.ts';
import { builtinAgents } from '../src/agents/builtin.ts';
import { Dashboard } from '../src/agents/dashboard.ts';
import type { Llm, LlmRequest } from '../src/agents/llm.ts';
import { Runtime } from '../src/agents/runtime.ts';
import { Store } from '../src/core/store.ts';
import type { GitHub, Issue, Label } from '../src/github/gh.ts';

export const tempProject = (): string => mkdtempSync(join(tmpdir(), 'agent-mut-test-'));

/** An in-memory GitHub with the behaviour that sync relies on. */
export class FakeGitHub implements GitHub {
  readonly repo = 'owner/project';
  readonly issues: Issue[] = [];
  readonly comments: Array<{ number: number; body: string }> = [];
  readonly labels = new Set<string>();
  private clock = 0;

  private tick(): string {
    return new Date(Date.UTC(2026, 0, 1, 0, 0, ++this.clock)).toISOString();
  }

  private get(number: number): Issue {
    const issue = this.issues.find((i) => i.number === number);
    if (!issue) throw new Error(`no issue #${number}`);
    return issue;
  }

  async listIssues(label: string, state: 'open' | 'all'): Promise<Issue[]> {
    return this.issues.filter((i) => i.labels.includes(label) && (state === 'all' || i.state === 'open')).map((i) => structuredClone(i));
  }

  async createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string }> {
    const number = this.issues.length + 1;
    const url = `https://github.com/${this.repo}/issues/${number}`;
    this.issues.push({ number, title: input.title, body: input.body, labels: [...input.labels], state: 'open', updatedAt: this.tick(), url });
    return { number, url };
  }

  async editIssue(number: number, input: { title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }): Promise<void> {
    const issue = this.get(number);
    if (input.title !== undefined) issue.title = input.title;
    if (input.body !== undefined) issue.body = input.body;
    issue.labels = [...new Set([...issue.labels, ...(input.addLabels ?? [])])].filter((l) => !(input.removeLabels ?? []).includes(l));
    issue.updatedAt = this.tick();
  }

  async setState(number: number, state: 'open' | 'closed'): Promise<void> {
    const issue = this.get(number);
    issue.state = state;
    issue.updatedAt = this.tick();
  }

  async comment(number: number, body: string): Promise<void> {
    this.get(number).updatedAt = this.tick();
    this.comments.push({ number, body });
  }

  async ensureLabels(labels: Label[]): Promise<void> {
    for (const label of labels) this.labels.add(label.name);
  }
}

/** A language model that answers from a queue. */
export class FakeLlm implements Llm {
  readonly name = 'fake';
  readonly requests: LlmRequest[] = [];
  private readonly answers: unknown[];

  constructor(answers: unknown[] = []) {
    this.answers = answers;
  }

  async json(request: LlmRequest): Promise<unknown> {
    this.requests.push(request);
    if (this.answers.length === 0) throw new Error('no answer queued');
    return this.answers.shift();
  }
}

export function workspace(options: { llm?: Llm; github?: GitHub } = {}) {
  const store = new Store(tempProject());
  const surfaces = new Surfaces();
  const dashboard = new Dashboard(store, surfaces, 'test');
  const llm = options.llm ?? new FakeLlm();
  const runtime = new Runtime({ store, surfaces, dashboard, llm, github: options.github }, builtinAgents);
  dashboard.start();
  const act = (name: string, context: Record<string, unknown> = {}) => runtime.dispatch({ name, context: context as never });
  return { store, surfaces, dashboard, runtime, act };
}

/** Waits until the dashboard has flushed and background agents have had a turn. */
export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));
