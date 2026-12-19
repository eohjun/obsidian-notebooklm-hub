import { expect, it, vi } from 'vitest';
import { QueueService } from '../src/core/application/services/queue-service';
import NotebookLMHubPlugin from '../src/main';
import { MainView } from '../src/views/main-view';
import { QueueTab } from '../src/views/tabs/queue-tab';

vi.mock('obsidian', () => ({
  Plugin: class {}, ItemView: class {}, Notice: class {}, Modal: class {},
  PluginSettingTab: class {}, normalizePath: (path: string) => path,
}));

function note(path: string) {
  return { path, title: path, content: 'test' };
}

it('queues only the target subtree in vault order with one UI notification', async () => {
  const files = Array.from({ length: 100 }, (_, i) => ({
    path: 'Notes/sub/' + i + '.md', extension: 'md', basename: '202612190000-' + i,
  }));
  const sibling = { ...files[0], path: 'Notes-old/private.md' };
  const queue = new QueueService();
  const listener = vi.fn();
  queue.on(listener);
  const plugin = Object.assign(Object.create(NotebookLMHubPlugin.prototype), {
    app: { vault: { getMarkdownFiles: () => [...files, sibling] } },
    settings: { zettelkastenFolder: 'Notes' },
    getNoteData: vi.fn(async file => note(file.path)),
    queueService: queue, activateView: vi.fn(), updateStatusBar: vi.fn(),
  });
  await plugin.sendAllPermanentNotes();
  expect(listener).toHaveBeenCalledTimes(1);
  expect(plugin.getNoteData).toHaveBeenCalledTimes(100);
  expect(queue.getAll().map(item => item.id)).toEqual(files.map(f => f.path));
});

it('does not retain queue listeners after tab switches', () => {
  const queue = new QueueService();
  const updateList = vi.fn();
  const tab = Object.assign(new QueueTab({} as never, queue, {} as never), {
    renderToolbar: vi.fn(), renderFooter: vi.fn(), toggleProcessingUI: vi.fn(), updateList,
  });
  const parent = { createDiv: () => parent, empty: vi.fn() };
  const view = Object.assign(Object.create(MainView.prototype), { contentContainer: parent, queueTab: tab });
  view.renderTab('queue');
  view.renderTab('chat');
  view.renderTab('queue');
  updateList.mockClear();
  queue.add(note('a'));
  expect(updateList).toHaveBeenCalledTimes(1);
  view.renderTab('chat');
  queue.add(note('b'));
  expect(updateList).toHaveBeenCalledTimes(1);
});

it('skips removed notes and keeps a replacement pending during an in-flight send', async () => {
  const queue = new QueueService();
  queue.addBatch([note('a'), note('b'), note('c')]);
  const sender = vi.fn(async item => {
    if (item.path === 'a') {
      queue.remove('b');
      queue.add({ ...item, content: 'replacement' });
    }
  });
  expect(await queue.processAll(sender)).toEqual({ sent: 2, failed: 0 });
  expect(sender.mock.calls.map(([item]) => item.path)).toEqual(['a', 'c']);
  expect(queue.getByStatus('pending').map(item => item.note.content)).toEqual(['replacement']);
});

it('prevents overlapping sends and releases processing state after a callback failure', async () => {
  const queue = new QueueService();
  queue.addBatch([note('a'), note('b')]);
  const first = queue.processAll(async () => {}, () => { throw new Error('callback'); });
  const second = vi.fn();
  await Promise.all([
    expect(first).rejects.toThrow('callback'),
    expect(queue.processAll(second)).rejects.toThrow('processing'),
  ]);
  expect(second).not.toHaveBeenCalled();
  expect(queue.isProcessing).toBe(false);
  expect(queue.pendingCount).toBe(1);
});

it('keeps prepared notes after a read failure and does not send any automatically', async () => {
  const queue = new QueueService();
  const plugin = Object.assign(Object.create(NotebookLMHubPlugin.prototype), {
    app: { vault: { getMarkdownFiles: () => ['a', 'b'] } },
    isPermanentNote: () => true, queueService: queue,
    getNoteData: vi.fn().mockResolvedValueOnce(note('a')).mockRejectedValueOnce(new Error('read error')),
  });
  await expect(plugin.sendAllPermanentNotes()).rejects.toThrow('read error');
  expect(queue.getByStatus('pending').map(item => item.id)).toEqual(['a']);
});

it('honors stop after the current send and permits resuming the remainder', async () => {
  const queue = new QueueService();
  queue.addBatch([note('a'), note('b')]);
  expect(await queue.processAll(async () => queue.requestStop())).toEqual({ sent: 1, failed: 0 });
  expect(queue.getByStatus('pending').map(item => item.id)).toEqual(['b']);
  expect(await queue.processAll(async () => {})).toEqual({ sent: 1, failed: 0 });
});

it('restores Send All on a reopened Queue view when another view started the send', async () => {
  const queue = new QueueService();
  queue.add(note('a'));
  let finish!: () => void;
  const processing = queue.processAll(() => new Promise<void>(resolve => { finish = resolve; }));
  const send = { style: { display: '' } };
  const stop = { style: { display: 'none' } };
  const parent = {
    createDiv: () => parent,
    querySelector: (selector: string) => selector.includes('send-btn') ? send : stop,
  };
  const tab = new QueueTab({} as never, queue, {} as never);
  Object.assign(tab, { renderToolbar: vi.fn(), renderFooter: vi.fn(), updateList: vi.fn() });
  tab.render(parent as unknown as HTMLElement);
  expect([send.style.display, stop.style.display]).toEqual(['none', '']);
  finish();
  await processing;
  expect([send.style.display, stop.style.display]).toEqual(['', 'none']);
  tab.destroy();
});
