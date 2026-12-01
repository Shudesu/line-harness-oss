import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// 回帰 (テルさんFX様 b91c48b0c3e3): シナリオ到達タグ (on_reach_tag_id) は付与だけで終わらせず、
// 新規に付いたときに tag_change を発火させる。発火が無いと、タグ起点のオートメーション
// (リッチメニュー切替等) が動かなくなる。(付与は addTagToFriend + fireEvent の直接呼び出し)
describe('scenario reach tag fires tag_change', () => {
  for (const file of ['step-delivery.ts', 'immediate-first-step.ts']) {
    it(`${file} fires tag_change after attaching the reach tag`, () => {
      const src = readFileSync(join(__dirname, file), 'utf8');
      expect(src).toMatch(/\baddTagToFriend\(/);
      expect(src).toMatch(/fireEvent\(\s*db,\s*'tag_change'/);
    });
  }
});
