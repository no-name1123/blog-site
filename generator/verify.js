// FN-008 変換結果の整合性の確認(詳細設計 2.4.3)。確認の順は D001 → D002 → D004 → D005。
import fs from 'node:fs/promises';
import path from 'node:path';
import { GenError } from './errors.js';

export const SITE_MAX_BYTES = 1_073_741_824;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT = /^([0-9a-f]{40}|local)$/;
// posts/<slug>/images/ に置ける画像のファイル名。html・js など同一オリジンで実行されうる種類は認めない。
// svg は図に使うため認め、配信側(nginx)で svg だけにスクリプトを動かさない CSP を付ける
const IMAGE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.(png|jpe?g|gif|webp|avif|svg)$/i;
// data に置けるファイル。ほかの種類は公開物に持ち込まない
export const DATA_FILES = ['posts.json', 'search-index.json'];

const isString = (v) => typeof v === 'string';
const isStringOrNull = (v) => v === null || isString(v);
const isStringArray = (v) => Array.isArray(v) && v.every(isString);

async function readJson(file) {
  try {
    return { ok: true, value: JSON.parse(await fs.readFile(file, 'utf8')) };
  } catch (e) {
    return { ok: false, missing: e.code === 'ENOENT' };
  }
}

const isFile = async (p) => (await fs.stat(p).catch(() => null))?.isFile() === true;

/**
 * @param {string} contentDir
 * @param {{ assetsDir: string, maxBytes?: number }} options
 * @returns {Promise<{ buildInfo: object, posts: object[], totalBytes: number }>}
 */
export async function verifyContent(contentDir, { assetsDir, maxBytes = SITE_MAX_BYTES }) {
  const dirStat = await fs.stat(contentDir).catch(() => null);
  if (!dirStat?.isDirectory()) throw new GenError('D001', ['content ディレクトリがありません']);
  const info = await readJson(path.join(contentDir, 'build-info.json'));
  if (!info.ok && info.missing) throw new GenError('D001', ['build-info.json がありません']);

  // D002
  const b = info.value;
  if (!info.ok || typeof b !== 'object' || b === null
    || b.formatVersion !== 1 || !isString(b.sourceCommit) || !COMMIT.test(b.sourceCommit)
    || !isString(b.builtAt) || !Number.isInteger(b.postCount) || !Number.isInteger(b.totalBytes)) {
    throw new GenError('D002', ['build-info.json の形式が正しくありません']);
  }

  // D004
  const problems = [];
  // シンボリックリンクは、公開物にリポジトリ外のファイルを持ち込む経路になるため認めない
  for (const dir of ['posts', 'data']) {
    if (await hasSymlink(path.join(contentDir, dir))) problems.push(`${dir} にシンボリックリンクが含まれています`);
  }
  if (problems.length > 0) throw new GenError('D004', problems);
  // posts には記事の本文(body.html)と画像だけを置ける。それ以外のファイルは公開物に持ち込まない
  const unexpected = await countUnexpectedPostFiles(path.join(contentDir, 'posts'));
  if (unexpected > 0) problems.push(`posts に公開できない種類のファイルが ${unexpected} 件あります`);
  const unexpectedData = await countUnexpectedDataFiles(path.join(contentDir, 'data'));
  if (unexpectedData > 0) problems.push(`data に公開できないファイルが ${unexpectedData} 件あります`);
  if (problems.length > 0) throw new GenError('D004', problems);
  const postsJson = await readJson(path.join(contentDir, 'data', 'posts.json'));
  const searchJson = await readJson(path.join(contentDir, 'data', 'search-index.json'));
  if (!postsJson.ok) problems.push(postsJson.missing ? 'posts.json がありません' : 'posts.json を JSON として読めません');
  if (!searchJson.ok) problems.push(searchJson.missing ? 'search-index.json がありません' : 'search-index.json を JSON として読めません');
  if (problems.length > 0) throw new GenError('D004', problems);

  const posts = checkList(postsJson.value, 'posts.json', checkPostEntry, problems);
  const search = checkList(searchJson.value, 'search-index.json', checkSearchEntry, problems);
  if (problems.length > 0) throw new GenError('D004', problems);

  for (const post of posts) {
    if (!(await isFile(path.join(contentDir, 'posts', post.slug, 'body.html')))) {
      problems.push(`posts.json の記事 ${post.slug} の body.html がありません`);
    }
    for (const key of ['ogImage', 'leadImage']) {
      if (post[key] && !(await isFile(path.join(contentDir, post[key])))) {
        problems.push(`posts.json の記事 ${post.slug} の ${key} がありません`);
      }
    }
  }
  const a = posts.map((p) => p.slug).sort();
  const s = search.map((p) => p.slug).sort();
  if (a.length !== s.length || a.some((slug, i) => slug !== s[i])) {
    problems.push('posts.json と search-index.json のスラッグが一致しません');
  }
  if (problems.length > 0) throw new GenError('D004', problems);

  // D005:.git には同じ画像の blob が入るため数えない
  const totalBytes = (await dirSize(path.join(contentDir, 'posts')))
    + (await dirSize(path.join(contentDir, 'data')))
    + (await dirSize(assetsDir));
  if (totalBytes > maxBytes) throw new GenError('D005', [`合計 ${totalBytes} バイト`]);

  return { buildInfo: b, posts, totalBytes };
}

