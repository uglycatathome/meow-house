import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { generatePassword, hashPassword, verifyPassword } from '../../../packages/core/src/auth/passwords.ts';
import { SessionStore, sessionFilePath } from '../../../packages/core/src/auth/sessions.ts';
import { ensureBootstrapAdmin } from '../../../packages/core/src/auth/bootstrap.ts';
import { rm } from 'node:fs/promises';
import { ConfigStore } from '../../../packages/core/src/config/configStore.ts';
import { makeTempRoot, seedFromExamples } from '../helpers.ts';

/** 一份能加载的最小配置：示例配置拿掉 users.md（就是为了测「首次启动无用户」）。 */
async function emptyHouse(prefix: string) {
  const paths = await makeTempRoot(prefix);
  await seedFromExamples(paths);
  await rm(path.join(paths.config, 'users.md'), { force: true });
  const store = new ConfigStore({ paths, secret: 'test-master' });
  await store.loadAll();
  return { paths, store };
}

describe('口令散列', () => {
  it('密文自带上参数，验得回原文', () => {
    const stored = hashPassword('correct horse battery staple');
    expect(stored.split('$')).toHaveLength(6);
    expect(stored.startsWith('scrypt$16384$8$1$')).toBe(true);
    expect(verifyPassword('correct horse battery staple', stored)).toBe(true);
  });

  it('错密码、坏格式、空盐一律 false，不抛错', () => {
    const stored = hashPassword('right');
    expect(verifyPassword('wrong', stored)).toBe(false);
    expect(verifyPassword('right', 'scrypt$1$2$3$4')).toBe(false);
    expect(verifyPassword('right', 'md5$whatever')).toBe(false);
    expect(verifyPassword('right', 'scrypt$16384$8$1$$')).toBe(false);
  });

  it('同一个密码两次散列结果不同（盐是随机的）', () => {
    expect(hashPassword('same')).not.toBe(hashPassword('same'));
  });

  it('生成的临时密码长度受控且不带 URL 不安全字符', () => {
    const password = generatePassword();
    expect(password).toHaveLength(16);
    expect(password).not.toMatch(/[+/=]/);
  });
});

describe('SessionStore', () => {
  it('建立会话后能读回，落盘的文件也能重新加载', async () => {
    const paths = await makeTempRoot('meow-session-');
    const file = sessionFilePath(paths);
    const store = new SessionStore(file);
    const { sid, expiresAt } = await store.create({ username: 'owner', role: 'admin' });
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());

    expect(store.read(sid)).toMatchObject({ username: 'owner', role: 'admin' });

    const reloaded = new SessionStore(file);
    await reloaded.load();
    expect(reloaded.read(sid)).toMatchObject({ username: 'owner' });
    expect(path.dirname(file)).toBe(paths.runtime);
  });

  it('过期的会话读不到，也从表里删掉', async () => {
    const paths = await makeTempRoot('meow-session-');
    const store = new SessionStore(sessionFilePath(paths));
    const { sid } = await store.create({ username: 'owner', role: 'admin' }, new Date('2026-01-01T00:00:00Z'));

    expect(store.read(sid, new Date('2026-02-01T00:00:00Z'))).toBeUndefined();
    expect(store.read(sid, new Date('2026-02-01T00:00:00Z'))).toBeUndefined();
  });

  it('销毁与清理：登录态失效后不可复用', async () => {
    const paths = await makeTempRoot('meow-session-');
    const store = new SessionStore(sessionFilePath(paths));
    const a = await store.create({ username: 'a', role: 'member' });
    await store.destroy(a.sid);
    expect(store.read(a.sid)).toBeUndefined();

    await store.create({ username: 'b', role: 'member' }, new Date('2026-01-01T00:00:00Z'));
    expect(await store.prune(new Date('2026-02-01T00:00:00Z'))).toBe(1);
  });
});

describe('ensureBootstrapAdmin', () => {
  it('首次启动建 owner 并返回一次性密码，密码能验', async () => {
    const { paths, store } = await emptyHouse('meow-boot-');

    const result = await ensureBootstrapAdmin({ store, paths });

    expect(result.created).toBe(true);
    const users = store.getUsers();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ username: 'owner', role: 'admin', status: 'active' });
    expect(verifyPassword(result.password!, users[0]!.password)).toBe(true);
  });

  it('已经有用户时不覆盖，也不生成密码', async () => {
    const { paths, store } = await emptyHouse('meow-boot-');
    await store.saveUsers([
      {
        username: 'me',
        display_name: '我',
        role: 'admin',
        password: hashPassword('existing-pass'),
        status: 'active',
        created_at: new Date().toISOString(),
      },
    ]);

    const result = await ensureBootstrapAdmin({ store, paths });

    expect(result).toEqual({ created: false });
    expect(store.getUsers().map((user) => user.username)).toEqual(['me']);
  });
});
