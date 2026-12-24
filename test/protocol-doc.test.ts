import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { validate } from '../src/agents/action-registry.ts';
import { MCP_HARNESSES } from '../src/mcp/harnesses.ts';
import { serveMcp } from '../src/mcp/server.ts';
import type { Tool, Tools } from '../src/mcp/tools.ts';

const doc = readFileSync(new URL('../docs/protocol.md', import.meta.url), 'utf8');

/** What the server itself answers to `tools/list`. */
async function registered(): Promise<Tool[]> {
  const tools: Tools = { call: () => undefined, idle: async () => {}, inputClosed: () => {}, stop: () => {}, connected: () => {}, close: () => {} };
  const lines: string[] = [];
  await serveMcp(Readable.from([`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`]), (line) => void lines.push(line), tools);
  return (JSON.parse(lines[0]!) as { result: { tools: Tool[] } }).result.tools;
}

/** The text under the heading of a tool, up to the next heading; undefined without one. */
function section(name: string): string | undefined {
  const heading = `\n### \`${name}\`\n`;
  const start = doc.indexOf(heading);
  if (start < 0) return undefined;
  const rest = doc.slice(start + heading.length);
  const end = rest.search(/^##/m);
  return end < 0 ? rest : rest.slice(0, end);
}

test('docs/protocol.md documents every registered tool, with its inputs and a valid example', async () => {
  const tools = await registered();
  assert.ok(tools.length > 0);
  for (const { name, inputSchema } of tools) {
    const text = section(name);
    assert.ok(text !== undefined, `docs/protocol.md has no section for ${name}`);
    for (const input of Object.keys(inputSchema.properties ?? {})) assert.ok(text.includes(`\n- \`${input}\``), `${name}: the input ${input} is missing`);
    const example = /```json\n([\s\S]*?)\n```/.exec(text);
    assert.ok(example, `${name} has no example`);
    assert.deepEqual(validate(inputSchema, JSON.parse(example[1]!)), [], `${name}: the example is refused`);
  }
});

test('docs/protocol.md says how to register every harness with a known MCP configuration', () => {
  for (const id of Object.keys(MCP_HARNESSES)) assert.ok(doc.includes(`--harness ${id}`), id);
});
