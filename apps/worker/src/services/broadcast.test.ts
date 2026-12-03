import { imagePreviewUrl, validateMessageContent } from '@line-crm/shared';
import { describe, expect, test } from 'vitest';

import { buildMessage } from './broadcast.js';
import { buildMessages } from './message-group.js';
import { renderBroadcastMessageContent } from './render-message.js';

describe('buildMessage', () => {
  test('text は素通し', () => {
    expect(buildMessage('text', 'こんにちは')).toEqual({ type: 'text', text: 'こんにちは' });
  });

  test('image payload は従来どおり image message になる', () => {
    const content = JSON.stringify({
      originalContentUrl: 'https://example.com/a.jpg',
      previewImageUrl: 'https://example.com/a-preview.jpg',
    });
    expect(buildMessage('image', content)).toEqual({
      type: 'image',
      originalContentUrl: 'https://example.com/a.jpg',
      previewImageUrl: 'https://example.com/a-preview.jpg',
    });
  });

  test('baseUrl + baseSize を持つ image payload は imagemap になる', () => {
    const content = JSON.stringify({
      baseUrl: 'https://example.com/img/campaign',
      baseSize: { width: 1040, height: 1040 },
      actions: [
        {
          type: 'uri',
          linkUri: 'https://example.com/lp',
          area: { x: 0, y: 0, width: 1040, height: 1040 },
        },
      ],
    });

    expect(buildMessage('image', content, 'キャンペーンのお知らせ')).toEqual({
      type: 'imagemap',
      baseUrl: 'https://example.com/img/campaign',
      altText: 'キャンペーンのお知らせ',
      baseSize: { width: 1040, height: 1040 },
      actions: [
        {
          type: 'uri',
          linkUri: 'https://example.com/lp',
          area: { x: 0, y: 0, width: 1040, height: 1040 },
        },
      ],
    });
  });

  test('imagemap の altText は 引数 → payload → 既定値 の順に決まる', () => {
    const base = { baseUrl: 'https://example.com/img/x', baseSize: { width: 1040, height: 520 } };

    expect(buildMessage('image', JSON.stringify({ ...base, altText: 'payload 側' }))).toMatchObject({
      altText: 'payload 側',
    });
    expect(
      buildMessage('image', JSON.stringify({ ...base, altText: 'payload 側' }), '引数側'),
    ).toMatchObject({ altText: '引数側' });
    expect(buildMessage('image', JSON.stringify(base))).toMatchObject({ altText: 'お知らせ' });
  });

  test('actions 未指定の imagemap は空配列になる', () => {
    const content = JSON.stringify({
      baseUrl: 'https://example.com/img/x',
      baseSize: { width: 1040, height: 1040 },
    });
    expect(buildMessage('image', content)).toMatchObject({ type: 'imagemap', actions: [] });
  });

  test('画像 URL があれば baseUrl + baseSize があっても従来の image のまま', () => {
    const content = JSON.stringify({
      baseUrl: 'https://example.com/img/x',
      baseSize: { width: 1040, height: 1040 },
      originalContentUrl: 'https://example.com/a.jpg',
      previewImageUrl: 'https://example.com/a.jpg',
    });
    expect(buildMessage('image', content)).toMatchObject({ type: 'image' });
  });

  test('baseSize が欠けていれば imagemap 扱いしない', () => {
    // baseUrl だけの payload を imagemap にすると LINE 側で 400 になるため、
    // 従来の image 分岐に落とす (後方互換)。
    const content = JSON.stringify({
      baseUrl: 'https://example.com/img/x',
      originalContentUrl: 'https://example.com/a.jpg',
      previewImageUrl: 'https://example.com/a.jpg',
    });
    expect(buildMessage('image', content)).toMatchObject({ type: 'image' });
  });

  test('baseSize の width/height が数値でなければ imagemap 扱いしない', () => {
    const content = JSON.stringify({
      baseUrl: 'https://example.com/img/x',
      baseSize: { width: '1040', height: '1040' },
      originalContentUrl: 'https://example.com/a.jpg',
      previewImageUrl: 'https://example.com/a.jpg',
    });
    expect(buildMessage('image', content)).toMatchObject({ type: 'image' });
  });

  test('壊れた JSON は text にフォールバックする', () => {
    expect(buildMessage('image', 'not json')).toEqual({ type: 'text', text: 'not json' });
  });

  test('flex の altText は本文の先頭テキストから拾う', () => {
    const content = JSON.stringify({
      type: 'bubble',
      body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: '本文の先頭' }] },
    });
    expect(buildMessage('flex', content)).toMatchObject({ type: 'flex', altText: '本文の先頭' });
  });
});

