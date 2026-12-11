export { main, parseArgs } from './main.js';
export type { CliIo } from './main.js';
export { scaffold, normalizeId } from './scaffold.js';
export type { ScaffoldOptions, ScaffoldResult } from './scaffold.js';
export { install, list, remove, pluginTargets, describePermission } from './install.js';
export type {
  InstallInfo,
  InstallOptions,
  InstallResult,
  ListedPlugin,
  ListResult,
  PermissionLine,
  PluginTargets,
  RemoveResult,
} from './install.js';
export { doctor, formatDoctor } from './doctor.js';
export type { Check, CheckStatus, DoctorOptions, DoctorResult } from './doctor.js';
