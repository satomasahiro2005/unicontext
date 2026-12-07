import { gunzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { ValidationError } from '@unicontext/core';

/** Bounds apply to untrusted course archives before any member is returned to an AI client. */
export const ARCHIVE_MAX_ENTRIES = 500;
export const ARCHIVE_MAX_MEMBER_BYTES = 8 * 1024 * 1024;
export const ARCHIVE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const ARCHIVE_MAX_INPUT_BYTES = 50 * 1024 * 1024;

export type ArchiveKind = 'zip' | 'tar.gz';
export interface ArchiveMember {
  name: string;
  size: number;
}

export function archiveKind(name: string, mimeType?: string): ArchiveKind | undefined {
  const n = name.toLowerCase();
  const mime = mimeType?.split(';', 1)[0]?.trim().toLowerCase();
  if (n.endsWith('.tar.gz') || n.endsWith('.tgz') || mime === 'application/x-gzip') return 'tar.gz';
  if (n.endsWith('.zip') || mime === 'application/zip' || mime === 'application/x-zip-compressed')
    return 'zip';
  return undefined;
}

function safeName(name: string): boolean {
  if (!name || name.length > 300 || name.includes('\0') || name.includes('\\')) return false;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  return name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function boundInput(bytes: Uint8Array): void {
  if (bytes.byteLength > ARCHIVE_MAX_INPUT_BYTES)
    throw new ValidationError('archive exceeds the 50 MB input limit');
}

interface TarMember extends ArchiveMember {
  offset: number;
}

function tarMembers(bytes: Uint8Array): { content: Buffer; entries: TarMember[] } {
  boundInput(bytes);
  const content = gunzipSync(bytes, { maxOutputLength: ARCHIVE_MAX_TOTAL_BYTES + 512 * 1024 });
  const entries: TarMember[] = [];
  let total = 0;
  for (let offset = 0; offset + 512 <= content.length;) {
    const header = content.subarray(offset, offset + 512);
    if (header.every((x) => x === 0)) break;
    const field = (start: number, length: number): string =>
      header
        .subarray(start, start + length)
        .toString('utf8')
        .replace(/\0.*$/s, '')
        .trim();
    const name = [field(345, 155), field(0, 100)].filter(Boolean).join('/');
    const size = Number.parseInt(field(124, 12).replace(/\s/g, ''), 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > content.length)
      throw new ValidationError('invalid tar member size');
    const kind = String.fromCharCode(header[156] ?? 0);
    if (kind === '0' || kind === '\0') {
      if (!safeName(name)) throw new ValidationError('archive contains an unsafe member path');
      if (entries.length >= ARCHIVE_MAX_ENTRIES)
        throw new ValidationError('archive contains too many members');
      if (size > ARCHIVE_MAX_MEMBER_BYTES)
        throw new ValidationError('archive member exceeds the 8 MB limit');
      total += size;
      if (total > ARCHIVE_MAX_TOTAL_BYTES)
        throw new ValidationError('archive exceeds the 32 MB extracted-size limit');
      entries.push({ name, size, offset: offset + 512 });
    } else if (kind === '1' || kind === '2') {
      throw new ValidationError('archive contains a link');
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return { content, entries };
}

async function zipMembers(bytes: Uint8Array): Promise<{
  zip: JSZip;
  entries: ArchiveMember[];
}> {
  boundInput(bytes);
  const zip = await JSZip.loadAsync(bytes);
  const entries: ArchiveMember[] = [];
  let total = 0;
  for (const file of Object.values(zip.files)) {
    if (file.dir) continue;
    // JSZip sanitizes traversal on load; reject the original name instead of silently accepting it.
    const original = file.unsafeOriginalName ?? file.name;
    if (!safeName(original) || original !== file.name)
      throw new ValidationError('archive contains an unsafe member path');
    if (entries.length >= ARCHIVE_MAX_ENTRIES)
      throw new ValidationError('archive contains too many members');
    const size = (file as unknown as { _data?: { uncompressedSize?: number } })._data
      ?.uncompressedSize;
    if (!Number.isSafeInteger(size) || size === undefined || size < 0)
      throw new ValidationError('archive has an invalid member size');
    if (size > ARCHIVE_MAX_MEMBER_BYTES)
      throw new ValidationError('archive member exceeds the 8 MB limit');
    total += size;
    if (total > ARCHIVE_MAX_TOTAL_BYTES)
      throw new ValidationError('archive exceeds the 32 MB extracted-size limit');
    entries.push({ name: original, size });
  }
  return { zip, entries };
}

export async function listArchive(bytes: Uint8Array, kind: ArchiveKind): Promise<ArchiveMember[]> {
  return kind === 'zip'
    ? (await zipMembers(bytes)).entries
    : tarMembers(bytes).entries.map(({ name, size }) => ({ name, size }));
}

/** Return one regular member, streamed and size-checked before buffering it. */
export async function readArchiveMember(
  bytes: Uint8Array,
  kind: ArchiveKind,
  name: string,
): Promise<Uint8Array> {
  if (!safeName(name)) throw new ValidationError('unsafe archive member path');
  if (kind === 'tar.gz') {
    const { content, entries } = tarMembers(bytes);
    const member = entries.find((entry) => entry.name === name);
    if (!member) throw new ValidationError('archive member not found');
    return content.subarray(member.offset, member.offset + member.size);
  }
  const { zip, entries } = await zipMembers(bytes);
  if (!entries.some((entry) => entry.name === name))
    throw new ValidationError('archive member not found');
  const file = zip.file(name);
  if (!file) throw new ValidationError('archive member not found');
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const stream = file.nodeStream('nodebuffer');
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > ARCHIVE_MAX_MEMBER_BYTES) {
        (stream as unknown as { destroy(error: Error): void }).destroy(
          new ValidationError('archive member exceeds the 8 MB limit'),
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks, total)));
  });
}