const action = { type: 'uri', linkUri: 'https://example.com/lp', area: { x: 0, y: 0, width: 1040, height: 1040 } };
const imagemap = {
  baseUrl: 'https://example.com/img/campaign',
  baseSize: { width: 1040, height: 1040 },
  actions: [action],
};
const validate = (value: unknown, allowImagemap = true) =>
  validateMessageContent('image', JSON.stringify(value), { allowImagemap });

describe('imagemap の保存時チェック', () => {
  test('配信でだけ受け付ける', () => {
    expect(validate(imagemap)).toBeNull();
    expect(validate(imagemap, false)).not.toBeNull();
    for (const extra of [{ type: 'message', text: 'はい' }, { type: 'clipboard', clipboardText: 'CODE' }]) {
      expect(validate({ ...imagemap, actions: [{ ...extra, area: action.area }] })).toBeNull();
    }
  });

  test.each([
    ['http の baseUrl', { baseUrl: 'http://example.com/img' }],
    ['クエリ付き baseUrl', { baseUrl: 'https://example.com/img?v=1' }],
    ['width が 1040 以外', { baseSize: { width: 700, height: 700 } }],
    ['height が 0', { baseSize: { width: 1040, height: 0 } }],
    ['baseSize なし', { baseSize: undefined }],
    ['actions なし', { actions: undefined }],
    ['actions が空', { actions: [] }],
    ['actions が 51 件', { actions: Array(51).fill(action) }],
    ['area なし', { actions: [{ type: 'uri', linkUri: 'https://example.com' }] }],
    ['linkUri なし', { actions: [{ type: 'uri', area: action.area }] }],
    ['未対応の action', { actions: [{ type: 'postback', area: action.area }] }],
    ['長すぎる altText', { altText: 'a'.repeat(1501) }],
    ['video', { video: {} }],
    ['画像の外に出る area', { actions: [{ ...action, area: { x: 1040, y: 0, width: 1040, height: 1040 } }] }],
    ['下にはみ出る area', { actions: [{ ...action, area: { x: 0, y: 1, width: 1040, height: 1040 } }] }],
    ['ポートが壊れた baseUrl', { baseUrl: 'https://example.com:abc/campaign' }],
    ['ホストのない linkUri', { actions: [{ ...action, linkUri: 'https://' }] }],
    ['空の tel', { actions: [{ ...action, linkUri: 'tel:' }] }],
    ['長すぎる label', { actions: [{ ...action, label: 'a'.repeat(101) }] }],
  ])('%s は拒否する', (_label, override) => {
    expect(validate({ ...imagemap, ...override })).not.toBeNull();
  });

  test('tel / line / テンプレート変数の linkUri は受け付ける', () => {
    for (const linkUri of ['tel:0312345678', 'line://nv/chat', 'https://liff.line.me/{{ liff_id }}']) {
      expect(validate({ ...imagemap, actions: [{ ...action, linkUri }] })).toBeNull();
    }
  });

  test('空の altText は既定値で送るので受け付ける', () => {
    expect(validate({ ...imagemap, altText: '' })).toBeNull();
  });

  test('送信に使う broadcast 側の altText を確かめる', () => {
    const check = (altText: string) =>
      validateMessageContent('image', JSON.stringify(imagemap), { allowImagemap: true, altText });
    expect(check('a'.repeat(1500))).toBeNull();
    expect(check('a'.repeat(1501))).not.toBeNull();
  });

  test('まとめ送りには含められない', () => {
    const item = { messageType: 'image', messageContent: JSON.stringify(imagemap) };
    const group = JSON.stringify({ $lineHarnessMessages: 1, items: [item, item] });
    expect(validateMessageContent('image', group, { allowImagemap: true })).not.toBeNull();
    expect(() => buildMessages('image', group, buildMessage)).toThrow();
  });

  test('従来の画像 payload の判定は変わらない', () => {
    const image = { originalContentUrl: 'https://example.com/a.jpg', previewImageUrl: 'https://example.com/p.jpg' };
    expect(validate(image)).toBeNull();
    expect(imagePreviewUrl(image)).toBe(image.previewImageUrl);
    expect(imagePreviewUrl(imagemap)).toBe('https://example.com/img/campaign/460');
  });
});

