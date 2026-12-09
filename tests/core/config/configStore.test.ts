import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigStore } from '../../../packages/core/src/config/configStore.ts';
import { encryptSecret } from '../../../packages/core/src/config/secrets.ts';
import { saveSubscription } from '../../../packages/core/src/config/subscriptions.ts';
import { makeTempRoot } from '../helpers.ts';

const MASTER = 'test-master';

async function writeConfig(root: string, name: string, front: string, body = ''): Promise<void> {
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(path.join(root, 'config', name), `---\n${front}\n---\n${body}`, 'utf8');
}

describe('ConfigStore', () => {
  it('加载 providers 并解析密钥，列表里只给掩码', async () => {
    const paths = await makeTempRoot('meow-test-cfg-');
    const key = encryptSecret('sk-abcdef123456', MASTER);
    await writeConfig(
      paths.root,
      'providers.md',
      [
        'schema: 1',
        'kind: providers',
        'providers:',
        '  - id: deepseek',
        '    base_url: https://api.deepseek.com/v1',
        `    api_key_enc: "${key}"`,
        '    default_model: deepseek-chat',
        '    enabled: true',
        '    limits: { rpm: 60, timeoutSec: 120 }',
      ].join('\n'),
    );
    await writeConfig(
      paths.root,
      'channels.md',
      [
        'schema: 1',
        'kind: channels',
        'channels:',
        '  - id: news-feed',
        '    title: 新闻素材',
        '    zone: inbox',
        '    retention: short',
        '  - id: daily-digest',
        '    title: 每日要闻',
        '    zone: channels',
        '    retention: normal',
        '    subscribable: true',
      ].join('\n'),
    );

    const store = new ConfigStore({ paths, secret: MASTER });
    await store.loadAll();

    expect(store.getChannels().map((c) => c.id)).toEqual(['news-feed', 'daily-digest']);
    expect(store.listProviders()[0]!.apiKeyMasked).toBe('sk-****3456');
    expect(store.listProviders()[0]!.configured).toBe(true);
    expect(store.resolveProvider('deepseek').apiKey).toBe('sk-abcdef123456');
  });

  it('解密失败不算致命：列表标 configured=false，接口不整体 500', async () => {
    const paths = await makeTempRoot('meow-test-cfg-');
    await writeConfig(
      paths.root,
      'providers.md',
      [
        'schema: 1',
        'kind: providers',
        'providers:',
        '  - id: placeholder',
        '    base_url: https://api.example.com/v1',
        '    api_key_enc: REPLACE_WITH_ENCRYPTED_KEY',
        '    default_model: example',
      ].join('\n'),
    );
    await writeConfig(
      paths.root,
      'channels.md',
      ['schema: 1', 'kind: channels', 'channels:', '  - id: c1', '    title: 频道', '    zone: channels', '    retention: normal'].join('\n'),
    );

    const store = new ConfigStore({ paths, secret: MASTER });
    await store.loadAll();
    expect(store.listProviders()[0]).toMatchObject({ configured: false, api_key_enc: '***' });
    expect(() => store.resolveProvider('placeholder')).toThrow(/不支持的密文格式|MEOW_SECRET/);
  });

  it('配置非法时拒绝加载', async () => {
    const paths = await makeTempRoot('meow-test-cfg-');
    // 用数组拼接代替内联换行：单引号字符串里内联 YAML 时，
    // 边界门禁的 Windows 路径规则会把「键名 + 冒号 + 转义换行」误判成盘符路径。
    await writeConfig(
      paths.root,
      'channels.md',
      ['schema: 1', 'kind: channels', 'channels:', '  - id: ""'].join('\n'),
    );
    const store = new ConfigStore({ paths, secret: MASTER });
    await expect(store.loadAll()).rejects.toThrow();
  });

  it('可选文件缺失视为未配置，必需文件缺失才抛错', async () => {
    const paths = await makeTempRoot('meow-test-cfg-');
    await writeConfig(
      paths.root,
      'providers.md',
      ['schema: 1', 'kind: providers', 'providers:', '  - id: p', '    base_url: https://api.example.com/v1', '    api_key_enc: x', '    default_model: m'].join('\n'),
    );
    const missing = new ConfigStore({ paths, secret: MASTER });
    await expect(missing.loadAll()).rejects.toThrow();

    await writeConfig(
      paths.root,
      'channels.md',
      ['schema: 1', 'kind: channels', 'channels:', '  - id: c1', '    title: 频道', '    zone: channels', '    retention: normal'].join('\n'),
    );
    const store = new ConfigStore({ paths, secret: MASTER });
    await store.loadAll();
    expect(store.getSources()).toEqual([]);
    expect(store.getUsers()).toEqual([]);
    expect(store.getDeliverers()).toEqual([]);
    expect(store.getSubscriptions()).toEqual([]);
    expect(() => store.getSite()).toThrow('配置尚未加载');
  });

  it('写入前快照、历史可查、可回滚', async () => {
    const paths = await makeTempRoot('meow-test-cfg-');
    await writeConfig(
      paths.root,
      'channels.md',
      ['schema: 1', 'kind: channels', 'channels:', '  - id: c1', '    title: 旧标题', '    zone: channels', '    retention: normal'].join('\n'),
    );
    await writeConfig(
      paths.root,
      'providers.md',
      ['schema: 1', 'kind: providers', 'providers:', '  - id: p', '    base_url: https://api.example.com/v1', '    api_key_enc: x', '    default_model: m'].join('\n'),
    );

    const store = new ConfigStore({ paths, secret: MASTER });
    await store.loadAll();
    await store.saveChannels([{ id: 'c1', title: '新标题', zone: 'channels', retention: 'normal' }]);

    const history = await store.history('channels');
    expect(history).toHaveLength(1);
    expect(store.getChannel('c1')!.title).toBe('新标题');

    await store.restore('channels', history[0]!);
    expect(store.getChannel('c1')!.title).toBe('旧标题');
  });

  it('订阅保存校验频道、渠道与邮箱格式', async () => {
    const paths = await makeTempRoot('meow-test-cfg-');
    await writeConfig(
      paths.root,
      'channels.md',
      ['schema: 1', 'kind: channels', 'channels:', '  - id: c1', '    title: 频道', '    zone: channels', '    retention: normal'].join('\n'),
    );
    await writeConfig(
      paths.root,
      'providers.md',
      ['schema: 1', 'kind: providers', 'providers:', '  - id: p', '    base_url: https://api.example.com/v1', '    api_key_enc: x', '    default_model: m'].join('\n'),
    );
    await writeConfig(
      paths.root,
      'deliverers.md',
      [
        'schema: 1',
        'kind: deliverers',
        'deliverers:',
        '  - id: smtp1',
        '    type: smtp',
        '    options: { host: smtp.example.com, user: bot, pass_enc: enc }',
      ].join('\n'),
    );

    const store = new ConfigStore({ paths, secret: MASTER });
    await store.loadAll();

    await expect(
      saveSubscription(store, { username: 'u', enabled: true, channels: ['nope'], profile: '', deliverer: 'smtp1', target: 'a@b.co', maxItemsPerChannel: 0, maxItemsTotal: 0 }),
    ).rejects.toThrow('不存在的频道');

    await expect(
      saveSubscription(store, { username: 'u', enabled: true, channels: ['c1'], profile: '', deliverer: 'smtp1', target: 'not-an-email', maxItemsPerChannel: 0, maxItemsTotal: 0 }),
    ).rejects.toThrow('必须是邮箱');

    await saveSubscription(store, { username: 'u', enabled: true, channels: ['c1'], profile: '', deliverer: 'smtp1', target: 'a@b.co', maxItemsPerChannel: 0, maxItemsTotal: 0 });
    expect(store.getSubscription('u')!.target).toBe('a@b.co');
  });
});
