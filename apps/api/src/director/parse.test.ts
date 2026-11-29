// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MAX_MODEL_JSON_BYTES, parseModelJson, zodErrors } from './parse';

/**
 * docs/17 §6.2 — JSON extraction is deliberately narrow.
 *
 * It never "fixes" a JSON document. Anything that needs repair goes back to
 * the model through the repair prompt, because a locally patched object would
 * mean the delivered storyboard is not the model's validated output.
 */

describe('parseModelJson · 合法输入', () => {
  it('接受纯 JSON 对象', () => {
    const result = parseModelJson('{"a":1}');
    expect(result).toEqual({ ok: true, json: { a: 1 }, wrapped: false });
  });

  it('去掉 ```json 围栏', () => {
    const result = parseModelJson('```json\n{"a":1}\n```');
    expect(result.ok && result.json).toEqual({ a: 1 });
  });

  it('去掉无语言标记的围栏', () => {
    const result = parseModelJson('```\n{"a":1}\n```');
    expect(result.ok && result.json).toEqual({ a: 1 });
  });

  it('前后有说明文字时提取第一个配平对象并标记 wrapped', () => {
    const result = parseModelJson('好的，这是草稿：{"a":{"b":"}"}} 希望有帮助。');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.wrapped).toBe(true);
      expect(result.json).toEqual({ a: { b: '}' } });
    }
  });

  it('字符串里的花括号与转义不影响配平', () => {
    const result = parseModelJson('说明 {"text":"}{ \\" }"} 结束');
    expect(result.ok && result.json).toEqual({ text: '}{ " }' });
  });
});

describe('parseModelJson · 拒绝', () => {
  it('空内容', () => {
    expect(parseModelJson('   ')).toMatchObject({ ok: false, code: 'empty' });
  });

  it('没有 JSON 对象', () => {
    expect(parseModelJson('抱歉，我无法完成。')).toMatchObject({ ok: false, code: 'invalid_json' });
  });

  it('被截断的 JSON', () => {
    expect(parseModelJson('{"scenes":[{"ref":"s1"')).toMatchObject({ ok: false, code: 'invalid_json' });
  });

  it('顶层是数组', () => {
    expect(parseModelJson('[1,2,3]')).toMatchObject({ ok: false, code: 'invalid_json' });
  });

  it('两个顶层对象视为歧义', () => {
    expect(parseModelJson('{"a":1}\n{"b":2}')).toMatchObject({ ok: false, code: 'multiple_objects' });
  });

  it('超过 64 KB', () => {
    const big = `{"a":"${'x'.repeat(MAX_MODEL_JSON_BYTES)}"}`;
    expect(parseModelJson(big)).toMatchObject({ ok: false, code: 'too_large' });
  });

  it('损坏的 JSON 不会被"修复"', () => {
    expect(parseModelJson('{"a":1,}')).toMatchObject({ ok: false, code: 'invalid_json' });
  });
});

describe('zodErrors', () => {
  const schema = z
    .object({ scenes: z.array(z.object({ ref: z.string(), role: z.enum(['hook', 'cta']) }).strict()) })
    .strict();

  it('回传 path + code，不包含值', () => {
    const result = schema.safeParse({ scenes: [{ ref: 's1', role: 'nope' }], secretField: 'sk-abcdef0123456789' });
    expect(result.success).toBe(false);
    if (result.success) return;
    const errors = zodErrors(result.error);
    expect(errors.map((item) => item.path)).toContain('scenes.0.role');
    expect(errors.map((item) => item.code)).toContain('schema_extra_field');
    expect(JSON.stringify(errors)).not.toContain('sk-abcdef');
    expect(JSON.stringify(errors)).not.toContain('nope');
  });

  it('额外字段的说明点名字段名（这是我们自己的信息）', () => {
    const result = schema.safeParse({ scenes: [], eligibility: 'publishable' });
    if (result.success) return;
    const errors = zodErrors(result.error);
    const extra = errors.find((item) => item.code === 'schema_extra_field');
    expect(extra?.message).toContain('eligibility');
  });

  it('最多 20 条，避免修复提示词爆掉', () => {
    const many = z.array(z.string());
    const result = many.safeParse(Array.from({ length: 60 }, () => 1));
    if (result.success) return;
    expect(zodErrors(result.error).length).toBeLessThanOrEqual(20);
  });

  it('根级错误 path 为 (root)', () => {
    const result = z.string().safeParse(1 as never);
    if (result.success) return;
    expect(zodErrors(result.error)[0]!.path).toBe('(root)');
  });
});
