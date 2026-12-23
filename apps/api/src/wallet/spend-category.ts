// The spend categories (T-0537, T-1773): one table for the funder's view of a member and the member's own card rows.

/** A merchant category code in the words P06 shows; anything else is "other". */
export type SpendCategory = 'food_drink' | 'groceries' | 'transport' | 'shopping' | 'travel' | 'entertainment' | 'other';
const MCC_RANGES: [number, number, SpendCategory][] = [
  [5811, 5814, 'food_drink'],
  [5411, 5411, 'groceries'],
  [5422, 5499, 'groceries'],
  [4111, 4131, 'transport'],
  [4784, 4789, 'transport'],
  [5541, 5542, 'transport'],
  [3000, 3999, 'travel'],
  [4411, 4411, 'travel'],
  [4511, 4511, 'travel'],
  [4722, 4722, 'travel'],
  [7011, 7011, 'travel'],
  [7832, 7832, 'entertainment'],
  [7922, 7922, 'entertainment'],
  [7991, 7999, 'entertainment'],
  [5300, 5399, 'shopping'],
  [5600, 5699, 'shopping'],
  [5700, 5799, 'shopping'],
  [5900, 5999, 'shopping'],
];
export function categoryOf(mcc: string | undefined): SpendCategory {
  const n = Number(mcc);
  return MCC_RANGES.find(([from, to]) => n >= from && n <= to)?.[2] ?? 'other';
}
