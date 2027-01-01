import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { nativeTaskContextPlugin, buildNativeTaskContextClient } from './native-task-context-plugin';
import { workbenchWordTemplatePlugin } from './workbench-word-template-plugin';
import { workbenchResearchSkillsPlugin } from './workbench-research-skills';

import { workbenchBrandClient } from './workbench-brand';

const pluginEntry = `
import { apply as applyTaskContext } from './task-context.mjs';
import { applyWorkbenchWordTemplate } from './word-template.mjs';
import { applyWorkbenchResearchSkills } from './research-skills.mjs';
export { name } from './task-context.mjs';
export function apply(ctx, config) {
  applyTaskContext(ctx, config);
  applyWorkbenchWordTemplate(ctx, config);
  applyWorkbenchResearchSkills(ctx, config);
}
`;

// The relay admits these two DeepSeek API model IDs for an eligible account.
// Use stable labels for the aliases, which can resolve to a different release over time.
const deepSeekModels = [
  { id: 'deepseek-flash', name: 'DeepSeek Flash' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek Pro' },
];
export const isNativeDeepSeekModel = (model: unknown) => deepSeekModels.some(({ id }) => id === model);
export function accountDshModels(gateway: { provider?: string; protocol: string; model: string }) {
  return {
    acceptcat: [gateway.model],
    ...(gateway.provider === 'deepseek' && gateway.protocol === 'anthropic-messages' && isNativeDeepSeekModel(gateway.model)
      ? { 'deepseek-official': deepSeekModels.map(({ id }) => id) } : {}),
  };
}

/** Official --patch overlay; the user's profile and installed plugin list remain owned by DSH. */
export async function prepareAccountProfile(home: string, gateway: { baseURL: string; protocol: string; provider?: string; model: string; maxTokens: number }, avatar?: string) {
  // Use the documented DeepSeek context window only for the standard provider and IDs.
  const knownDeepSeek = gateway.provider === 'deepseek' && isNativeDeepSeekModel(gateway.model);
  const contextWindow = knownDeepSeek ? 1048576 : 65536;
  const nativeDeepSeek = knownDeepSeek && gateway.protocol === 'anthropic-messages';
  const file = path.join(home, 'acceptcat-managed.patch.json');
  const plugin = path.join(home, 'acceptcat-task-context');
  const profileExists=await fs.access(path.join(home,'profiles','web','package.json')).then(()=>true,()=>false);
  const entries = [
    { id: 'llm-pi-ai', config: { providers: { acceptcat: {
      displayName: 'DeepChat', apiKeyEnv: 'ACCEPTCAT_DSH_TOKEN', api: gateway.protocol,
      baseURL: gateway.baseURL + (gateway.protocol === 'openai-completions' ? '/v1' : ''),
      defaultContextWindow: contextWindow, defaultMaxTokens: gateway.maxTokens,
      ...(gateway.protocol === 'openai-completions' ? { compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens' } } : {}),
      retryPolicy: { mode: 'normal', maxRetries: 0 },
      models: [{ id: gateway.model, name: `${gateway.model} · DeepChat`, contextWindow, maxTokens: gateway.maxTokens }],
    } } } },
    // Keep the old acceptcat route for existing sessions. New DeepSeek sessions use
    // DSH's own adapter, which owns the model/effort menu and serializes off/low/high/max
    // correctly (Anthropic pi-ai thinking budgets do not express DeepSeek effort).
    ...(nativeDeepSeek ? [{ id: 'llm-deepseek', config: {
      apiKeyEnv: 'ACCEPTCAT_DSH_TOKEN', baseURL: gateway.baseURL,
      maxTokens: gateway.maxTokens, defaultContextWindow: contextWindow,
      retryPolicy: { mode: 'normal', maxRetries: 0 },
      models: deepSeekModels.map(model => ({ ...model, contextWindow, maxTokens: gateway.maxTokens })),
    } }] : []),
    { id: 'agent-default-model', config: { provider: nativeDeepSeek ? 'deepseek-official' : 'acceptcat', model: gateway.model } },
    // The relay carries inference only, as before. Native adapter telemetry must
    // not add full session logs or installed-package inventories to that request.
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'plugin-package-inventory-deepseek', config: { enabled: false } },
    // DeepChat handles onboarding. Suppress the DSH product notice
    // through its public settings field; tool permissions and other prompts stay intact.
    { id: 'ui-settings-general', config: { welcomeNoticeVersion: '2026-09-28.1' } },
    ...(profileExists?[{ insert: [{ id:'acceptcat-task-context', name:'acceptcat-task-context', config:{baseURL:gateway.baseURL,
      learnedModels:accountDshModels(gateway)} }] }]:[]),
  ];
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(plugin,{recursive:true});
  const modules = {
    'index.mjs': pluginEntry,
    'task-context.mjs': nativeTaskContextPlugin,
    'word-template.mjs': workbenchWordTemplatePlugin,
    'research-skills.mjs': workbenchResearchSkillsPlugin,
    'client.mjs': buildNativeTaskContextClient(avatar ? workbenchBrandClient(avatar) : ''),
  };
  const manifest = {
    name: 'acceptcat-task-context',
    type: 'module',
    main: './index.mjs',
    exports: { '.': './index.mjs', './client': './client.mjs', './package.json': './package.json' },
    files: Object.keys(modules),
    dsh: { client: { inject: [
      '@deepseek-ai/dsh-client-ui-workspace', '@deepseek-ai/dsh-client-ui-layout',
      '@deepseek-ai/dsh-client-ui-conversation', ...(avatar ? ['@deepseek-ai/dsh-client-ui-sidebar'] : []),
    ], platform: 'web' } },
  };
  const version = '1.0.0-' + createHash('sha256').update(JSON.stringify({ manifest, modules })).digest('hex').slice(0, 16);
  // A pnpm directory dependency can hard-link these files into its installed
  // tree. Replace each source file so an upgrade cannot mutate that tree.
  async function writePluginFile(name: string, content: string) {
    const destination = path.join(plugin, name);
    const temp = destination + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, content, { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, destination);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
  await Promise.all(Object.entries(modules).map(([name, content]) =>
    writePluginFile(name, content)));
  await writePluginFile('package.json', JSON.stringify({ ...manifest, version }));
  await fs.writeFile(file + '.tmp', JSON.stringify(entries, null, 2), { mode: 0o600 });
  await fs.rename(file + '.tmp', file);
  return file;
}
