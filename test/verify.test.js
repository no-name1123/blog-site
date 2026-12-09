import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dirSize, verifyContent } from '../generator/verify.js';
import { ASSETS_DIR, makeTmp, post, writeContent } from './helpers.js';

const verify = (dir, maxBytes) => verifyContent(dir, { assetsDir: ASSETS_DIR, maxBytes });
const expectCode = (promise, code) => assert.rejects(promise, (e) => {
  assert.equal(e.code, code);
  return true;
});

test('正しい変換結果は通る', async (t) => {
  const dir = await makeTmp(t);
  await writeContent(dir, [post('a', { ogImage: '/posts/a/images/og.png' }), post('b')]);
  const result = await verify(dir);
  assert.deepEqual(result.posts.map((p) => p.slug), ['a', 'b']);
});

test('UT-GN-02 D001 content・build-info.json がない', async (t) => {
  const dir = await makeTmp(t);
  await expectCode(verify(path.join(dir, 'none')), 'D001');
  await writeContent(dir, [post('a')]);
  await fs.rm(path.join(dir, 'build-info.json'));
  await expectCode(verify(dir), 'D001');
});

test('UT-GN-03 D002 build-info.json の形式', async (t) => {
  const dir = await makeTmp(t);
  await writeContent(dir, [post('a')]);
  await fs.writeFile(path.join(dir, 'build-info.json'), 'not json');
  await expectCode(verify(dir), 'D002');
  const base = { formatVersion: 1, sourceCommit: 'local', builtAt: 'x', postCount: 1, totalBytes: 1 };
  for (const bad of [{ ...base, formatVersion: 2 }, { ...base, sourceCommit: 'xyz' }]) {
    await fs.writeFile(path.join(dir, 'build-info.json'), JSON.stringify(bad));
    await expectCode(verify(dir), 'D002');
  }
});

test('UT-GN-04 D004 内容がそろっていない', async (t) => {
  const make = async (posts, options, mutate) => {
    const dir = await makeTmp(t);
    await writeContent(dir, posts, options);
    if (mutate) await mutate(dir);
    return dir;
  };
  await expectCode(verify(await make([post('a')], {}, (d) => fs.rm(path.join(d, 'data/posts.json')))), 'D004');
  await expectCode(verify(await make([post('a')], {}, (d) => fs.rm(path.join(d, 'data/search-index.json')))), 'D004');
  const missingBody = await make([post('a'), post('hello-world')], { skipBody: ['hello-world'] });
  await assert.rejects(verify(missingBody), (e) => {
    assert.equal(e.code, 'D004');
    assert.deepEqual(e.details, ['posts.json の記事 hello-world の body.html がありません']);
    return true;
  });
  await expectCode(verify(await make([post('a', { ogImage: '/posts/a/images/og.png' })], {}, (d) => fs.rm(path.join(d, 'posts/a/images/og.png')))), 'D004');
  await expectCode(verify(await make([post('a'), post('b')], { search: [{ slug: 'a', title: '', date: '', summary: '', tags: [], text: '' }] })), 'D004');
  await expectCode(verify(await make([post('a')], {}, (d) => fs.writeFile(path.join(d, 'data/posts.json'), JSON.stringify({ formatVersion: 2, posts: [] })))), 'D004');
  await expectCode(verify(await make([post('../x')])), 'D004');
});

test('UT-GN-05 D005 容量(.git と build-info.json は数えない)', async (t) => {
  const dir = await makeTmp(t);
  await writeContent(dir, [post('a')]);
  await fs.mkdir(path.join(dir, '.git'));
  await fs.writeFile(path.join(dir, '.git', 'big'), Buffer.alloc(100_000));
  const total = (await dirSize(path.join(dir, 'posts'))) + (await dirSize(path.join(dir, 'data'))) + (await dirSize(ASSETS_DIR));
  assert.equal((await verify(dir, total)).totalBytes, total);
  await expectCode(verify(dir, total - 1), 'D005');
});

test('D004 posts・data 内のシンボリックリンクは拒否する', async (t) => {
  const outside = await makeTmp(t);
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
  const dir = await makeTmp(t);
  await writeContent(dir, [post('a')]);
  await fs.mkdir(path.join(dir, 'posts/a/images'), { recursive: true });
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'posts/a/images/x.png'));
  await expectCode(verify(dir), 'D004');
});

test('D004 posts には body.html と画像以外のファイルを置けない', async (t) => {
  const make = async (rel, data = 'x') => {
    const dir = await makeTmp(t);
    await writeContent(dir, [post('a', { leadImage: '/posts/a/images/lead.webp' })]);
    await fs.mkdir(path.dirname(path.join(dir, 'posts', rel)), { recursive: true });
    await fs.writeFile(path.join(dir, 'posts', rel), data);
    return dir;
  };
  await verify(await make('a/images/photo.JPG'));
  await verify(await make('a/images/figure.svg'));
  for (const rel of ['a/x.html', 'a/x.js', 'a/x.svg', 'a/images/x.html', 'a/images/.hidden.png', 'a/other/x.png', 'readme.txt', 'Bad_Slug/body.html']) {
    await expectCode(verify(await make(rel)), 'D004');
  }
});

test('D004 data には posts.json・search-index.json 以外を置けない', async (t) => {
  for (const rel of ['x.html', 'x.js', 'feed.xml', '.hidden', 'sub/x.json']) {
    const dir = await makeTmp(t);
    await writeContent(dir, [post('a')]);
    await fs.mkdir(path.dirname(path.join(dir, 'data', rel)), { recursive: true });
    await fs.writeFile(path.join(dir, 'data', rel), 'x');
    await expectCode(verify(dir), 'D004');
  }
});

test('D004 ogImage・leadImage は画像のファイル名に限り、ファイルが必要', async (t) => {
  const dir = await makeTmp(t);
  for (const leadImage of ['/posts/a/images/..', '/posts/a/images/.', '/posts/a/images/x.html']) {
    await expectCode(verify(await (async () => {
      const d = await makeTmp(t);
      await writeContent(d, [post('a')]);
      await fs.writeFile(path.join(d, 'data/posts.json'), JSON.stringify({ formatVersion: 1, posts: [post('a', { leadImage })] }));
      return d;
    })()), 'D004');
  }
  await writeContent(dir, [post('a', { leadImage: '/posts/a/images/lead.png' })]);
  await fs.rm(path.join(dir, 'posts/a/images/lead.png'));
  await expectCode(verify(dir), 'D004');
});
