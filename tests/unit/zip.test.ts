import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createZip } from '../../server/zip';
import { buildProjectFile } from '../../server/projectStore';

describe('batch export zip', () => {
  it('writes a valid store-only zip with DOS timestamps and passes zipfile testzip', () => {
    const fixedDate = new Date(2026, 11, 22, 14, 30, 12);
    const zip = createZip(
      [
        { name: '01-January.jpg', data: Buffer.from('hello') },
        { name: '02-February.jpg', data: Buffer.from('world!') },
      ],
      fixedDate
    );
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    // DOS time/date bytes must be populated (not zeroed 1980-00-00).
    expect(zip.readUInt16LE(10)).toBeGreaterThan(0);
    expect(zip.readUInt16LE(12)).toBeGreaterThan(0);
    expect(zip.includes(Buffer.from('01-January.jpg'))).toBe(true);
    expect(zip.includes(Buffer.from('02-February.jpg'))).toBe(true);
    // End-of-central-directory record is the last 22 bytes, 2 entries.
    const end = zip.length - 22;
    expect(zip.readUInt32LE(end)).toBe(0x06054b50);
    expect(zip.readUInt16LE(end + 10)).toBe(2);

    const tmpFile = path.join(os.tmpdir(), `folio-zip-test-${Date.now()}.zip`);
    fs.writeFileSync(tmpFile, zip);
    try {
      const out = execFileSync(
        'python3',
        [
          '-c',
          'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(z.namelist(), [i.date_time for i in z.infolist()])',
          tmpFile,
        ],
        { encoding: 'utf8' }
      );
      expect(out).toContain('01-January.jpg');
      expect(out).toContain('02-February.jpg');
      expect(out).toContain('(2026, 12, 22, 14, 30, 12)');
    } finally {
      fs.unlinkSync(tmpFile);
    }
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