function checkList(json, name, checkEntry, problems) {
  if (typeof json !== 'object' || json === null || json.formatVersion !== 1 || !Array.isArray(json.posts)) {
    problems.push(`${name} の形式が正しくありません`);
    return [];
  }
  const seen = new Set();
  json.posts.forEach((entry, i) => {
    const bad = checkEntry(entry);
    if (bad) {
      // スラッグが壊れている可能性があるため、位置と項目名だけを出す
      problems.push(`${name} の ${i + 1} 件目の ${bad} が正しくありません`);
    } else if (seen.has(entry.slug)) {
      problems.push(`${name} の記事 ${entry.slug} が重複しています`);
    } else {
      seen.add(entry.slug);
    }
  });
  return json.posts;
}

function checkPostEntry(p) {
  if (typeof p !== 'object' || p === null) return '記事';
  if (!isString(p.slug) || !SLUG.test(p.slug)) return 'slug';
  for (const key of ['title', 'category', 'summary']) if (!isString(p[key])) return key;
  if (!isString(p.date) || !DATE.test(p.date)) return 'date';
  if (!(p.updated === null || (isString(p.updated) && DATE.test(p.updated)))) return 'updated';
  if (!isStringArray(p.tags)) return 'tags';
  const prefix = `/posts/${p.slug}/images/`;
  for (const key of ['ogImage', 'leadImage']) {
    if (!isStringOrNull(p[key]) || (p[key] && !(p[key].startsWith(prefix) && IMAGE_NAME.test(p[key].slice(prefix.length))))) return key;
  }
  if ('draft' in p && typeof p.draft !== 'boolean') return 'draft';
  return null;
}

function checkSearchEntry(p) {
  if (typeof p !== 'object' || p === null) return '記事';
  if (!isString(p.slug) || !SLUG.test(p.slug)) return 'slug';
  for (const key of ['title', 'date', 'summary', 'text']) if (!isString(p[key])) return key;
  if (!isStringArray(p.tags)) return 'tags';
  return null;
}

/** ディレクトリ配下のファイルの合計バイト数(ディレクトリがなければ 0) */
export async function dirSize(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
  let total = 0;
  for (const entry of entries) {
    if (entry.isFile()) total += (await fs.stat(path.join(entry.parentPath, entry.name))).size;
  }
  return total;
}

/** ディレクトリ配下(自身を含む)にシンボリックリンクがあるか(存在しなければ false) */
async function hasSymlink(dir) {
  const top = await fs.lstat(dir).catch(() => null);
  if (!top) return false;
  if (top.isSymbolicLink()) return true;
  if (!top.isDirectory()) return false;
  const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
  return entries.some((entry) => entry.isSymbolicLink());
}

/**
 * posts 配下で、`<slug>/body.html`・`<slug>/images/<画像>` 以外のファイルの数(posts がなければ 0)。
 * ディレクトリも `<slug>`・`<slug>/images` 以外は数える。
 */
async function countUnexpectedPostFiles(postsDir) {
  let entries;
  try {
    entries = await fs.readdir(postsDir, { withFileTypes: true, recursive: true });
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
  let count = 0;
  for (const entry of entries) {
    const rel = path.relative(postsDir, path.join(entry.parentPath, entry.name)).split(path.sep);
    const ok = entry.isDirectory()
      ? (rel.length === 1 && SLUG.test(rel[0])) || (rel.length === 2 && SLUG.test(rel[0]) && rel[1] === 'images')
      : entry.isFile() && SLUG.test(rel[0]) && (
        (rel.length === 2 && rel[1] === 'body.html')
        || (rel.length === 3 && rel[1] === 'images' && IMAGE_NAME.test(rel[2])));
    if (!ok) count += 1;
  }
  return count;
}

/** data 配下で、DATA_FILES 以外のファイル・ディレクトリの数(data がなければ 0) */
async function countUnexpectedDataFiles(dataDir) {
  let entries;
  try {
    entries = await fs.readdir(dataDir, { withFileTypes: true, recursive: true });
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
  return entries.filter((entry) => !(entry.isFile() && entry.parentPath === dataDir && DATA_FILES.includes(entry.name))).length;
}
