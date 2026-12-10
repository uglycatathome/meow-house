export const PUBLIC_FIELDS = ['as_of', 'market_state', 'label'] as const;
export const TEMPERATURE_FIELDS = [
  'as_of', 'temperature', 'zone', 'label', 'dist_to_top', 'dist_to_bottom',
  'position_percentile', 'median_temp', 'close', 'range_high', 'range_low',
] as const;

export type MarketState = 'bull' | 'bear';
export type TemperatureZone = 'cold' | 'normal' | 'hot';

export interface PublicMarketState {
  as_of: string;
  market_state: MarketState;
  label: string;
}

export interface PublicTemperature {
  as_of: string;
  temperature: number;
  zone: TemperatureZone;
  label: string;
  dist_to_top: number;
  dist_to_bottom: number;
  position_percentile: number;
  median_temp: number;
  close: number;
  range_high: number;
  range_low: number;
}

export const LABELS: Record<MarketState, string> = { bull: '牛市', bear: '熊市' };
export const ZONE_LABELS: Record<TemperatureZone, string> = {
  cold: '冷', normal: '正常', hot: '热',
};
export const COLD_MAX = 25;
export const HOT_MIN = 70;

const AS_OF = /^\d{4}-\d{2}-\d{2}$/;

/** 公开快照只允许三个字段和两个枚举值，任何多余信息一律拒绝。 */
export function parsePublicState(raw: unknown): PublicMarketState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('市场环境快照格式非法');
  }
  const value = raw as Record<string, unknown>;
  const extra = Object.keys(value).filter((key) => !(PUBLIC_FIELDS as readonly string[]).includes(key));
  if (extra.length > 0) {
    throw new Error(`市场环境快照包含非公开字段: ${extra.join(', ')}`);
  }
  for (const field of PUBLIC_FIELDS) {
    const current = value[field];
    if (typeof current !== 'string' || current.length === 0) {
      throw new Error(`市场环境快照缺少字段: ${field}`);
    }
  }
  const asOf = value.as_of as string;
  if (!AS_OF.test(asOf)) {
    throw new Error('市场环境快照 as_of 格式非法');
  }
  const state = value.market_state as string;
  if (state !== 'bull' && state !== 'bear') {
    throw new Error(`市场环境快照 market_state 非法: ${state}`);
  }
  if (value.label !== LABELS[state]) {
    throw new Error('市场环境快照 label 与 market_state 不一致');
  }
  return { as_of: asOf, market_state: state, label: LABELS[state] };
}

function zoneOf(temperature: number): TemperatureZone {
  if (temperature <= COLD_MAX) return 'cold';
  if (temperature >= HOT_MIN) return 'hot';
  return 'normal';
}

