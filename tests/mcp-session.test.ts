import manifest from '../manifest.json';
import { beforeEach, expect, it, vi } from 'vitest';
import { NotebookLMHttpAdapter } from '../src/core/adapters/notebooklm/http-adapter';
import { QueueService } from '../src/core/application/services/queue-service';
import { SyncNotes } from '../src/core/application/use-cases/sync-notes';

const request = vi.hoisted(() => vi.fn());
vi.mock('obsidian', () => ({ requestUrl: request }));

function response(result: unknown, session?: string) {
  return {
    status: 200, headers: session ? { 'MCP-Session-ID': session } : {},
    json: { result },
  };
}
function methods() {
  return request.mock.calls.map(([req]) => JSON.parse(req.body).method);
}
beforeEach(() => {
  request.mockReset().mockImplementation(async req => {
    const method = JSON.parse(req.body).method;
    if (method === 'initialize') return response({}, 'active');
    if (method === 'notifications/initialized') return { status: 202 };
    return response({ content: [{ type: 'text', text: 'listed' }] });
  });
});

it('shares a single handshake across simultaneous tools and ordinary settings saves', async () => {
  const client = new NotebookLMHttpAdapter('localhost', 8000);
  const results = await Promise.all([client.describeNotebook('a'), client.describeNotebook('b')]);
  expect(JSON.parse(request.mock.calls[0][0].body).params.clientInfo.version).toBe(manifest.version);
  expect(results).toEqual(['listed', 'listed']);
  client.updateConnection('localhost', 8000);
  await client.describeNotebook('c');
  expect(methods()).toEqual(['initialize', 'notifications/initialized', 'tools/call', 'tools/call', 'tools/call']);
  for (const [req] of request.mock.calls.slice(1)) expect(req.headers['Mcp-Session-Id']).toBe('active');
});

it('does not issue tools before notification acknowledgement and recovers on the next call', async () => {
  const client = new NotebookLMHttpAdapter();
  request.mockResolvedValueOnce(response({}, 'bad')).mockResolvedValueOnce({ status: 503 });
  await expect(client.describeNotebook('a')).rejects.toThrow();
  expect(methods()).toEqual(['initialize', 'notifications/initialized']);
  expect(await client.describeNotebook('b')).toBe('listed');
  expect(request.mock.calls[2][0].headers).not.toHaveProperty('Mcp-Session-Id');
});

it('never forwards a pending call or stale session to a new endpoint', async () => {
  const client = new NotebookLMHttpAdapter('localhost', 8000);
  let release!: () => void;
  request.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(response({}, 'old'));
  }));
  const old = client.describeNotebook('private');
  client.updateConnection('localhost', 9000);
  expect(await client.describeNotebook('new')).toBe('listed');
  release();
  await expect(old).rejects.toThrow();
  expect(await client.describeNotebook('next')).toBe('listed');
  expect(methods()).toEqual(['initialize', 'initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
  expect(request.mock.calls.at(-1)![0].headers['Mcp-Session-Id']).toBe('active');
});

it('reports MCP tool failure to the sync queue without replaying a write', async () => {
  const client = new NotebookLMHttpAdapter();
  await client.describeNotebook('a');
  request.mockResolvedValueOnce(response({ isError: true, content: [{ type: 'text', text: 'failed' }] }));
  const queue = new QueueService();
  const item = queue.add({ path: 'a.md', title: 'a', content: 'test' });
  expect(await new SyncNotes(client, queue).processQueue('a')).toEqual({ sent: 0, failed: 1 });
  expect(item.status).toBe('failed');
  expect(methods().length).toBe(4);
});

it('drops an expired session for the next request without replaying the first', async () => {
  const client = new NotebookLMHttpAdapter();
  await client.describeNotebook('a');
  request.mockResolvedValueOnce({ status: 404, text: 'expired', headers: {} });
  await expect(client.renameNotebook('a', 'new')).rejects.toThrow('expired');
  expect(methods().length).toBe(4);
  await client.describeNotebook('a');
  expect(methods().slice(4)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
  expect(request.mock.calls[4][0].headers).not.toHaveProperty('Mcp-Session-Id');
});

it('honors a confirmed write and leaves later notes pending when the endpoint changes', async () => {
  const client = new NotebookLMHttpAdapter('localhost', 8000);
  await client.describeNotebook('a');
  const queue = new QueueService();
  const notes = queue.addBatch(['first', 'second'].map(title => ({ title, path: title, content: title })));
  const sync = new SyncNotes(client, queue);
  request.mockImplementationOnce(async () => {
    client.updateConnection('localhost', 9);
    return response({ content: [{ type: 'text', text: '{"id":"created"}' }] }, 'old');
  });
  const result = await sync.processQueue('a');
  const writes = () => request.mock.calls.filter(([req]) => JSON.parse(req.body).params.name === 'source_add');
  expect.soft(writes().map(([req]) => req.url)).toEqual(['http://localhost:8000/mcp']);
  expect.soft(result).toEqual({ sent: 1, failed: 0 });
  expect(notes.map(item => item.status)).toEqual(['sent', 'pending']);
  client.updateConnection('localhost', 9000);
  await sync.processQueue('a');
  expect(writes().map(([req]) => JSON.parse(req.body).params.arguments.title)).toEqual(['first', 'second']);
  expect(writes()[1][0].url).toBe('http://localhost:9000/mcp');
});

it('keeps the new session when an old request returns a late 404', async () => {
  const client = new NotebookLMHttpAdapter('localhost', 8000);
  await client.describeNotebook('a');
  request.mockImplementationOnce(async () => {
    client.updateConnection('localhost', 9000);
    await client.describeNotebook('new');
    return { status: 404, headers: {}, text: 'expired' };
  });
  await expect(client.renameNotebook('old', 'name')).rejects.toThrow('expired');
  await client.describeNotebook('next');
  expect(request.mock.calls.at(-1)![0].url).toBe('http://localhost:9000/mcp');
  expect(methods().filter(method => method === 'initialize')).toHaveLength(2);
});

it('discards stale notebook lists even though dispatched writes retain their outcomes', async () => {
  const client = new NotebookLMHttpAdapter('localhost', 8000);
  await client.describeNotebook('a');
  request.mockImplementationOnce(async () => {
    client.updateConnection('localhost', 9000);
    return response({ content: [{ type: 'text', text: '[{"id":"old"}]' }] });
  });
  await expect(client.listNotebooks()).rejects.toThrow('connection changed');
});