describe('imagemap の URL エンコード', () => {
  test('パーセントエンコードされていない baseUrl / linkUri は保存できない', () => {
    for (const path of ['キャンペーン', 'a\u3000b', 'a b', 'promo%zz', 'promo%2', 'a"b', 'a<b>', 'a|b']) {
      const url = `https://example.com/${path}`;
      expect(validate({ ...imagemap, baseUrl: url })).not.toBeNull();
      expect(validate({ ...imagemap, actions: [{ ...action, linkUri: url }] })).not.toBeNull();
    }
  });

  test('baseUrl には差し込み変数を使えない', () => {
    expect(validate({ ...imagemap, baseUrl: 'https://example.com/{{liff_id}}/campaign' })).not.toBeNull();
  });

  test('パーセントエンコード済みなら保存できる', () => {
    const url = `https://example.com/${encodeURIComponent('キャンペーン')}`;
    expect(validate({ ...imagemap, baseUrl: url })).toBeNull();
    expect(validate({ ...imagemap, actions: [{ ...action, linkUri: url }] })).toBeNull();
  });
});

describe('imagemap の変数置換', () => {
  test('受信者ごとに変わる {{name}} は保存時に拒否する', () => {
    expect(validate({ ...imagemap, altText: '{{ name }}さんへ' })).not.toBeNull();
    expect(validate({ ...imagemap, actions: [{ type: 'message', text: '{{name}}', area: action.area }] })).not.toBeNull();
  });

  test('{{liff_id}} は置換して送れる', () => {
    const content = JSON.stringify({ ...imagemap, actions: [{ ...action, linkUri: 'https://liff.line.me/{{liff_id}}' }] });
    const rendered = renderBroadcastMessageContent('image', content, { liffId: '123-abc' });
    expect(buildMessage('image', rendered)).toMatchObject({
      type: 'imagemap',
      actions: [{ linkUri: 'https://liff.line.me/123-abc' }],
    });
  });

  test('broadcast 側の altText に変数は使えない', () => {
    for (const altText of ['{{name}}さんへ', '{{ liff_id }}']) {
      expect(validateMessageContent('image', JSON.stringify(imagemap), { allowImagemap: true, altText })).not.toBeNull();
    }
  });

  test('エスケープした変数は拒否する', () => {
    const content = JSON.stringify({ ...imagemap, actions: [{ ...action, linkUri: 'https://liff.line.me/{{liff_id}}' }] })
      .replace('{{liff_id}}', '\\u007b\\u007bliff_id}}');
    expect(validateMessageContent('image', content, { allowImagemap: true })).not.toBeNull();
  });

  test('{{liff_id}} は置換後の長さで上限を見る', () => {
    const prefix = 'https://example.com/';
    const linkUri = prefix + 'a'.repeat(1000 - prefix.length - '{{liff_id}}'.length) + '{{liff_id}}';
    expect(linkUri).toHaveLength(1000);
    expect(validate({ ...imagemap, actions: [{ ...action, linkUri }] })).not.toBeNull();
  });

  test('表示名の $& はそのまま差し込む', () => {
    expect(renderBroadcastMessageContent('text', '{{name}}さん', { displayName: 'A$&B' })).toBe('A$&Bさん');
  });
});
