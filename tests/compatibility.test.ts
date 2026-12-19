import { expect, it, vi } from 'vitest';
import { migrateSettings } from '../src/types';
import { AIDelegatedQuery } from '../src/core/application/use-cases/ai-delegated-query';
import type { INotebookLMClient } from '../src/core/domain/interfaces';

it('preserves legacy opt-outs and the selected external MCP endpoint', () => {
  const saved = {
    zettelkastenFolder: 'Folder', includeMetadata: false, includeFrontmatter: true,
    mcpHost: 'localhost', mcpPort: 9001, autoStartServer: false,
    selectedNotebookId: 'selected',
  };
  expect(migrateSettings(saved)).toMatchObject(saved);
});

it('keeps question generation and synthesis delegated to the caller', async () => {
  const queryNotebook = vi.fn(async (_id: string, question: string) => ({ response: 'answer ' + question }));
  const useCase = new AIDelegatedQuery({ queryNotebook } as unknown as INotebookLMClient);
  const generate = vi.fn()
    .mockResolvedValueOnce('First question?\nNext question?')
    .mockResolvedValueOnce('summary');
  const result = await useCase.execute('selected', 'overview', generate);
  expect(queryNotebook.mock.calls).toEqual([['selected', 'First question?'], ['selected', 'Next question?']]);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(generate.mock.calls[1][0]).toContain('answer Next question?');
  expect(result.synthesis).toBe('summary');
});
