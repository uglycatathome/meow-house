/** 仓位建议快照的读取与拼句，action 推送和 /api/invest/position 共用本文件。 */

export const POSITION_FIELDS = [
  'as_of', 'regime', 'regime_label', 'temperature', 'zone', 'zone_label',
  'equity', 'dividend', 'bond', 'previous_as_of', 'previous_equity',
  'change_pp', 'drivers', 'model_version',
] as const;

export type Regime = 'bull' | 'bear';
export type TemperatureZone = 'cold' | 'normal' | 'hot';

export interface PositionDriver {
  code: string;
  label: string;
}

export interface PositionSnapshot {
  as_of: string;
  regime: Regime;
  regime_label: string;
  temperature: number;
  zone: TemperatureZone;
  zone_label: string;
  equity: number;
  dividend: number;
  bond: number;
  previous_as_of: string;
  previous_equity: number;
  change_pp: number;
  drivers: PositionDriver[];
  model_version: string;
}

const AS_OF = /^\d{4}-\d{2}-\d{2}$/;
export const LABELS: Record<Regime, string> = { bull: '牛市', bear: '熊市' };
export const ZONE_LABELS: Record<TemperatureZone, string> = {
  cold: '冷', normal: '正常', hot: '热',
};
const LEG_LABELS = {
  equity: '权益（主动混合基金）',
  dividend: '红利低波',
  bond: '债券（中证全债）',
} as const;

function zoneOf(temperature: number): TemperatureZone {
  if (temperature <= 25) return 'cold';
  if (temperature >= 70) return 'hot';
  return 'normal';
}

/** 白名单 + 枚举 + 三腿整数和为 100 + 变化量与上周一致，任一不符都拒绝发布。 */
export function parsePosition(raw: unknown): PositionSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('仓位快照格式非法');
  }
  const value = raw as Record<string, unknown>;
  const extra = Object.keys(value).filter(
    (key) => !(POSITION_FIELDS as readonly string[]).includes(key),
  );
  if (extra.length > 0) throw new Error(`仓位快照包含非公开字段: ${extra.join(', ')}`);
  for (const field of POSITION_FIELDS) {
    if (!(field in value)) throw new Error(`仓位快照缺少字段: ${field}`);
  }
  if (typeof value.as_of !== 'string' || !AS_OF.test(value.as_of)) {
    throw new Error('仓位快照 as_of 格式非法');
  }
  if (typeof value.previous_as_of !== 'string' || !AS_OF.test(value.previous_as_of)) {
    throw new Error('仓位快照 previous_as_of 格式非法');
  }
  const regime = value.regime as string;
  if (regime !== 'bull' && regime !== 'bear') {
    throw new Error(`仓位快照 regime 非法: ${regime}`);
  }
  if (value.regime_label !== LABELS[regime]) {
    throw new Error('仓位快照 regime_label 与 regime 不一致');
  }
  const temperature = value.temperature as number;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) ||
      temperature < 0 || temperature > 100) {
    throw new Error(`仓位快照温度非法: ${String(value.temperature)}`);
  }
  const zone = value.zone as string;
  if (zone !== 'cold' && zone !== 'normal' && zone !== 'hot') {
    throw new Error(`仓位快照挡位非法: ${zone}`);
  }
  if (value.zone_label !== ZONE_LABELS[zone] || zone !== zoneOf(temperature)) {
    throw new Error('仓位快照挡位与数值不一致');
  }
  for (const leg of ['equity', 'dividend', 'bond', 'previous_equity', 'change_pp'] as const) {
    if (!Number.isInteger(value[leg])) {
      throw new Error(`仓位快照 ${leg} 必须是整数: ${String(value[leg])}`);
    }
  }
  const eq = value.equity as number;
  const div = value.dividend as number;
  const bond = value.bond as number;
  if (eq < 0 || eq > 100 || div < 0 || div > 100 || bond < 0 || bond > 100) {
    throw new Error('仓位快照权重越界');
  }
  if (eq + div + bond !== 100) {
    throw new Error(`仓位快照三腿之和必须为 100: ${eq + div + bond}`);
  }
  if (value.change_pp !== eq - (value.previous_equity as number)) {
    throw new Error('仓位快照 change_pp 与上周不一致');
  }
  if (!Array.isArray(value.drivers) || value.drivers.length === 0) {
    throw new Error('仓位快照 drivers 必须是非空数组');
  }
  for (const driver of value.drivers) {
    if (!driver || typeof driver !== 'object' ||
        typeof (driver as PositionDriver).code !== 'string' ||
        typeof (driver as PositionDriver).label !== 'string') {
      throw new Error('仓位快照 drivers 格式非法');
    }
  }
  if (typeof value.model_version !== 'string' || value.model_version.length === 0) {
    throw new Error('仓位快照 model_version 非法');
  }
  return {
    as_of: value.as_of,
    regime,
    regime_label: LABELS[regime],
    temperature,
    zone,
    zone_label: ZONE_LABELS[zone],
    equity: eq,
    dividend: div,
    bond,
    previous_as_of: value.previous_as_of,
    previous_equity: value.previous_equity as number,
    change_pp: value.change_pp as number,
    drivers: value.drivers as PositionDriver[],
    model_version: value.model_version,
  };
}

/** 与周报「建议仓位」同源的四行正文；数字全部来自快照，AI 不改数字。 */
export function positionBody(position: PositionSnapshot): string {
  const lines = [
    `仓位建议（${position.as_of}，周频）`,
    `${position.regime_label} · 温度 ${position.temperature.toFixed(1)}（${position.zone_label}）`,
    `${LEG_LABELS.equity}  ${position.equity}%`,
    `${LEG_LABELS.dividend}  ${position.dividend}%`,
    `${LEG_LABELS.bond}  ${position.bond}%`,
  ];
  const head = `上周 权益 ${position.previous_equity}% → 本周 ${position.equity}%`;
  if (position.change_pp === 0) {
    lines.push(`${head}（维持不变）`);
  } else {
    const verb = position.change_pp > 0 ? '加' : '减';
    lines.push(`${head}（${verb} ${Math.abs(position.change_pp)}pp：` +
      `${position.drivers.map((item) => item.label).join('；')}）`);
  }
  return lines.join('\n');
}
