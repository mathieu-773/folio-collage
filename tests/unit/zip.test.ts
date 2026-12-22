import { describe, expect, it } from 'vitest';
import { createZip } from '../../server/zip';
import { buildProjectFile } from '../../server/projectStore';

describe('batch export zip', () => {
  it('writes a valid store-only zip with local + central headers', () => {
    const zip = createZip([
      { name: '01-January.jpg', data: Buffer.from('hello') },
      { name: '02-February.jpg', data: Buffer.from('world!') },
    ]);
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.includes(Buffer.from('01-January.jpg'))).toBe(true);
    expect(zip.includes(Buffer.from('02-February.jpg'))).toBe(true);
    // End-of-central-directory record is the last 22 bytes, 2 entries.
    const end = zip.length - 22;
    expect(zip.readUInt32LE(end)).toBe(0x06054b50);
    expect(zip.readUInt16LE(end + 10)).toBe(2);
  });
});

describe('multi-page project file', () => {
  it('keeps pages + activePageId and mirrors active document', () => {
    const doc = {
      version: 1 as const, title: 'Cal', layoutSeed: 1,
      canvas: { id: 'a4l', name: 'A4', widthMm: 297, heightMm: 210, dpi: 300,
        backgroundColor: '#fff', gutterMm: 3, outerMarginMm: 4, linkMargins: false },
      frames: [],
    };
    const pages = [
      { id: 'p1', name: 'January', document: doc },
      { id: 'p2', name: 'February', document: { ...doc, title: 'Feb' } },
    ];
    const project = buildProjectFile(doc, [], [], undefined, pages, 'p1');
    expect(project.pages?.map((p) => p.name)).toEqual(['January', 'February']);
    expect(project.activePageId).toBe('p1');
    expect(project.document).toBe(doc);
  });
});
