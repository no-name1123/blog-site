// 変換結果・静的ファイルのコピー(詳細設計 2.4.2 の 4)
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_FILES } from './verify.js';

/**
 * `<content>/posts/*` と `<content>/data` の DATA_FILES をコピーする。build-info.json と .git はコピーしない。
 * data は verifyContent で確かめた後だが、念のため決まったファイルだけを名前で指定してコピーする
 */
export async function copyContent(contentDir, outDir) {
  const posts = path.join(contentDir, 'posts');
  if (await fs.stat(posts).catch(() => null)) {
    await fs.cp(posts, path.join(outDir, 'posts'), { recursive: true });
  }
  await fs.mkdir(path.join(outDir, 'data'), { recursive: true });
  for (const name of DATA_FILES) {
    await fs.copyFile(path.join(contentDir, 'data', name), path.join(outDir, 'data', name));
  }
}

/** `src/assets` を `<out>/assets` にコピーする */
export async function copyAssets(srcDir, outDir) {
  await fs.cp(srcDir, path.join(outDir, 'assets'), { recursive: true });
}
