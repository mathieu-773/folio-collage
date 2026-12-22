import { describe, expect, it } from 'vitest';
import { parseFilenameDate } from '../../server/metadata';

describe('parseFilenameDate', () => {
  it('parses common camera/phone filename dates', () => {
    expect(parseFilenameDate('IMG_20260619_coast_cliff.heic')?.toISOString()).toBe(
      '2026-06-19T12:00:00.000Z'
    );
    expect(parseFilenameDate('DSC_20260812_zermatt.jpg')?.toISOString().slice(0, 10)).toBe(
      '2026-08-12'
    );
    expect(parseFilenameDate('IMG-20260619-WA0001.jpg')?.toISOString().slice(0, 10)).toBe(
      '2026-06-19'
    );
    expect(parseFilenameDate('PXL_20260619_123456789.jpg')?.toISOString()).toBe(
      '2026-06-19T12:34:56.000Z'
    );
    expect(
      parseFilenameDate('Screenshot_2026-06-19-08-30-00.png')?.toISOString()
    ).toBe('2026-06-19T08:30:00.000Z');
    expect(parseFilenameDate('scan_1998-07-04_summer.jpg')?.toISOString().slice(0, 10)).toBe(
      '1998-07-04'
    );
  });

  it('rejects dateless and invalid names', () => {
    expect(parseFilenameDate('whatsapp_chat_photo.jpg')).toBeNull();
    expect(parseFilenameDate('IMG_20260231_bad.jpg')).toBeNull();
    expect(parseFilenameDate('photo12345678.jpg')).toBeNull();
  });
});
