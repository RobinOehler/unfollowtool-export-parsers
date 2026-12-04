'use strict';
// UT_PERF_FACTOR=2 loosens the timing limits on a slow or busy machine (battery, heavy load).
const PERF = Number(process.env.UT_PERF_FACTOR) || 1;
/*
 * Crafted files must not freeze the tab or exhaust memory (security review 2026-11-27):
 *  - HTML parsers: no quadratic regex on unclosed tags (Instagram <a, Facebook <div / < / <script / <li)
 *  - TikTok TXT names: very long crafted names are ignored instead of scanned
 *  - ZIP entries that inflate far beyond their declared size stop at the size limit (ZIP bomb)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const UT = require('../../src/ut-core.js');
global.UT = UT;
require('../../src/ut-files.js');
const ig = require('../../src/parsers/instagram.js');
const fb = require('../../src/parsers/facebook.js');
const tt = require('../../src/parsers/tiktok.js');

const KB = 1024;
const timed = (fn) => { const t = Date.now(); const r = fn(); return { r, ms: Date.now() - t }; };
const fileSet = (map) => UT.files.fromFileList(Object.entries(map).map(([n, body]) => new File([body], n)));

test('Instagram HTML: 200 KB of unclosed "<a " parses in linear time, real links still read', async () => {
  const following = '<html><body><a href="https://www.instagram.com/bob" target="_blank">bob</a></body></html>';
  // No ">" after the repeats: with the old pattern every "<a " scanned to the end of the file.
  const followers = '<html><body><a href="https://www.instagram.com/anna">anna</a>' + '<a '.repeat((200 * KB) / 3);
  const set = await fileSet({ 'followers_1.html': followers, 'following.html': following });
  const t = Date.now();
  const r = await ig.parse(set);
  assert.ok(Date.now() - t < 500 * PERF, `${Date.now() - t} ms`);
  assert.deepEqual(r.lists.followers.map((e) => e.username), ['anna']);
  assert.deepEqual(r.lists.following.map((e) => e.username), ['bob']);
});

test('Instagram HTML: a ">" inside a quoted attribute still belongs to the tag', async () => {
  const html = (u) => `<html><body><a title="a > b" href="https://www.instagram.com/${u}">${u}</a></body></html>`;
  const r = await ig.parse(await fileSet({ 'followers_1.html': html('anna'), 'following.html': html('bob') }));
  assert.deepEqual(r.lists.followers.map((e) => e.username), ['anna']);
});

test('Facebook HTML: crafted unclosed tags, scripts and list items parse in linear time', () => {
  const row = '<div class="_a6-g"><div class="_a6-h">Anna</div></div>';
  const cases = {
    divs: '<html><body>' + row + '<div '.repeat((200 * KB) / 5) + '</body></html>',
    lessThan: '<html><body>' + row + '<'.repeat(200 * KB) + '</body></html>',
    scripts: '<html><body>' + row + '<script>'.repeat((200 * KB) / 8) + '</body></html>',
    listItems: '<html><body><ul><li>Anna</li>' + '<li>'.repeat((200 * KB) / 4) + '</ul></body></html>'
  };
  for (const [name, html] of Object.entries(cases)) {
    const { r, ms } = timed(() => fb._internal.parseHtmlList(html));
    assert.ok(ms < 500 * PERF, `${name}: ${ms} ms`);
    assert.equal(r[0] && r[0].name, 'Anna', name);
  }
});

test('Facebook HTML: script/style/head blocks are still removed, unclosed ones left as before', () => {
  const html = '<html><HEAD><title>x</title></HEAD><body><SCRIPT>var a="<div class=\\"_a6-g\\"><div class=\\"_a6-h\\">Evil</div></div>"</SCRIPT>' +
    '<div class="_a6-g"><div class="_a6-h">Anna</div></div><ul><LI>x</LI></ul></body></html>';
  assert.deepEqual(fb._internal.parseHtmlList(html).map((e) => e.name), ['Anna']);
  assert.deepEqual(fb._internal.parseHtmlList('<html><body><ul><LI>Anna</LI><li>Bob</li></ul></body></html>').map((e) => e.name), ['Anna', 'Bob']);
});

test('TikTok TXT: a crafted 64K-character name is ignored at once; real names still match', () => {
  const { r, ms } = timed(() => tt._internal.txtListOf(' '.repeat(64 * KB) + '.txt'));
  assert.equal(r, null);
  assert.ok(ms < 50 * PERF, `${ms} ms`);
  assert.equal(tt._internal.txtListOf('Activity/Follower.txt'), 'followers');
  assert.equal(tt._internal.txtListOf('Following_2.txt'), 'following');
});

/** One-entry ZIP whose headers declare `declared` bytes for a deflated entry of any real size. */
function lyingZip(name, deflated, declared) {
  const n = Buffer.from(name);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
  lh.writeUInt32LE(deflated.length, 18); lh.writeUInt32LE(declared, 22); lh.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(deflated.length, 20); cd.writeUInt32LE(declared, 24); cd.writeUInt16LE(n.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(30 + n.length + deflated.length, 16);
  return Buffer.concat([lh, n, deflated, cd, n, end]);
}

test('ZIP bomb: an entry declared as 10 bytes that inflates to 600 MB stops at the limit, not after inflating it all', async () => {
  const MB = KB * KB;
  const def = zlib.createDeflateRaw({ level: 1 });
  const parts = [];
  def.on('data', (c) => parts.push(c));
  const chunk = Buffer.alloc(16 * MB, 0x20);
  for (let i = 0; i < 600 / 16; i++) def.write(chunk);
  await new Promise((resolve) => def.end(resolve));
  const zip = lyingZip('connections/followers_and_following/followers_1.json', Buffer.concat(parts), 10);
  assert.ok(zip.length < 4 * MB, `zip is ${zip.length} bytes`);
  const set = await UT.files.fromFileList([new File([zip], 'export.zip')], { backend: 'native' });
  const rss0 = process.memoryUsage().rss;
  let peak = rss0;
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
  try {
    await assert.rejects(set.read(set.paths[0]), (e) => e.code === 'TOO_LARGE');
  } finally {
    clearInterval(sample);
  }
  peak = Math.max(peak, process.memoryUsage().rss);
  // Counting stops at 256 MB (MAX_TEXT_BYTES); inflating all 600 MB first needed well over 1 GB.
  assert.ok(peak - rss0 < 700 * MB, `memory grew by ${Math.round((peak - rss0) / MB)} MB`);
});
