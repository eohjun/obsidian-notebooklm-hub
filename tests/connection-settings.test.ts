import { expect, it, vi } from 'vitest';
import { NotebookLMHubSettingTab } from '../src/views/settings-tab';
import { QueueService } from '../src/core/application/services/queue-service';
import { DEFAULT_SETTINGS } from '../src/types';

const inputs = new Map<string, (value: string) => void>();
const buttons = new Map<string, () => Promise<void>>();

vi.mock('obsidian', () => ({
  PluginSettingTab: class {},
  Notice: class {},
  Setting: class {
    name = '';
    setName(name: string) { this.name = name; return this; }
    setDesc() { return this; }
    addToggle() { return this; }
    addText(setup: (field: this) => void) { setup(this); return this; }
    setPlaceholder() { return this; }
    setValue() { return this; }
    onChange(change: (value: string) => void) { inputs.set(this.name, change); return this; }
    addButton(setup: (button: this) => void) { setup(this); return this; }
    setButtonText() { return this; }
    setDisabled() { return this; }
    onClick(click: () => Promise<void>) { buttons.set(this.name, click); return this; }
  },
}));

it('saves a complete host and port together only when idle and explicitly applied', async () => {
  const settings = { ...DEFAULT_SETTINGS };
  const queueService = new QueueService();
  const saveSettings = vi.fn(async () => {});
  const tab = new NotebookLMHubSettingTab({} as never, { settings, queueService, saveSettings } as never);
  tab.containerEl = { empty() {}, createEl() {} } as unknown as HTMLElement;
  tab.display();
  const port = inputs.get('MCP server port')!;
  inputs.get('MCP server host')!('localhost');
  for (const prefix of ['9', '90', '900', '9000']) port(prefix);
  expect(saveSettings).not.toHaveBeenCalled();
  expect(settings).toEqual(DEFAULT_SETTINGS);

  const apply = buttons.get('Apply server address')!;
  queueService.add({ path: 'a', title: 'a', content: 'test' });
  await queueService.processAll(apply);
  expect(saveSettings).not.toHaveBeenCalled();
  expect(settings).toEqual(DEFAULT_SETTINGS);
  for (const invalid of ['9000x', '0', '65536']) {
    port(invalid);
    await apply();
  }
  expect(saveSettings).not.toHaveBeenCalled();
  port('9000');
  await apply();
  expect(saveSettings).toHaveBeenCalledTimes(1);
  expect(settings).toMatchObject({ mcpHost: 'localhost', mcpPort: 9000 });

  saveSettings.mockRejectedValueOnce(new Error('save failed'));
  port('9001');
  await apply();
  expect(settings.mcpPort).toBe(9000);
});

it.each([true, false])('blocks sends until the address save settles (success=%s)', async success => {
  const settings = { ...DEFAULT_SETTINGS };
  const queueService = new QueueService();
  const note = queueService.add({ path: 'a', title: 'a', content: 'test' });
  let settle!: () => void;
  const saveSettings = () => new Promise<void>((resolve, reject) => {
    settle = () => success ? resolve() : reject(new Error('save failed'));
  });
  const tab = new NotebookLMHubSettingTab({} as never, { settings, queueService, saveSettings } as never);
  tab.containerEl = { empty() {}, createEl() {} } as unknown as HTMLElement;
  tab.display();
  inputs.get('MCP server port')!('9000');
  const saving = buttons.get('Apply server address')!();
  const send = vi.fn(async () => {});
  await expect(queueService.processAll(send)).rejects.toThrow('server address');
  expect(note.status).toBe('pending');
  expect(send).not.toHaveBeenCalled();
  settle();
  await saving;
  expect(settings.mcpPort).toBe(success ? 9000 : DEFAULT_SETTINGS.mcpPort);
  expect(await queueService.processAll(send)).toEqual({ sent: 1, failed: 0 });
  expect(send).toHaveBeenCalledTimes(1);
});
