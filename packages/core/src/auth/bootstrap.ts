import path from 'node:path';
import type { ConfigStore } from '../config/configStore.js';
import { usersFileSchema, type UserConfig } from '../config/schemas.js';
import { readMd } from '../lib/mdFile.js';
import type { HousePaths } from '../paths.js';
import { generatePassword, hashPassword } from './passwords.js';

export interface BootstrapResult {
  created: boolean;
  /** 只在新建时返回一次，控制台打印完就该忘掉 */
  password?: string;
}

/**
 * 首次启动建管理员。
 *
 * **只在 `config/users.md` 不存在时动手。** 文件存在但坏掉必须抛错：
 * 悄悄当成「没有用户」会覆盖掉人家已有的账号，那是不可逆的事故。
 */
export async function ensureBootstrapAdmin(opts: {
  store: ConfigStore;
  paths: HousePaths;
  now?: Date;
}): Promise<BootstrapResult> {
  try {
    const { data } = await readMd(path.join(opts.paths.config, 'users.md'));
    const users = usersFileSchema.parse(data).users;
    if (users.length > 0) return { created: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }

  const password = generatePassword();
  const user: UserConfig = {
    username: 'owner',
    display_name: '主人',
    role: 'admin',
    password: hashPassword(password),
    status: 'active',
    created_at: (opts.now ?? new Date()).toISOString(),
  };

  await opts.store.saveUsers([user]);
  return { created: true, password };
}
