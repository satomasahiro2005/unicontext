import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { listArchive, readArchiveMember } from '../src/archive.js';

function tar(name: string, body: string, type = '0'): Buffer {
  const data = Buffer.from(body);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.fill(32, 148, 156);
  header.write(type, 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return gzipSync(
    Buffer.concat([header, data, Buffer.alloc(((512 - (data.length % 512)) % 512) + 1024)]),
  );
}

describe('course archives', () => {
  it('lists and opens nested ZIP and tar.gz members', async () => {
    const zip = new JSZip();
    zip.file('starter/main.py', 'print("hello")');
    zip.file('starter/README.txt', 'instructions');
    const zipBytes = await zip.generateAsync({ type: 'nodebuffer' });
    expect((await listArchive(zipBytes, 'zip')).map((x) => x.name)).toEqual([
      'starter/main.py',
      'starter/README.txt',
    ]);
    expect(
      Buffer.from(await readArchiveMember(zipBytes, 'zip', 'starter/main.py')).toString(),
    ).toBe('print("hello")');
    const tarBytes = tar('starter/main.py', 'print("hello")');
    expect(await listArchive(tarBytes, 'tar.gz')).toEqual([{ name: 'starter/main.py', size: 14 }]);
    expect(
      Buffer.from(await readArchiveMember(tarBytes, 'tar.gz', 'starter/main.py')).toString(),
    ).toBe('print("hello")');
  });

  it('rejects traversal, links and oversized archive members', async () => {
    await expect(listArchive(tar('../outside.py', 'bad'), 'tar.gz')).rejects.toThrow('unsafe');
    await expect(listArchive(tar('symlink', '', '2'), 'tar.gz')).rejects.toThrow('link');
    const zip = new JSZip();
    zip.file('large.txt', Buffer.alloc(9 * 1024 * 1024));
    const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await expect(listArchive(bytes, 'zip')).rejects.toThrow('8 MB');
    await expect(readArchiveMember(bytes, 'zip', '../large.txt')).rejects.toThrow('unsafe');
  });
});
