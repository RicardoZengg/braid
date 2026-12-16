import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

export function openMcpSession(serverPath, env = process.env) {
  const child = spawn(process.execPath, [serverPath], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const pending = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  return {
    rpc: (method, params) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      }),
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
    },
  };
}

export async function checkCodexViews(rpc) {
  const init = await rpc('initialize', {
    clientInfo: { name: 'codex-mcp-client' },
    protocolVersion: '2025-11-25',
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
  });
  assert.deepEqual(init.result.capabilities.resources, {});
  const { tools } = (await rpc('tools/list', {})).result;
  assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 7800);
  const resources = (await rpc('resources/list', {})).result.resources;
  assert.equal(resources.length, 2);
  for (const type of ['global', 'thread']) {
    const tool = tools.find((t) => t._meta?.['openai/ui']?.entrypoints[0].type === type);
    assert.deepEqual(tool._meta.ui.visibility, ['app']);
    const uri = tool._meta.ui.resourceUri;
    assert.match(uri, new RegExp(`^ui://braid/${type}\\?v=[0-9a-f]{8}$`));
    assert.ok(resources.some((r) => r.uri === uri));
    const [page] = (await rpc('resources/read', { uri })).result.contents;
    const [barePage] = (await rpc('resources/read', { uri: `ui://braid/${type}` })).result.contents;
    assert.equal(barePage.text, page.text);
    assert.equal(page.mimeType, 'text/html;profile=mcp-app');
    assert.match(page.text, /ui\/initialize/);
    assert.match(page.text, /BraidBoard\.mountWorkbench/);
    assert.match(page.text, /BraidBoard\.mount\(/);
    assert.match(page.text, /deleteJobs: \(payload\) => run\('delete', payload\)/);
    assert.ok(page.text.includes('委派任务'));
    assert.equal(page.text.includes('Braid Flow'), false);
    const opened = await rpc('tools/call', { name: tool.name, arguments: {} });
    assert.equal(opened.result.structuredContent.surface, type);
  }
  assert.equal((await rpc('resources/read', { uri: 'ui://braid/unknown' })).error.code, -32002);
}
