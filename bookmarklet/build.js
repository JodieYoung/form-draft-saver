/**
 * 构建脚本：将 core.js 压缩为 javascript: 开头的 Bookmarklet URL
 * 生成三个书签：
 *   1. 智能草稿助手（推荐）——自动判断保存/恢复，一个书签搞定
 *   2. 仅保存草稿
 *   3. 仅恢复草稿
 * 输出到 install.html 中可直接使用
 *
 * 运行方式：node build.js
 */

const fs = require('fs');
const path = require('path');
const { minify } = require('terser');

async function toBookmarklet(code, callExpr) {
  const wrapped = `${code}\nwindow.FDBM && window.FDBM.${callExpr};`;
  const result = await minify(wrapped, {
    compress: { passes: 2, drop_console: false },
    mangle: true,
    format: { comments: false },
  });
  if (result.error) throw result.error;
  const encoded = encodeURIComponent(result.code);
  return 'javascript:' + encoded;
}

async function buildSet(srcFile) {
  const src = fs.readFileSync(path.join(__dirname, srcFile), 'utf8');
  const smart = await toBookmarklet(src, 'smart()');
  const save = await toBookmarklet(src, 'save()');
  const restore = await toBookmarklet(src, 'restore()');
  const clear = await toBookmarklet(src, 'clear()');
  return {
    smart, save, restore, clear,
    sizes: { smart: smart.length, save: save.length, restore: restore.length, clear: clear.length }
  };
}

async function main() {
  const full = await buildSet('core.js');
  const lite = await buildSet('core-lite.js');

  const output = { full, lite };

  fs.writeFileSync(path.join(__dirname, 'bookmarklets.json'), JSON.stringify(output, null, 2), 'utf8');

  // 同步写入 install.html 中的占位符，使页面可直接双击打开使用（无需 fetch 本地文件）
  const installPath = path.join(__dirname, 'install.html');
  if (fs.existsSync(installPath)) {
    let html = fs.readFileSync(installPath, 'utf8');
    const dataScript = `<script id="fdbm-data">window.__FDBM_LINKS__ = ${JSON.stringify(output)};</script>`;
    if (html.includes('<script id="fdbm-data">')) {
      html = html.replace(/<script id="fdbm-data">[\s\S]*?<\/script>/, dataScript);
    } else {
      html = html.replace('</head>', `  ${dataScript}\n</head>`);
    }
    fs.writeFileSync(installPath, html, 'utf8');
    console.log('已同步更新 install.html 中的书签数据');
  }

  console.log('构建完成！书签大小（字符数，压缩后）：');
  console.log('【完整版 full】');
  console.log('  智能助手 smart  :', full.sizes.smart);
  console.log('  保存草稿 save   :', full.sizes.save);
  console.log('  恢复草稿 restore:', full.sizes.restore);
  console.log('  清除草稿 clear  :', full.sizes.clear);
  console.log('【精简版 lite】');
  console.log('  智能助手 smart  :', lite.sizes.smart);
  console.log('  保存草稿 save   :', lite.sizes.save);
  console.log('  恢复草稿 restore:', lite.sizes.restore);
  console.log('  清除草稿 clear  :', lite.sizes.clear);
  console.log('已写入 bookmarklets.json');
}

main().catch(e => { console.error('构建失败:', e); process.exit(1); });