/** 日频温度快照：白名单、数值范围、三档枚举与读数一致性都要校验。 */
export function parseTemperature(raw: unknown): PublicTemperature {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('温度快照格式非法');
  }
  const value = raw as Record<string, unknown>;
  const extra = Object.keys(value).filter((key) => !(TEMPERATURE_FIELDS as readonly string[]).includes(key));
  if (extra.length > 0) {
    throw new Error(`温度快照包含非公开字段: ${extra.join(', ')}`);
  }
  for (const field of TEMPERATURE_FIELDS) {
    if (!(field in value)) throw new Error(`温度快照缺少字段: ${field}`);
  }
  if (typeof value.as_of !== 'string' || !AS_OF.test(value.as_of)) {
    throw new Error('温度快照 as_of 格式非法');
  }
  const temperature = value.temperature as number;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 100) {
    throw new Error(`温度快照温度非法: ${String(value.temperature)}`);
  }
  const zone = value.zone as string;
  if (zone !== 'cold' && zone !== 'normal' && zone !== 'hot') {
    throw new Error(`温度快照挡位非法: ${zone}`);
  }
  if (value.label !== ZONE_LABELS[zone]) {
    throw new Error('温度快照 label 与挡位不一致');
  }
  if (zone !== zoneOf(temperature)) {
    throw new Error('温度快照挡位与数值不一致');
  }
  const distToTop = value.dist_to_top as number;
  const distToBottom = value.dist_to_bottom as number;
  if (typeof distToTop !== 'number' || typeof distToBottom !== 'number' ||
      !Number.isFinite(distToTop) || !Number.isFinite(distToBottom) ||
      distToTop > 0 || distToBottom < 0) {
    throw new Error('温度快照距顶/距底距离非法');
  }
  const percentile = value.position_percentile as number;
  if (typeof percentile !== 'number' || !Number.isFinite(percentile) ||
      percentile < 0 || percentile > 100) {
    throw new Error(`温度快照历史位置分位非法: ${String(value.position_percentile)}`);
  }
  const medianTemp = value.median_temp as number;
  if (typeof medianTemp !== 'number' || !Number.isFinite(medianTemp) ||
      medianTemp < 0 || medianTemp > 100) {
    throw new Error(`温度快照历史中位温度非法: ${String(value.median_temp)}`);
  }
  const close = value.close as number;
  const high = value.range_high as number;
  const low = value.range_low as number;
  if (![close, high, low].every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new Error('温度快照价格锚点非法');
  }
  if (!(low > 0 && low <= close && close <= high)) {
    throw new Error(`温度快照价格锚点顺序非法: ${low}/${close}/${high}`);
  }
  return {
    as_of: value.as_of,
    temperature,
    zone,
    label: ZONE_LABELS[zone],
    dist_to_top: distToTop,
    dist_to_bottom: distToBottom,
    position_percentile: percentile,
    median_temp: medianTemp,
    close,
    range_high: high,
    range_low: low,
  };
}

/** 订阅内容里的第一行（牛熊，周频）。 */
export function publicLine(state: PublicMarketState): string {
  return `市场环境：${state.label}（截至 ${state.as_of}）`;
}

/** 日更的第二行：温度读数为主，历史中位温度作「平常日子」参照系。 */
export function temperatureLine(state: PublicTemperature): string {
  const percentile = Math.round(state.position_percentile);
  const temp = state.temperature.toFixed(1);
  return `当前温度 ${temp}，挡位 ${state.label}，高于历史上 ${percentile}% 的交易日` +
    `（历史中位温度 ${state.median_temp.toFixed(1)}），截至 ${state.as_of}`;
}

/** 没有周报正文时，每天至少给出牛熊 + 温度两行。 */
export function dailyLine(state: PublicMarketState, temperature: PublicTemperature): string {
  return `${publicLine(state)}\n${temperatureLine(temperature)}\n` +
    '温度只描述当前位置，不预测见顶或见底。';
}

/**
 * 选择订阅正文：周报正文是周频产物，只有牛熊快照与日频温度**都**落在
 * 同一个完整周线日（周五）时才采用；其余工作日发日更两行，避免一周内
 * 重复推同一篇周报、把当天温度漏掉。温度快照缺失（旧仓库）时退回原行为。
 */
export function selectPublicBody(
  state: PublicMarketState,
  context: unknown,
  reportText: string | null,
  temperature: PublicTemperature | null = null,
): { body: string; source: 'report' | 'line' } {
  const asOf =
    context && typeof context === 'object' && !Array.isArray(context)
      ? (context as Record<string, unknown>).as_of
      : undefined;
  const sameDay = temperature ? temperature.as_of === state.as_of : true;
  if (
    sameDay &&
    asOf === state.as_of &&
    typeof reportText === 'string' &&
    reportText.trim().length > 0 &&
    reportText.includes(state.as_of)
  ) {
    return { body: reportText.trim(), source: 'report' };
  }
  if (temperature) {
    return { body: dailyLine(state, temperature), source: 'line' };
  }
  return { body: publicLine(state), source: 'line' };
}

/** 快照距今天数（按北京时间自然日估算），用于过期提示。 */
export function snapshotAgeDays(asOf: string, now: number = Date.now()): number {
  const DAY_MS = 86_400_000;
  return Math.floor((now - Date.parse(`${asOf}T00:00:00+08:00`)) / DAY_MS);
}
